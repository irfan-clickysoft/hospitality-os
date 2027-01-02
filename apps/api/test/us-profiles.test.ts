import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';

// US review, step 1 (docs/us-review/01-profiles-and-walk-in.md): a hotel in Chicago, where a family gives one phone number for everyone.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let O: Record<string, string>; let pid: string; let rt: string; let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, body?: unknown, extra: Record<string, string> = {}) => app.inject({ method, url, headers: { ...O, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `us-${++n}-${Date.now()}` });
const u = (tail: string) => `/v1/properties/${pid}/${tail}`;
const add = (o: object) => ok(call('POST', '/v1/guests', { nationality: 'US', allowDuplicate: true, ...o }), 201);
const pairs = async () => (await ok(call('GET', '/v1/guest-duplicates'))).items.map((x: any) => [x.a.fullName, x.b.fullName].sort().join(' / '));

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'usprof'); O = as(T.tenantId, T.ownerUserId);
  await adminDb.updateTable('property').set({ country: 'US' } as never).where('tenant_id', '=', T.tenantId).execute();
  pid = (await ok(call('POST', '/v1/properties', { legalEntityId: T.legalEntityId, code: 'CHI', name: 'Chicago', country: 'US' }), 201)).id;
  rt = (await ok(call('POST', u('room-types'), { code: 'KNG', name: 'King', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 }), 201)).id;
  await call('POST', u('rooms/bulk'), { roomTypeId: rt, from: 101, to: 106 }); await call('POST', u('go-live'), { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await ok(call('POST', u('rate-plans'), { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules }), 201)).id;
  await call('PUT', u(`rate-plans/${bar}/base-rates`), { items: [{ roomTypeId: rt, amount: '200', extraAdult: '30', extraChild: '15' }] });
  await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', pid).execute(); testClock.set(zonedToUtcMs('2026-11-02', '15:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('guests who share a phone', () => {
  it('a rooming list books each under their own name, reads dates month first and says so before anyone is booked', async () => {
    const abigail = await add({ fullName: 'Abigail Russell', phone: '+1 312 555 0142' });
    const grp = await ok(call('POST', u('groups'), { name: 'Vasquez wedding', contactName: 'Ann', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: rt, arrival: '2026-12-11', departure: '2026-12-13', rooms: 6 }] }), 201);
    const rows = [{ fullName: 'Daniel Vasquez', phone: '(312) 555-0142', arrival: '12/11/2026', departure: '12/13/2026' }, { fullName: 'Russell, Abigail', phone: '3125550142' },
      { fullName: 'Ann One', phone: '312-555-0177' }, { fullName: 'Bob Two', phone: '312-555-0177' }, { fullName: 'Ann One', phone: '312-555-0177' }];
    const pv = await ok(call('POST', u(`groups/${grp.id}/rooming-list/preview`), { rows }));
    expect(pv.rows.map((r: any) => [r.guest, r.sharedWith ?? null, r.existing?.id ?? null])).toEqual([['NEW', 'Abigail Russell', null], ['EXISTING', null, abigail.id], ['NEW', null, null], ['NEW', 'Ann One', null], ['EXISTING', null, null]]);
    expect(pv.rows[0]).toMatchObject({ fullName: 'Daniel Vasquez', arrival: '2026-12-11', departure: '2026-12-13', roomType: 'KNG' });
    const done = await ok(call('POST', u(`groups/${grp.id}/rooming-list`), { rows }, key()), 201);
    const booked = await adminDb.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['r.id', 'g.id as gid', 'g.full_name']).where('r.id', 'in', done.booked.map((b: any) => b.reservationId)).execute();
    const names = done.booked.map((b: any) => booked.find((x) => x.id === b.reservationId)!);
    expect(names.map((x: any) => x.full_name)).toEqual(['Daniel Vasquez', 'Abigail Russell', 'Ann One', 'Bob Two', 'Ann One']);
    expect(names[1].gid).toBe(abigail.id); expect(names[4].gid).toBe(names[2].gid);
    // a profile that was merged away still leads to the one kept
    await adminDb.updateTable('guest').set({ merged_into: names[2].gid, merged_at: new Date() } as never).where('id', '=', names[3].gid).execute();
    const again = await ok(call('POST', u(`groups/${grp.id}/rooming-list/preview`), { rows: [{ fullName: 'Bob Two', phone: '312-555-0177' }] }));
    expect(again.rows[0].existing?.id).toBe(names[2].gid);
  });
  it('only a name with a phone or an e-mail makes a possible duplicate', async () => {
    await add({ fullName: 'Grace Hall', phone: '(212) 555-0101' }); await add({ fullName: 'Peter Hall', phone: '(212) 555-0101' });            // a couple
    await add({ fullName: 'Maria Lopez', phone: '(212) 555-0102' }); await add({ fullName: 'Maria Lopez', phone: '(212) 555-0103' });          // namesakes
    await add({ fullName: 'Owen Blake', phone: '(212) 555-0104' }); const twin = await add({ fullName: 'Owen T Blake', phone: '+1 212 555 0104' });
    await add({ fullName: 'Ivy Stone', email: 'ivy@example.com' }); await add({ fullName: 'Ivy Stone', email: 'Ivy@Example.com' });
    const found = (await pairs()).filter((x: string) => /Hall|Lopez|Blake|Stone/.test(x));
    expect(found).toEqual(['Ivy Stone / Ivy Stone', 'Owen Blake / Owen T Blake']);
    expect((await ok(call('GET', `/v1/guests/${twin.id}/profile`))).duplicates).toMatchObject([{ fullName: 'Owen Blake', reasons: ['NAME', 'PHONE'] }]);
  });
  it('the import makes a new profile for another name, and a waiting guest is not booked as someone else', async () => {
    await add({ fullName: 'Nora Finch', phone: '(212) 555-0110' });
    const p = await ok(call('POST', '/v1/imports/guests/preview', { rows: [{ fullName: 'Leo Finch', phone: '2125550110' }, { fullName: 'Nora Finch', phone: '2125550110' }, { fullName: 'Leo Finch', phone: '(212) 555-0110' }] }, { ...as(T.tenantId, T.ownerUserId, { mfa: true }) }));
    expect(p.rows.map((r: any) => [r.status, r.sharedWith ?? null])).toEqual([['NEW', 'Nora Finch'], ['EXISTS', null], ['DUPLICATE_IN_FILE', null]]);
    const wait = async (guestName: string) => {
      const w = await ok(call('POST', u('waitlist'), { guestName, phone: '(212) 555-0110', arrival: '2026-11-20', departure: '2026-11-21', adults: 1, children: 0, roomTypeId: rt }), 201);
      const q = await ok(call('POST', u('quotes'), { arrival: '2026-11-20', departure: '2026-11-21', adults: 1, channel: 'PHONE', roomTypeId: rt })); const token = q.options.find((o: any) => o.quoteToken).quoteToken;
      const b = await ok(call('POST', u(`waitlist/${w.id}/book`), { quoteToken: token, source: 'PHONE' }, key()), 201);
      return (await ok(call('GET', u(`reservations/${b.reservation.id}`)))).guest.fullName;
    };
    expect(await wait('Leo Finch')).toBe('Leo Finch'); expect(await wait('Nora Finch')).toBe('Nora Finch');
    expect(await adminDb.selectFrom('guest').select('id').where('tenant_id', '=', T.tenantId).where('full_name', '=', 'Nora Finch').execute()).toHaveLength(1);
  });
});

