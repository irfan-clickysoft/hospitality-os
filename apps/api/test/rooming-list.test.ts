import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `rl-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'rooml'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RL${++n}`, name: `Rooming ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  return { pid, rt };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;

describe('rooming list import', () => {
  it('checks every row against the group block, then books everyone from the block or nobody; a block holding every room still quotes for its group', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', w.pid).execute();
    // the block holds EVERY room of the type for two nights
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Malik wedding', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-12-12', departure: '2026-12-14', rooms: 4 }] }), 201);
    const ordinary = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-12-12', departure: '2026-12-14', adults: 2, channel: 'PHONE' })).json(); expect(ordinary.options.filter((o: any) => o.quoteToken)).toHaveLength(0);          // sold out to everyone else
    const forGroup = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-12-12', departure: '2026-12-14', adults: 2, channel: 'PHONE', groupId: grp.id })).json(); expect(forGroup.options.filter((o: any) => o.quoteToken).length).toBeGreaterThan(0);
    // a returning guest already on file
    const known = await ok(call('POST', '/v1/guests', O, { fullName: 'Bilal Known', phone: '03211234567', nationality: 'PK' }), 201);
    const good = [
      { fullName: 'Ali Raza', phone: '0300 1112223', roomType: 'STD', arrival: '2026-12-12', departure: '2026-12-14', adults: '2', notes: 'Late arrival' },
      { fullName: 'Sara Khan', phone: '0301-2223334', nationality: 'Pakistan', arrival: '12/12/2026', departure: '14/12/2026' },        // day-first dates, room type taken from the block
      { fullName: 'Bilal K', phone: '0321 1234567' },                                                                                      // dates and room type from the block; already a guest
      { fullName: 'Hina Ahmed', email: 'hina@example.com', adults: '1' },
    ];
    const bad = [{ fullName: '', phone: '' }, { fullName: 'Wrong Type', roomType: 'XYZ' }, { fullName: 'Bad Date', arrival: '31/02/2026', departure: '2026-12-14' }, { fullName: 'Too Early', arrival: '2026-12-10', departure: '2026-12-12' }, { fullName: 'Odd Nation', nationality: 'Atlantis' }];
    // preview: nothing changes, every problem is named
    const pv = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list/preview`), O, { rows: [...good, ...bad, { fullName: 'One Too Many' }] }), 200);
    expect(pv.summary).toMatchObject({ total: 10, ok: 4, invalid: 6, newGuests: 3, existingGuests: 1 });
    expect(pv.rows.slice(4).map((r: any) => r.errors[0])).toEqual(['NAME_REQUIRED', 'ROOM_TYPE_UNKNOWN', 'DATE_INVALID', 'DATES_OUTSIDE_BLOCK', 'NATIONALITY_UNKNOWN', 'BLOCK_FULL']);
    expect(pv.rows[2]).toMatchObject({ status: 'OK', guest: 'EXISTING', existing: { name: 'Bilal Known' } });
    expect((await ok(call('GET', u(w, `groups/${grp.id}`), O))).reservations).toHaveLength(0);
    // with problems, nobody is booked
    const refused = await call('POST', u(w, `groups/${grp.id}/rooming-list`), O, { rows: [...good, bad[0]] }, key()); expect(refused.statusCode).toBe(422); expect(refused.json().code).toBe('ROOMING_LIST_HAS_ERRORS');
    expect((await ok(call('GET', u(w, `groups/${grp.id}`), O))).reservations).toHaveLength(0);
    // a clean list books everyone from the block
    const k = key(); const done = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list`), O, { rows: good }, k), 201);
    expect(done.summary).toMatchObject({ ok: 4, roomNights: 8 }); expect(done.booked).toHaveLength(4); expect(done.booked.every((b: any) => b.reservationId)).toBe(true);
    const d = await ok(call('GET', u(w, `groups/${grp.id}`), O)); expect(d.reservations).toHaveLength(4); expect(d.summary).toMatchObject({ roomNightsHeld: 8, roomNightsPickedUp: 8, roomNightsWaiting: 0, pickupPct: 100 });
    // the returning guest was reused, not duplicated; the others are new profiles
    expect((await adminDb.selectFrom('guest').select('id').where('tenant_id', '=', T.tenantId).where('phone_norm', '=', known.phoneNorm ?? '+923211234567').execute()).length).toBeLessThanOrEqual(1);
    expect((await adminDb.selectFrom('guest').select('id').where('tenant_id', '=', T.tenantId).where('full_name', 'like', 'Bilal%').execute())).toHaveLength(1);
    expect(d.reservations.map((r: any) => r.guest).sort()).toEqual(['Ali Raza', 'Bilal Known', 'Hina Ahmed', 'Sara Khan']);
    // a retry with the same key answers from what it did; the block is now full for anyone else
    const again = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list`), O, { rows: good }, { 'idempotency-key': k['idempotency-key'] }), 200); expect(again.replayed).toBe(true);
    const full = await call('POST', u(w, `groups/${grp.id}/rooming-list`), O, { rows: [{ fullName: 'Late Guest' }] }, key()); expect(full.statusCode).toBe(422); expect(full.json().rows[0].errors).toEqual(['BLOCK_FULL']);
    expect((await adminDb.selectFrom('inventory_day').select(['blocked', 'reserved']).where('property_id', '=', w.pid).where('business_date', '=', '2026-12-12').executeTakeFirstOrThrow())).toMatchObject({ blocked: 0, reserved: 4 });
  });
  it('assigns the room numbers named on the list when they are free, and refuses rows whose room is unknown, wrong, out of order, taken or repeated', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', w.pid).execute();
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Room numbers party', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-12-12', departure: '2026-12-14', rooms: 4 }] }), 201);
    const room = (num: string) => adminDb.selectFrom('room').select('id').where('property_id', '=', w.pid).where('number', '=', num).executeTakeFirstOrThrow().then((r) => r.id);
    // 103 is out of order for the dates; 104 already belongs to another stay
    await adminDb.insertInto('room_block').values({ tenant_id: T.tenantId, property_id: w.pid, room_id: await room('103'), block_type: 'OUT_OF_ORDER', start_date: '2026-12-13', end_date: '2026-12-15', reason: 'Leak' } as never).execute();
    await adminDb.insertInto('room_assignment').values({ tenant_id: T.tenantId, property_id: w.pid, room_id: await room('104'), assignment_ref: '11111111-1111-4111-8111-111111111111', stay_range: '[2026-12-11,2026-12-13)', status: 'ASSIGNED' } as never).execute();
    const rows = [{ fullName: 'Ali Raza', phone: '0300 2223334', room: '101' }, { fullName: 'Sara Khan', phone: '0301 3334445', room: '102' },                      // good: the room type comes from the room
      { fullName: 'Wrong Number', room: '999' }, { fullName: 'Same Room', room: '101' }, { fullName: 'Out Of Order', room: '103' }, { fullName: 'Taken Room', room: '104' }];
    const pv = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list/preview`), O, { rows }), 200);
    expect(pv.summary).toMatchObject({ total: 6, ok: 2, invalid: 4, roomsAssigned: 2 }); expect(pv.rows.slice(2).map((r: any) => r.errors[0])).toEqual(['ROOM_UNKNOWN', 'ROOM_DUPLICATE_IN_FILE', 'ROOM_BLOCKED', 'ROOM_NOT_FREE']);
    const wrong = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list/preview`), O, { rows: [{ fullName: 'Wrong Type', room: '101', roomType: 'XYZ' }] }), 200); expect(wrong.rows[0].errors).toContain('ROOM_TYPE_UNKNOWN');
    // the clean rows (two with rooms, one without) are booked and the rooms assigned
    const done = await ok(call('POST', u(w, `groups/${grp.id}/rooming-list`), O, { rows: [rows[0], rows[1], { fullName: 'No Room Yet', phone: '0302 4445556' }] }, key()), 201);
    expect(done.summary).toMatchObject({ ok: 3, roomsAssigned: 2 }); expect(done.booked.map((b: any) => b.room)).toEqual(['101', '102', null]);
    const got = await adminDb.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['r.number', 'a.status']).where('a.property_id', '=', w.pid).where('a.assignment_ref', '!=', '11111111-1111-4111-8111-111111111111').orderBy('r.number').execute();
    expect(got).toEqual([{ number: '101', status: 'ASSIGNED' }, { number: '102', status: 'ASSIGNED' }]);
    // the named rooms are now taken: the same list cannot be imported twice
    const again = await call('POST', u(w, `groups/${grp.id}/rooming-list/preview`), O, { rows: [{ fullName: 'Another', room: '101' }] }); expect(again.json().rows[0].errors).toEqual(['ROOM_NOT_FREE']);
  });
});
