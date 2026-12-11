import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `gr-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'grp'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GR${++n}`, name: `Group ${n}` })).json().id as string;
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
const quote = async (w: W, arrival: string, departure: string) => (await call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE' })).json().options[0].quoteToken as string;
const guest = async () => (await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(9300000 + n).slice(-7)}`, nationality: 'PK' }), 201)).id as string;
const avail = async (w: W, d: string) => (await call('GET', u(w, `availability?from=${d}&to=${d.slice(0, 8)}${String(Number(d.slice(8)) + 1).padStart(2, '0')}`), O)).json().roomTypes.find((x: any) => x.code === 'STD').nights[0];
const issues = async (w: W) => (await call('GET', u(w, 'inventory-check'), O)).json().issues as Array<{ kind: string }>;

describe('group bookings', () => {
  it('hold a block of rooms, take rooms out of it for bookings, and give the rest back at the cutoff', async () => {
    const w = await hotel(); at('2026-11-10', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-10' }).where('id', '=', w.pid).execute();
    const g = { name: 'Malik wedding party', contactName: 'Asad Malik', contactPhone: '03001234567', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.rt, arrival: '2026-12-10', departure: '2026-12-13', rooms: 3 }] };
    // checks on the way in
    await code(call('POST', u(w, 'groups'), O, { ...g, cutoffDate: '2026-12-11' }), 422, 'GROUP_CUTOFF_AFTER_ARRIVAL');
    await code(call('POST', u(w, 'groups'), O, { ...g, cutoffDate: '2026-11-01' }), 422, 'GROUP_CUTOFF_PAST');
    await code(call('POST', u(w, 'groups'), O, { ...g, blocks: [{ ...g.blocks[0], rooms: 5 }] }), 409, 'GROUP_NOT_ENOUGH_ROOMS');
    expect((await ok(call('GET', u(w, 'groups'), O))).items).toHaveLength(0);          // nothing half-saved
    const made = await ok(call('POST', u(w, 'groups'), O, g), 201); expect(made.code).toBe('GRP-0001');
    // the block is out of general sale: 4 rooms - 3 held = 1 left
    expect((await avail(w, '2026-12-11')).available).toBe(1); expect((await avail(w, '2026-12-11')).blocked).toBe(3);
    await code(call('POST', u(w, 'groups'), O, { ...g, name: 'Second party' }), 409, 'GROUP_NOT_ENOUGH_ROOMS');
    expect(await issues(w)).toEqual([]);
    // bookings for the group take rooms out of the block, not out of general sale
    const book = async (a: string, d: string) => ok(call('POST', u(w, `groups/${made.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, a, d) }] }, key()), 201);
    const b1 = await book('2026-12-10', '2026-12-12'); expect(b1.groupId).toBe(made.id);
    expect((await avail(w, '2026-12-10'))).toMatchObject({ blocked: 2, reserved: 1, available: 1 });
    expect((await avail(w, '2026-12-12'))).toMatchObject({ blocked: 3, reserved: 0 });
    expect(await issues(w)).toEqual([]);
    let d = await ok(call('GET', u(w, `groups/${made.id}`), O)); expect(d.summary).toMatchObject({ roomNightsHeld: 9, roomNightsPickedUp: 2, roomNightsWaiting: 7, pickupPct: 22.2 }); expect(d.reservations).toHaveLength(1);
    expect(d.blocks[0]).toMatchObject({ rooms: 3, nights: 3, pickedNights: 2 });
    // dates outside the block, and a full block, are refused
    await code(call('POST', u(w, `groups/${made.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-12-13', '2026-12-14') }] }, key()), 409, 'GROUP_BLOCK_EMPTY');
    await book('2026-12-10', '2026-12-13'); await book('2026-12-10', '2026-12-13');
    await code(call('POST', u(w, `groups/${made.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-12-10', '2026-12-13') }] }, key()), 409, 'GROUP_BLOCK_EMPTY');
    expect((await avail(w, '2026-12-10'))).toMatchObject({ blocked: 0, reserved: 3, available: 1 });       // the last room is still general stock
    // a retry with the same key does not book twice
    const k = key(); const body = { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-12-12', '2026-12-13') }] };
    expect((await ok(call('POST', u(w, `groups/${made.id}/reservations`), O, body, k), 201)).replayed).toBe(false); expect((await ok(call('POST', u(w, `groups/${made.id}/reservations`), O, body, k), 200)).replayed).toBe(true);
    d = await ok(call('GET', u(w, `groups/${made.id}`), O)); expect(d.reservations).toHaveLength(4);
    expect(await issues(w)).toEqual([]);
    // cannot cancel while there are live bookings
    await code(call('POST', u(w, `groups/${made.id}/cancel`), O), 409, 'GROUP_HAS_BOOKINGS');
  });

  it('gives unused rooms back at the cutoff (night audit) or when released by hand, and a cancelled group frees its block', async () => {
    const w = await hotel(); at('2026-11-10', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-10' }).where('id', '=', w.pid).execute();
    const mk = async (name: string, cutoff: string, rooms: number, a: string, dp: string) => (await ok(call('POST', u(w, 'groups'), O, { name, contactName: 'Contact Person', cutoffDate: cutoff, blocks: [{ roomTypeId: w.rt, arrival: a, departure: dp, rooms }] }), 201)).id as string;
    const a = await mk('Tour A', '2026-11-12', 2, '2026-11-20', '2026-11-22'); const b = await mk('Tour B', '2026-11-18', 1, '2026-11-20', '2026-11-22');
    expect((await avail(w, '2026-11-20')).available).toBe(1);
    // one booking taken for Tour A before the cutoff
    await ok(call('POST', u(w, `groups/${a}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-11-20', '2026-11-22') }] }, key()), 201);
    // nothing is released before the cutoff date
    const early = await ok(call('POST', u(w, `groups/${a}/release`), O), 201); expect(early.releasedRoomNights).toBe(2);       // by hand: the one unused room, 2 nights
    expect((await avail(w, '2026-11-20'))).toMatchObject({ blocked: 1, reserved: 1, available: 2 });
    expect((await ok(call('POST', u(w, `groups/${a}/release`), O), 201)).releasedRoomNights).toBe(0);                        // nothing left to release
    expect(await issues(w)).toEqual([]);
    // Tour B's cutoff arrives with the night audit
    const { releasedRoomNights } = await ok(call('POST', u(w, `groups/${b}/release`), O), 201); expect(releasedRoomNights).toBe(2);
    expect((await avail(w, '2026-11-20')).available).toBe(3);
    // Tour D's cutoff day closes: the night audit gives its unused rooms back (and leaves other groups alone)
    const dd = await mk('Tour D', '2026-11-10', 2, '2026-11-24', '2026-11-25'); const ee = await mk('Tour E', '2026-11-18', 1, '2026-11-24', '2026-11-25'); expect((await avail(w, '2026-11-24')).blocked).toBe(3);
    at('2026-11-10', '23:40'); const run = await ok(call('POST', u(w, 'night-audit/runs'), O, {})); expect(run.status).toBe('COMPLETED');
    expect((await avail(w, '2026-11-24')).blocked).toBe(1); expect((await ok(call('GET', u(w, `groups/${dd}`), O))).summary).toMatchObject({ roomNightsWaiting: 0, roomNightsReleased: 2 }); expect((await ok(call('GET', u(w, `groups/${ee}`), O))).summary.roomNightsWaiting).toBe(1);
    expect(await issues(w)).toEqual([]);
    const c = await mk('Tour C', '2026-11-15', 2, '2026-11-25', '2026-11-26'); expect((await avail(w, '2026-11-25')).blocked).toBe(2);
    await ok(call('POST', u(w, `groups/${c}/cancel`), O)); expect((await avail(w, '2026-11-25')).blocked).toBe(0);
    await code(call('POST', u(w, `groups/${c}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-11-25', '2026-11-26') }] }, key()), 409, 'GROUP_CLOSED');
    expect((await ok(call('GET', u(w, 'groups?status=CANCELLED'), O))).items.map((x: any) => x.code)).toEqual(['GRP-0005']);
    expect(await issues(w)).toEqual([]);
  });
});

describe('group bookings that start today', () => {
  it('lets a group arrive today and check in, alongside a later block for the same group', async () => {
    const w = await hotel(); at('2026-11-10', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-10' }).where('id', '=', w.pid).execute();
    const g = { name: 'Walk-in tour', contactName: 'Tour Leader', contactPhone: '03001234567', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12', rooms: 2 }, { roomTypeId: w.rt, arrival: '2026-11-20', departure: '2026-11-22', rooms: 1 }] };
    const made = await ok(call('POST', u(w, 'groups'), O, g), 201);
    const q = await quote(w, '2026-11-10', '2026-11-12');
    const r = await ok(call('POST', u(w, `groups/${made.id}/reservations`), O, { guestId: await guest(), source: 'WALK_IN', lines: [{ quoteToken: q }] }, key()), 201);
    expect(r.groupId).toBe(made.id);
    const rooms = (await call('GET', u(w, 'rooms'), O)).json().items as Array<{ id: string; number: string }>;
    const ci = await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-in`), O, { roomId: rooms.find((x) => x.number === '101')!.id, occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] });
    expect(ci.statusCode, ci.body).toBe(200);
    const d = await ok(call('GET', u(w, `groups/${made.id}`), O)); expect(d.reservations).toHaveLength(1); expect(d.blocks).toHaveLength(2);
    expect(await issues(w)).toEqual([]);
  });
});

describe('cancelling a whole group', () => {
  it('cancels every booking made for the group, and gives all its rooms back, in one step; it asks first, needs a reason, and refuses when a guest is in the house', async () => {
    const w = await hotel(); at('2026-11-10', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-10' }).where('id', '=', w.pid).execute();
    const g = await ok(call('POST', u(w, 'groups'), O, { name: 'Wedding party', contactName: 'Asad Malik', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.rt, arrival: '2026-12-10', departure: '2026-12-12', rooms: 3 }] }), 201);
    const book = async () => ok(call('POST', u(w, `groups/${g.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-12-10', '2026-12-12') }] }, key()), 201);
    const a = await book(), b = await book(); await book();
    // with bookings live, it asks first and says how many
    const ask = await code(call('POST', u(w, `groups/${g.id}/cancel`), O, {}), 409, 'GROUP_HAS_BOOKINGS'); expect(ask.bookings).toBe(3);
    await code(call('POST', u(w, `groups/${g.id}/cancel`), O, { cancelBookings: true }), 422, 'REASON_REQUIRED');
    // waiving the fees is for those who may, with a fresh second factor
    const agent = await addUser(T.tenantId, `agent${++n}@grp.test`); await assignRole(T.tenantId, agent, 'front_desk_agent', 'PROPERTY', w.pid);
    expect((await call('POST', u(w, `groups/${g.id}/cancel`), as(T.tenantId, agent), { cancelBookings: true, reason: 'Wedding called off', waiveFee: true })).statusCode).toBe(403);
    // a guest in the house stops it, and nothing is changed
    await adminDb.updateTable('property').set({ business_date: '2026-12-10' }).where('id', '=', w.pid).execute(); at('2026-12-10', '14:00');
    await ok(call('POST', u(w, `reservations/${a.id}/rooms/${a.lines[0].id}/check-in`), O, { roomId: (await call('GET', u(w, 'rooms'), O)).json().items[0].id, occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    await code(call('POST', u(w, `groups/${g.id}/cancel`), O, { cancelBookings: true, reason: 'Wedding called off' }), 409, 'GROUP_HAS_GUESTS_IN_HOUSE');
    expect((await ok(call('GET', u(w, `groups/${g.id}`), O))).reservations.filter((r: any) => r.status === 'CANCELLED')).toHaveLength(0);
    await ok(call('POST', u(w, `reservations/${a.id}/rooms/${a.lines[0].id}/undo-check-in`), O, { reason: 'test' }));
    // all together: the bookings, the group, and the stock
    const done = await ok(call('POST', u(w, `groups/${g.id}/cancel`), O, { cancelBookings: true, reason: 'Wedding called off', code: 'TRIP_CANCELLED' }));
    expect(done).toMatchObject({ status: 'CANCELLED', bookingsCancelled: 3 });
    const after = await ok(call('GET', u(w, `groups/${g.id}`), O)); expect(after.status).toBe('CANCELLED'); expect(after.reservations.every((r: any) => r.status === 'CANCELLED')).toBe(true); expect(b.id).toBeTruthy();
    expect((await avail(w, '2026-12-10'))).toMatchObject({ blocked: 0, reserved: 0, available: 4 });
    expect(await issues(w)).toEqual([]);
    await code(call('POST', u(w, `groups/${g.id}/cancel`), O, { cancelBookings: true, reason: 'again' }), 409, 'GROUP_CLOSED');
  });
});
