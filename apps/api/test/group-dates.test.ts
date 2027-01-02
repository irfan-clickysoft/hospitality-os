import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `gd-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gdt'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

/** Four Standard rooms (101-104) at 12,000 and two Deluxe (201-202) at 18,000. */
async function hotel(today: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GD${++n}`, name: `Wedding ${n}` })).json().id as string;
  const std = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  const dlx = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'DLX', name: 'Deluxe', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: std, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: dlx, from: 201, to: 202 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', channels: ['DIRECT', 'PHONE', 'WALKIN'] })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: std, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: dlx, amount: '18000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  await adminDb.updateTable('property').set({ business_date: today }).where('id', '=', pid).execute(); at(today, '10:00');
  return { pid, std, dlx, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const nights = (plan: Record<string, number>) => Object.entries(plan).map(([date, rooms]) => ({ date, rooms }));
const blocked = async (w: W, type: string, d: string) => {
  const next = new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return (await call('GET', u(w, `availability?from=${d}&to=${next}`), O)).json().roomTypes.find((x: any) => x.code === type).nights[0] as { blocked: number; reserved: number; available: number };
};
const issues = async (w: W) => (await call('GET', u(w, 'inventory-check'), O)).json().issues as Array<{ kind: string }>;
const guest = async () => (await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(9400000 + n).slice(-7)}`, nationality: 'PK' }), 201)).id as string;
/** A quote the way the group's booking screen asks: the group's held rooms count as free for its guests. */
const quote = async (w: W, gid: string, arrival: string, departure: string, extra: Record<string, unknown> = {}) =>
  (await ok(call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE', roomTypeId: w.std, groupId: gid, ...extra }))).options.find((o: any) => o.roomType.code === 'STD').quoteToken as string;
const book = async (w: W, gid: string, arrival: string, departure: string, extra: Record<string, unknown> = {}) => {
  const r = await call('POST', u(w, `groups/${gid}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, gid, arrival, departure, extra) }], ...(Object.keys(extra).length ? { discountReason: { code: 'NEGOTIATED' } } : {}) }, key());
  return r;
};
const booked = async (w: W, gid: string, arrival: string, departure: string, extra: Record<string, unknown> = {}) => { const r = await book(w, gid, arrival, departure, extra); expect(r.statusCode, r.body).toBe(201); const j = r.json(); return { id: j.id as string, line: j.lines[0].id as string }; };
const staff = async (w: W, role: string, limits?: object) => { const id = await addUser(T.tenantId, `${role}${++n}@gdt.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', id).execute(); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid, limits ? { limits } : {}); return as(T.tenantId, id); };

describe('a group whose guests come and go on different days', () => {
  it('holds a different number of rooms each night, and each guest takes only their own nights', async () => {
    const w = await hotel('2026-11-10');
    // a wedding: 1 room on the 10th, 3 on the 11th, the whole house of Standard rooms on the 12th, 2 on the 13th
    const plan = { '2026-12-10': 1, '2026-12-11': 3, '2026-12-12': 4, '2026-12-13': 2 };
    const g = await ok(call('POST', u(w, 'groups'), O, { name: 'Mustafa wedding', contactName: 'Seerat Mustafa', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.std, nights: nights(plan) }] }), 201);
    for (const [d, r] of Object.entries(plan)) expect((await blocked(w, 'STD', d)).blocked).toBe(r);
    expect((await blocked(w, 'STD', '2026-12-14')).blocked).toBe(0);
    let d = await ok(call('GET', u(w, `groups/${g.id}`), O));
    expect(d.blocks[0]).toMatchObject({ arrival: '2026-12-10', departure: '2026-12-14', rooms: 4, nights: 4, roomNights: 10, pickedNights: 0, waitingNights: 10 });
    expect(d.blocks[0].plan).toEqual([{ date: '2026-12-10', rooms: 1, booked: 0 }, { date: '2026-12-11', rooms: 3, booked: 0 }, { date: '2026-12-12', rooms: 4, booked: 0 }, { date: '2026-12-13', rooms: 2, booked: 0 }]);
    expect(d.summary).toMatchObject({ roomNightsHeld: 10, roomNightsWaiting: 10 });
    expect((await ok(call('GET', u(w, 'groups'), O))).items[0]).toMatchObject({ arrival: '2026-12-10', departure: '2026-12-14' });
    expect(await issues(w)).toEqual([]);

    // the whole house is held on the 12th: nobody else gets a Standard room that night, and the refusal says which night and how many are free
    const other = await code(call('POST', u(w, 'groups'), O, { name: 'Another party', contactName: 'Someone Else', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.std, nights: nights({ '2026-12-11': 1, '2026-12-12': 1 }) }] }), 409, 'GROUP_NOT_ENOUGH_ROOMS');
    expect(other.nights).toEqual([{ date: '2026-12-12', asked: 1, free: 0 }]); expect(other.detail).toContain('12 Dec (0 free, 1 asked)');
    // the plan must hold something, and say each night once
    await code(call('POST', u(w, 'groups'), O, { name: 'Empty', contactName: 'Nobody Here', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.std, nights: nights({ '2026-12-20': 0 }) }] }), 400, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'groups'), O, { name: 'Twice', contactName: 'Nobody Here', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.std, nights: [{ date: '2026-12-20', rooms: 1 }, { date: '2026-12-20', rooms: 2 }] }] }), 400, 'VALIDATION_FAILED');

    // the rooming list checks each guest's own dates against the nights held
    const rl = await ok(call('POST', u(w, `groups/${g.id}/rooming-list/preview`), O, { rows: [
      { fullName: 'Early Arrival', roomType: 'STD', arrival: '10/12/2026', departure: '12/12/2026' },
      { fullName: 'Late Arrival', roomType: 'STD', arrival: '13/12/2026', departure: '14/12/2026' },
      { fullName: 'Too Early', roomType: 'STD', arrival: '09/12/2026', departure: '11/12/2026' },
      { fullName: 'Second Early', roomType: 'STD', arrival: '10/12/2026', departure: '11/12/2026' } ] }));
    expect(rl.rows.map((r: any) => r.status === 'OK' ? 'OK' : r.errors[0])).toEqual(['OK', 'OK', 'DATES_OUTSIDE_BLOCK', 'BLOCK_FULL']);

    // guests on their own flights: each takes only their nights
    await booked(w, g.id, '2026-12-10', '2026-12-12');            // first to come
    await booked(w, g.id, '2026-12-11', '2026-12-14');            // the next day, to the end
    await booked(w, g.id, '2026-12-12', '2026-12-13');            // only the wedding night
    await booked(w, g.id, '2026-12-12', '2026-12-14');
    await booked(w, g.id, '2026-12-11', '2026-12-13');
    d = await ok(call('GET', u(w, `groups/${g.id}`), O));
    expect(d.blocks[0].plan.map((x: any) => x.booked)).toEqual([1, 3, 4, 2]);
    expect(d.summary).toMatchObject({ roomNightsHeld: 10, roomNightsPickedUp: 10, roomNightsWaiting: 0 });
    for (const day of Object.keys(plan)) expect((await blocked(w, 'STD', day)).blocked).toBe(0);
    // a night the group does not hold, or one already full, is named in the refusal
    const empty = await code(book(w, g.id, '2026-12-13', '2026-12-14'), 409, 'GROUP_BLOCK_EMPTY');
    expect(empty.nights).toEqual(['2026-12-13']); expect(empty.detail).toContain('13 Dec');
    expect(await issues(w)).toEqual([]);
  });

  it('lets staff change the rooms each night later, never below what guests booked or before today', async () => {
    const w = await hotel('2026-11-10');
    const g = await ok(call('POST', u(w, 'groups'), O, { name: 'Changing plans', contactName: 'Asad Malik', cutoffDate: '2026-12-01', blocks: [{ roomTypeId: w.std, nights: nights({ '2026-12-10': 2, '2026-12-11': 2 }) }] }), 201);
    const blockId = (await ok(call('GET', u(w, `groups/${g.id}`), O))).blocks[0].id as string;
    await booked(w, g.id, '2026-12-10', '2026-12-12');
    // one fewer on the 10th, one more on the 11th, and a night added after
    let r = await ok(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-10': 1, '2026-12-11': 3, '2026-12-12': 2 }) }));
    expect(r.blocks[0]).toMatchObject({ arrival: '2026-12-10', departure: '2026-12-13', rooms: 3, roomNights: 6, pickedNights: 2 });
    expect((await blocked(w, 'STD', '2026-12-10')).blocked).toBe(0); expect((await blocked(w, 'STD', '2026-12-11')).blocked).toBe(2); expect((await blocked(w, 'STD', '2026-12-12')).blocked).toBe(2);
    expect(await issues(w)).toEqual([]);
    // a night left out of the plan holds nothing; a booked night cannot go below its bookings
    const below = await code(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-11': 3 }) }), 409, 'GROUP_BELOW_BOOKED');
    expect(below.nights).toEqual([{ date: '2026-12-10', booked: 1 }]);
    await code(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-10': 1, '2026-12-11': 3, '2026-12-12': 5 }) }), 409, 'GROUP_NOT_ENOUGH_ROOMS');
    expect((await ok(call('GET', u(w, `groups/${g.id}`), O))).blocks[0].roomNights).toBe(6);                // nothing half-changed
    r = await ok(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-10': 1, '2026-12-11': 1 }) }));
    expect(r.blocks[0]).toMatchObject({ departure: '2026-12-12', roomNights: 2 }); expect((await blocked(w, 'STD', '2026-12-12')).blocked).toBe(0);
    // another room type joins the group, then leaves it again
    const dlx = await ok(call('POST', u(w, `groups/${g.id}/blocks`), O, { roomTypeId: w.dlx, nights: nights({ '2026-12-11': 2 }) }), 201);
    expect((await blocked(w, 'DLX', '2026-12-11')).blocked).toBe(2);
    r = await ok(call('PUT', u(w, `groups/${g.id}/blocks/${dlx.id}`), O, { nights: nights({ '2026-12-11': 0 }) }));
    expect(r.blocks.find((b: any) => b.id === dlx.id).releasedAt).not.toBeNull(); expect((await blocked(w, 'DLX', '2026-12-11')).blocked).toBe(0);
    await code(call('PUT', u(w, `groups/${g.id}/blocks/${dlx.id}`), O, { nights: nights({ '2026-12-11': 1 }) }), 409, 'GROUP_BLOCK_RELEASED');
    // once a night has passed it stays as it was
    await adminDb.updateTable('property').set({ business_date: '2026-12-11' }).where('id', '=', w.pid).execute(); at('2026-12-11', '10:00');
    await code(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-10': 2, '2026-12-11': 1 }) }), 422, 'GROUP_NIGHT_PAST');
    r = await ok(call('PUT', u(w, `groups/${g.id}/blocks/${blockId}`), O, { nights: nights({ '2026-12-11': 2 }) }));          // nights before today are left as they were
    expect(r.blocks[0].plan.slice(0, 2)).toEqual([{ date: '2026-12-10', rooms: 1, booked: 1 }, { date: '2026-12-11', rooms: 2, booked: 1 }]);
    expect(await issues(w)).toEqual([]);
  });

  it('lets one stay run across two blocks of the same room type', async () => {
    const w = await hotel('2026-11-10');
    const g = await ok(call('POST', u(w, 'groups'), O, { name: 'Two waves', contactName: 'Asad Malik', cutoffDate: '2026-12-01', blocks: [
      { roomTypeId: w.std, arrival: '2026-12-10', departure: '2026-12-12', rooms: 1 }, { roomTypeId: w.std, arrival: '2026-12-12', departure: '2026-12-14', rooms: 1 }] }), 201);
    await booked(w, g.id, '2026-12-10', '2026-12-14');
    const d = await ok(call('GET', u(w, `groups/${g.id}`), O)); expect(d.summary).toMatchObject({ roomNightsHeld: 4, roomNightsPickedUp: 4 });
    expect(await issues(w)).toEqual([]);
  });
});

describe('a guest who stays on after their group', () => {
  /** A group guest at 8,000 a night (the rate is 12,000), in room 101 from the 10th to the 12th. */
  async function inGroup() {
    const w = await hotel('2026-11-10');
    const g = await ok(call('POST', u(w, 'groups'), O, { name: 'Mustafa wedding', contactName: 'Seerat Mustafa', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.std, arrival: '2026-11-10', departure: '2026-11-12', rooms: 2 }] }), 201);
    const b = await booked(w, g.id, '2026-11-10', '2026-11-12', { agreedTotal: '16000' });
    await adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('id', '=', w.room['101']!).execute();
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room['101'], occupants: [{ fullName: 'Seerat Mustafa', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }, { fullName: 'Ali Mustafa', idType: 'CNIC', idNumber: '3520212345672', relationship: 'Brother' }] }));
    return { w, g, b, line: (tail: string) => u(w, `reservations/${b.id}/rooms/${b.line}/${tail}`) };
  }

  it('gets a booking of their own at today’s rate, in the same room; the group booking does not change', async () => {
    const { w, g, b, line } = await inGroup();
    // the group booking itself is not extended
    await code(call('POST', line('extend'), O, { departure: '2026-11-14' }), 409, 'GROUP_BOOKING_STAY_ON');
    let pv = await ok(call('GET', line('stay-on-preview?departure=2026-11-14'), O));
    expect(pv).toMatchObject({ from: '2026-11-12', departure: '2026-11-14', price: 'RATE', groupPrice: { amount: '8000.00' }, bookable: true, approvalRequired: false, room: { number: '101', free: true }, existing: null, total: { amount: '24000.00' } });
    expect(pv.group.code).toBe('GRP-0001');
    expect(pv.nights).toEqual([{ date: '2026-11-12', rate: '12000.00', price: '12000.00' }, { date: '2026-11-13', rate: '12000.00', price: '12000.00' }]);
    pv = await ok(call('GET', line('stay-on-preview?departure=2026-11-14&price=GROUP'), O));
    expect(pv.nights.map((x: any) => x.price)).toEqual(['8000.00', '8000.00']); expect(pv.total.amount).toBe('16000.00');
    pv = await ok(call('GET', line('stay-on-preview?departure=2026-11-14&discountKind=OFF&discountValue=2000'), O));
    expect(pv.total.amount).toBe('20000.00');
    await code(call('GET', line('stay-on-preview?departure=2026-11-12'), O), 422, 'EXTEND_NOT_LATER');

    const made = await ok(call('POST', line('stay-on'), O, { departure: '2026-11-14' }), 201);
    const own = made.reservation;
    expect(own.group).toBeNull(); expect(own.guest.fullName).toBe((await ok(call('GET', u(w, `reservations/${b.id}`), O))).guest.fullName);
    expect(own.lines[0]).toMatchObject({ arrival: '2026-11-12', departure: '2026-11-14', total: { amount: '24000.00' }, assignedRoom: { number: '101' }, continues: { reservationId: b.id, lineId: b.line } });
    expect(made.groupBooking).toMatchObject({ reservationId: b.id, departure: '2026-11-12' });
    // the group booking is as it was, and shows where the guest goes next
    const grp = await ok(call('GET', u(w, `reservations/${b.id}`), O));
    expect(grp.group).toMatchObject({ id: g.id, code: 'GRP-0001' });
    expect(grp.lines[0]).toMatchObject({ departure: '2026-11-12', total: { amount: '16000.00' }, stayOn: { reservationId: own.id, confirmationNo: own.confirmationNo, arrival: '2026-11-12' } });
    expect(grp.history.some((h: any) => h.action === 'STAY_ON_BOOKED')).toBe(true);
    expect((await ok(call('GET', u(w, `groups/${g.id}`), O))).reservations).toHaveLength(1);
    expect((await ok(call('GET', line('stay-on-preview?departure=2026-11-15'), O))).existing).toMatchObject({ confirmationNo: own.confirmationNo });
    await code(call('POST', line('stay-on'), O, { departure: '2026-11-15' }), 409, 'STAY_ON_EXISTS');
    expect(await issues(w)).toEqual([]);
  });

  it('keeps the group price only within the person’s discount limit, and refuses a room someone else has', async () => {
    const { w, g, line } = await inGroup();
    const desk = await staff(w, 'front_desk_agent', { maxDiscountPct: 10 });
    await code(call('POST', line('stay-on'), desk, { departure: '2026-11-14', price: 'GROUP' }), 403, 'APPROVAL_REQUIRED');
    expect((await ok(call('GET', line('stay-on-preview?departure=2026-11-14&price=GROUP'), desk))).approvalRequired).toBe(true);
    expect((await ok(call('GET', line('stay-on-preview?departure=2026-11-14'), desk))).existing).toBeNull();        // nothing was booked
    // the owner may: the nights cost what the guest paid in the group, with the reason on record
    const own = (await ok(call('POST', line('stay-on'), O, { departure: '2026-11-13', price: 'GROUP' }), 201)).reservation;
    expect(own.lines[0].total.amount).toBe('8000.00');
    // a second guest whose room is booked by someone else right after the group
    const other = await booked(w, g.id, '2026-11-10', '2026-11-12');
    await adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('id', '=', w.room['102']!).execute();
    await ok(call('POST', u(w, `reservations/${other.id}/rooms/${other.line}/check-in`), O, { roomId: w.room['102'], occupants: [{ fullName: 'Second Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345673' }] }));
    const q = (await ok(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-12', departure: '2026-11-13', adults: 2, channel: 'PHONE', roomTypeId: w.std }))).options[0].quoteToken;
    const next = await ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q }] }, key()), 201);
    await ok(call('PUT', u(w, `reservations/${next.id}/rooms/${next.lines[0].id}/assignment`), O, { roomId: w.room['102'] }));
    const pv = await ok(call('GET', u(w, `reservations/${other.id}/rooms/${other.line}/stay-on-preview?departure=2026-11-14`), O));
    expect(pv.room).toMatchObject({ number: '102', free: false, conflictFrom: '2026-11-12', conflictBooking: next.confirmationNo });
    await code(call('POST', u(w, `reservations/${other.id}/rooms/${other.line}/stay-on`), O, { departure: '2026-11-14' }), 409, 'ROOM_NOT_FREE_FOR_STAY_ON');
    // a booking that is not a group's is extended as before
    await code(call('GET', u(w, `reservations/${next.id}/rooms/${next.lines[0].id}/stay-on-preview?departure=2026-11-14`), O), 422, 'NOT_A_GROUP_BOOKING');
  });

  it('takes kitchen orders that were not handed over yet along to their own booking, and charges them there; what the guest already had is put on the group stay’s bill first', async () => {
    const { w, b, line } = await inGroup();
    const own = (await ok(call('POST', line('stay-on'), O, { departure: '2026-11-14' }), 201)).reservation; const F = (tail: string) => u(w, `fnb/${tail}`);
    for (const day of ['2026-11-10', '2026-11-11']) { at(day, '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {})); }
    at('2026-11-12', '10:00'); const dish = await ok(call('POST', F('menu'), O, { category: 'Mains', name: 'Halwa puri', price: '700' }), 201);
    const order = (quantity: number) => ok(call('POST', F('orders'), O, { reservationRoomId: b.line, lines: [{ menuItemId: dish.id, quantity }] }), 201);
    const had = await order(1); const coming = await order(2); await ok(call('POST', F(`orders/${coming.id}/prepare`), O, {}));
    await ok(call('POST', F(`orders/${had.id}/at-check-out`), O, { had: true }));
    const folio = (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio; await ok(call('POST', u(w, 'cashier/sessions'), O, { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `folios/${folio.id}/payments`), O, { method: 'CASH', amount: folio.balance.amount }, key()), 201);
    await ok(call('POST', line('changeover'), O, {}));
    expect((await ok(call('GET', F(`reservations/${b.id}/orders`), O))).items.map((o: any) => o.id)).toEqual([had.id]);
    expect((await ok(call('GET', F(`reservations/${own.id}/orders`), O))).items).toEqual([expect.objectContaining({ id: coming.id, status: 'PREPARING', room: '101' })]);
    // the kitchen goes on with it as before, and it lands on the bill that is still open
    await ok(call('POST', F(`orders/${coming.id}/ready`), O, {})); await ok(call('POST', F(`orders/${coming.id}/deliver`), O, {}));
    const food = async (id: string) => (await ok(call('GET', u(w, `reservations/${id}/folio`), O))).postings.filter((p: any) => p.txnCode === 'FNB').map((p: any) => p.amount.amount);
    expect(await food(b.id)).toEqual(['700.00']); expect(await food(own.id)).toEqual(['1400.00']); expect(await issues(w)).toEqual([]);
    expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
  });

  it('takes a bag of laundry that is not back yet along to their own booking, and charges it there', async () => {
    const { w, b, line } = await inGroup();
    const own = (await ok(call('POST', line('stay-on'), O, { departure: '2026-11-14' }), 201)).reservation; const G = (tail = '') => u(w, `laundry${tail}`);
    for (const day of ['2026-11-10', '2026-11-11']) { at(day, '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {})); }
    at('2026-11-12', '10:00'); const shirt = (await ok(call('POST', G('/prices'), O, { name: 'Shirt', wash: '150' }), 201)).id; const today = (await ok(call('GET', G(), O))).today;
    const bag = await ok(call('POST', G('/tickets'), O, { lineId: b.line, dueOn: today, lines: [{ priceId: shirt, service: 'WASH', qty: 2 }] }), 201);
    const folio = (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio; await ok(call('POST', u(w, 'cashier/sessions'), O, { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `folios/${folio.id}/payments`), O, { method: 'CASH', amount: folio.balance.amount }, key()), 201);
    await ok(call('POST', line('changeover'), O, {}));                                    // a plain check-out would have refused: the bag is not on the bill
    expect((await ok(call('GET', G(), O))).open).toEqual([expect.objectContaining({ id: bag.id, room: '101', status: 'OPEN' })]);
    await ok(call('POST', G(`/tickets/${bag.id}/deliver`), O, { total: '300.00' }));
    const laundry = async (id: string) => (await ok(call('GET', u(w, `reservations/${id}/folio`), O))).postings.filter((p: any) => p.txnCode === 'LAUNDRY' && p.type === 'CHARGE').map((p: any) => p.amount.amount);
    expect(await laundry(b.id)).toEqual([]); expect(await laundry(own.id)).toEqual(['300.00']);
    expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
  });

  it('moves onto their own booking on the last group day in one step, in the same room, with the same people', async () => {
    const { w, b, line } = await inGroup();
    const own = (await ok(call('POST', line('stay-on'), O, { departure: '2026-11-14' }), 201)).reservation;
    await code(call('POST', line('changeover'), O, {}), 422, 'CHANGEOVER_TOO_EARLY');
    for (const day of ['2026-11-10', '2026-11-11']) { at(day, '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {})); }
    at('2026-11-12', '10:00');
    // the group stay's bill is settled the usual way first (here paid; in a group, usually moved onto the group bill)
    await code(call('POST', line('changeover'), O, {}), 409, 'BALANCE_DUE');
    const folio = (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio;
    await ok(call('POST', u(w, 'cashier/sessions'), O, { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `folios/${folio.id}/payments`), O, { method: 'CASH', amount: folio.balance.amount }, key()), 201);
    // what the desk was asked to do as the guest leaves the group stay and as their own begins: the changeover waits for each, as check-out and check-in do
    const alert = async (id: string, moment: string, message: string) => (await ok(call('POST', u(w, `reservations/${id}/alerts`), O, { moment, message }), 201)).items.at(-1).id as string;
    const outAlert = await alert(b.id, 'CHECK_OUT', 'Take back the group lanyard'); const inAlert = await alert(own.id, 'CHECK_IN', 'New key card for the own booking');
    expect((await code(call('POST', line('changeover'), O, {}), 409, 'ALERTS_OPEN')).alerts.map((a: any) => a.id)).toEqual([outAlert]);
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${outAlert}/done`), O));
    expect((await code(call('POST', line('changeover'), O, {}), 409, 'ALERTS_OPEN')).alerts.map((a: any) => a.id)).toEqual([inAlert]);
    await ok(call('POST', u(w, `reservations/${own.id}/alerts/${inAlert}/done`), O));
    const hkBefore = await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['101']!).executeTakeFirstOrThrow();
    const tasksBefore = await adminDb.selectFrom('housekeeping_task').select('id').where('room_id', '=', w.room['101']!).execute();
    const r = await ok(call('POST', line('changeover'), O, {}));
    expect(r.groupBooking.lines[0].status).toBe('CHECKED_OUT');
    expect(r.reservation.lines[0]).toMatchObject({ status: 'CHECKED_IN', assignedRoom: { number: '101' } });
    expect(r.reservation.id).toBe(own.id);
    // the room was not freed for cleaning, and nobody is asked to clean it as a departure
    expect((await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['101']!).executeTakeFirstOrThrow()).hk_status).toBe(hkBefore.hk_status);
    expect(await adminDb.selectFrom('housekeeping_task').select('id').where('room_id', '=', w.room['101']!).execute()).toHaveLength(tasksBefore.length);
    // the same two people are registered on the new stay, with their documents
    const occ = await ok(call('GET', u(w, `reservations/${own.id}/rooms/${own.lines[0].id}/guests`), O));
    expect(occ.items.map((o: any) => [o.fullName, o.isPrimary, o.idType])).toEqual([['Seerat Mustafa', true, 'CNIC'], ['Ali Mustafa', false, 'CNIC']]);
    const revealed = await ok(call('GET', u(w, `reservations/${own.id}/rooms/${own.lines[0].id}/guests?reveal=true`), OM));
    expect(revealed.items[0].idNumber).toBe('35202-1234567-1');
    expect(r.reservation.history.some((h: any) => h.action === 'CONTINUES_GROUP_STAY')).toBe(true);
    await code(call('POST', line('changeover'), O, {}), 404, 'NO_STAY_ON');
    expect(await issues(w)).toEqual([]);
    // the new stay is on the guest's own bill, not the group booking's
    const ownFolio = (await ok(call('GET', u(w, `reservations/${own.id}/folio`), O))).folio;
    expect(ownFolio.id).not.toBe(folio.id); expect(ownFolio.status).toBe('OPEN');
    expect(r.groupBooking.lines[0].total.amount).toBe('16000.00'); expect(r.reservation.lines[0].total.amount).toBe('24000.00');
  });
});