describe('a guest with no booking', () => {
  it('is saved with an address and a company, found by either spelling of the phone, and listed with only their own stays', async () => {
    const co = (await ok(call('POST', '/v1/companies', { name: 'Logicon Test LLC' }), 201)).id;
    const address = { line: '233 S Wacker Dr', city: 'Chicago', region: 'IL', postalCode: '60606', country: 'US' };
    const g = await ok(call('POST', '/v1/guests', { fullName: 'Sam Porter', phone: '(312) 555-0190', nationality: 'US', companyId: co, address }), 201);
    expect(g).toMatchObject({ companyId: co, address });
    expect((await call('POST', '/v1/guests', { fullName: 'Sam Porter', phone: '+1 312 555 0190' })).json().code).toBe('DUPLICATE_GUEST');
    expect((await ok(call('GET', `/v1/guests/search?q=${encodeURIComponent('312-555-0190')}`))).items.map((x: any) => x.id)).toEqual([g.id]);
    expect((await call('POST', '/v1/guests', { fullName: 'No Such Co', companyId: T.tenantId })).json().code).toBe('COMPANY_UNKNOWN');
    const moved = await ok(call('PATCH', `/v1/guests/${g.id}`, { address: null, version: g.version })); expect(moved.address).toBeNull();
    const other = await add({ fullName: 'Sam Porter', phone: '(312) 555-0191' });
    const book = async (guestId: string, arrival: string, departure: string) => { const q = await ok(call('POST', u('quotes'), { arrival, departure, adults: 1, channel: 'PHONE', roomTypeId: rt })); return ok(call('POST', u('reservations'), { guestId, source: 'PHONE', lines: [{ quoteToken: q.options.find((o: any) => o.quoteToken).quoteToken }] }, key()), 201); };
    const [a, b, c] = [await book(g.id, '2026-11-05', '2026-11-06'), await book(g.id, '2026-11-15', '2026-11-16'), await book(other.id, '2026-11-08', '2026-11-09')];
    const first = await ok(call('GET', u(`reservations?guestId=${g.id}&limit=1`))); expect(first.items.map((x: any) => x.reservationId)).toEqual([b.id]);          // the latest first
    expect((await ok(call('GET', u(`reservations?guestId=${g.id}&limit=1&cursor=${first.nextCursor}`)))).items.map((x: any) => x.reservationId)).toEqual([a.id]);
    expect((await ok(call('GET', u(`reservations?guestId=${other.id}`)))).items.map((x: any) => x.reservationId)).toEqual([c.id]);
  });
});
