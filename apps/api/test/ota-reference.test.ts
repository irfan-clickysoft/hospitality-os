import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { adminDb, createTestApp, provision } from './harness.js';
import { hotel } from './hotel.js';

let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>;
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'otaref'); });
afterAll(async () => { await app.close(); });
const from = (source: string, externalRef: string | null) => ({ body: { source, externalRef } });

describe('one OTA booking is entered once', () => {
  it('a second entry under the same reference is refused and points at the first; no room is taken', async () => {
    const h = await hotel(app, T); const a = await h.book(from('OTA_BOOKING_COM', '4123456789'));
    for (const typed of ['4123456789', '  4123456789 ']) {
      const r = await h.tryBook(from('OTA_BOOKING_COM', typed)); expect(r.statusCode, r.body).toBe(409);
      expect(r.json()).toMatchObject({ code: 'OTA_REFERENCE_EXISTS', existing: { id: a.id, confirmationNo: a.no } }); expect(r.json().detail).toContain(a.no);
    }
    expect((await h.day('STD', '2026-11-05')).reserved).toBe(1);
    const b = await h.book(from('OTA_BOOKING_COM', 'hmab12')); expect((await h.tryBook(from('OTA_BOOKING_COM', 'HMAB12'))).statusCode).toBe(409);       // capitals do not make it another booking
    expect((await h.ok(h.call('GET', h.u(`reservations/${b.id}`)))).externalRef).toBe('hmab12');
    await h.book(from('OTA_BOOKING_COM', '4123456789-2'));                                                     // one more room of the same OTA booking, as the screen says
  });

  it('the same number is fine from another OTA, at another hotel, for bookings that are not from an OTA, and when left empty', async () => {
    const h = await hotel(app, T, { std: 8 }), other = await hotel(app, T);
    await h.book(from('OTA_BOOKING_COM', '777')); await h.book(from('OTA_AGODA', '777')); await other.book(from('OTA_BOOKING_COM', '777'));
    await h.book(from('CORPORATE', 'Q-2026-0012')); await h.book(from('CORPORATE', 'Q-2026-0012'));           // one quotation, several bookings
    const e = await h.book(from('OTA_BOOKING_COM', '  ')); await h.book(from('OTA_BOOKING_COM', null)); await h.book(from('OTA_BOOKING_COM', ''));
    expect((await h.ok(h.call('GET', h.u(`reservations/${e.id}`)))).externalRef).toBeNull();
  });

  it('after a cancellation it can be entered again; the cancelled one then cannot come back beside it', async () => {
    const h = await hotel(app, T); const a = await h.book(from('OTA_AIRBNB', 'HMX1'));
    await h.ok(h.call('POST', h.u(`reservations/${a.id}/cancel`), { reason: 'Entered with wrong dates' }));
    const b = await h.book(from('OTA_AIRBNB', 'HMX1'));
    const r = await h.refused(h.call('POST', h.u(`reservations/${a.id}/reinstate`), { reason: 'By mistake' }), 409, 'OTA_REFERENCE_EXISTS'); expect(r.existing.id).toBe(b.id);
    expect(await h.status(a.id)).toBe('CANCELLED'); expect((await h.check()).issues).toEqual([]);
  });

  it('correcting a reference or the source cannot create a second one either', async () => {
    const h = await hotel(app, T); const a = await h.book(from('OTA_BOOKING_COM', '1001')), b = await h.book(from('OTA_BOOKING_COM', '1002')), c = await h.book(from('PHONE', '1001'));
    const put = async (id: string, body: object) => h.call('PATCH', h.u(`reservations/${id}`), { ...body, version: (await h.ok(h.call('GET', h.u(`reservations/${id}`)))).version });
    await h.refused(put(b.id, { externalRef: ' 1001' }), 409, 'OTA_REFERENCE_EXISTS');
    await h.refused(put(c.id, { source: 'OTA_BOOKING_COM' }), 409, 'OTA_REFERENCE_EXISTS');
    await h.ok(put(a.id, { externalRef: '1001', notesInternal: 'Late arrival' }));                              // its own reference is not in its own way
    await h.ok(put(b.id, { externalRef: '1003' })); await h.ok(put(a.id, { externalRef: null })); await h.ok(put(c.id, { source: 'OTA_BOOKING_COM' }));
  });

  it('two people entering it at the same moment: one booking', async () => {
    const h = await hotel(app, T); const token = await h.quote(); const g = await Promise.all([h.guest(), h.guest(), h.guest()]);
    const r = await Promise.all(g.map((guestId) => h.tryBook({ token, guestId, ...from('OTA_BOOKING_COM', '5550001') })));
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 409, 409]); for (const x of r.filter((y) => y.statusCode === 409)) expect(x.json().code).toBe('OTA_REFERENCE_EXISTS');
    expect((await h.day('STD', '2026-11-05')).reserved).toBe(1); expect(await h.check()).toEqual({ issues: [], ledger: [] });
  });

  it('bookings entered twice before this rule are listed for a person to settle; settling one clears the line', async () => {
    const h = await hotel(app, T); const a = await h.book(from('OTA_BOOKING_COM', '9001')), b = await h.book(from('OTA_BOOKING_COM', '9002')), c = await h.book(from('OTA_BOOKING_COM', '9003'));
    const as9001 = (id: string, dup: boolean) => adminDb.updateTable('reservation').set({ external_ref: '9001', ext_ref_duplicate: dup }).where('id', '=', id).execute();
    await expect(as9001(b.id, false)).rejects.toThrow(/reservation_ota_ref_uq/);                                // the database itself refuses
    await as9001(b.id, true); await as9001(c.id, true);                                                         // as migration 0112 leaves old duplicates
    const line = async () => (await h.ok(h.call('GET', '/v1/readiness'))).items.find((x: any) => x.code === 'OTA_TWICE' && x.propertyId === h.pid);
    expect(await line()).toMatchObject({ status: 'ACTION', count: 1, detail: `${a.no} + ${b.no} + ${c.no} (9001)` });
    await h.ok(h.call('POST', h.u(`reservations/${b.id}/cancel`), { reason: 'Entered twice' }));
    const v = (await h.ok(h.call('GET', h.u(`reservations/${c.id}`)))).version; await h.ok(h.call('PATCH', h.u(`reservations/${c.id}`), { externalRef: '9003', version: v }));
    expect(await line()).toBeUndefined();
    expect((await adminDb.selectFrom('reservation').select('ext_ref_duplicate').where('id', '=', c.id).executeTakeFirstOrThrow()).ext_ref_duplicate).toBe(false);
  });
});
