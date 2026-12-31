import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HousekeepingEveningScheduler } from '../src/housekeeping/evening.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): turndown tasks on an evening schedule (12.10), the optional PICKUP
// status for a room that needs a quick touch-up (12.25), minibar and laundry posted from the housekeeping phone by permission (12.28), and pick-ups and
// drop-offs with their driver (14.06).
const K = p1Kit('dhk2');
const { call, ok, code, key, at, hotel, u, setBd: setBdOnly, staff, guest, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const setBd = async (w: W, d: string, time = '10:00') => { await setBdOnly(w, d); at(d, time); };
const hk = (w: W, tail: string) => u(w, `housekeeping/${tail}`);
const book = async (w: W, arrival: string, departure: string, guestId?: string) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: guestId ?? await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201) as Promise<{ id: string; lines: Array<{ id: string }> }>;
};
const tasksOf = async (w: W, roomId: string) => (await ok(call('GET', hk(w, 'board'), O()))).rooms.find((r: any) => r.id === roomId).tasks as Array<{ id: string; type: string; status: string; priority: number }>;
const hkOf = async (w: W, roomId: string) => (await ok(call('GET', hk(w, 'board'), O()))).rooms.find((r: any) => r.id === roomId).hkStatus as string;
const evening = () => runWithTenant({ tenantId: K.k.T.tenantId, requestId: 'test' }, () => K.k.app.get(HousekeepingEveningScheduler).roundForTenant());

describe('turndown and the touch-up status', () => {
  it('makes turndown tasks in the evening for the rooms in the house, leaves the room as it is, and skips do-not-disturb', async () => {
    const w = await hotel({ rooms: 4 });
    await setBd(w, '2026-11-05');
    const vip = await guest(); await adminDb.updateTable('guest').set({ vip: true }).where('id', '=', vip).execute();
    const a = await book(w, '2026-11-05', '2026-11-08', vip), b = await book(w, '2026-11-05', '2026-11-07'), c = await book(w, '2026-11-05', '2026-11-07');
    await checkIn(w, a, w.room['101']!); await checkIn(w, b, w.room['102']!); await checkIn(w, c, w.room['103']!);
    const sup = await staff(w, 'housekeeping_supervisor'), maid = await staff(w, 'housekeeper');

    // off by default: nothing is made, by hand or by the evening round
    await code(call('POST', hk(w, 'turndown'), sup), 409, 'TURNDOWN_OFF');
    await code(call('PUT', hk(w, 'settings'), sup, { turndown: 'ALL' }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', hk(w, 'settings'), O(), {}), 400, 'VALIDATION_FAILED');
    await code(call('PUT', hk(w, 'settings'), O(), { turndownAt: '23:30' }), 400, 'VALIDATION_FAILED');
    expect(await ok(call('PUT', hk(w, 'settings'), O(), { turndown: 'VIP', turndownAt: '19:30' }))).toEqual({ requireInspection: false, pickup: false, turndown: 'VIP', turndownAt: '19:30' });

    // the evening round waits for the branch's time, then makes the VIP guest's turndown only
    at('2026-11-05', '19:00'); expect(await evening()).toBe(0);
    at('2026-11-05', '19:45'); expect(await evening()).toBe(1);
    expect((await tasksOf(w, w.room['101']!)).map((t) => [t.type, t.priority])).toEqual([['TURNDOWN', 2]]);
    expect(await tasksOf(w, w.room['102']!)).toEqual([]);

    // every room: the others are added, once; a room with do-not-disturb gets its task skipped
    await ok(call('PUT', hk(w, `rooms/${w.room['103']}/dnd`), maid, { dnd: true }));
    await ok(call('PUT', hk(w, 'settings'), O(), { turndown: 'ALL' }));
    expect(await ok(call('POST', hk(w, 'turndown'), sup))).toEqual({ businessDate: '2026-11-05', made: 1, skippedDnd: 1 });
    expect(await ok(call('POST', hk(w, 'turndown'), sup))).toEqual({ businessDate: '2026-11-05', made: 0, skippedDnd: 0 });
    at('2026-11-05', '23:10'); expect(await evening()).toBe(0);
    expect((await tasksOf(w, w.room['103']!)).map((t) => [t.type, t.status])).toEqual([['TURNDOWN', 'SKIPPED']]);

    // a turndown is a service in an occupied room: starting and finishing it leave the room's state alone
    const t = (await tasksOf(w, w.room['102']!)).find((x) => x.type === 'TURNDOWN')!;
    await ok(call('POST', hk(w, 'tasks/assign'), sup, { taskIds: [t.id], assigneeId: (await adminDb.selectFrom('staff_user').select('id').where('email', 'like', 'housekeeper%@dhk2.test').orderBy('created_at', 'desc').executeTakeFirstOrThrow()).id }));
    const before = await hkOf(w, w.room['102']!);
    const mine = (await ok(call('GET', hk(w, 'my-tasks'), maid))).items;
    expect(mine.map((x: any) => x.type)).toEqual(['TURNDOWN']);
    await ok(call('POST', hk(w, `tasks/${t.id}/start`), maid, {}));
    expect(await hkOf(w, w.room['102']!)).toBe(before);
    const done = await ok(call('POST', hk(w, `tasks/${t.id}/finish`), maid, {}));
    expect(done).toMatchObject({ status: 'DONE', inspection: null, credit: 0.25 });
    expect(await hkOf(w, w.room['102']!)).toBe(before);
    // the guest says no thanks: the attendant can skip it
    const t1 = (await tasksOf(w, w.room['101']!)).find((x) => x.type === 'TURNDOWN')!;
    await ok(call('POST', hk(w, `tasks/${t1.id}/skip`), sup, { reason: 'Guest said no thanks' }));
    // a guest who moves into the room the same evening gets a turndown of their own
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0]!.id}/undo-check-in`), O(), { reason: 'Checked into the wrong booking' }));
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O(), { reason: 'Booked twice', code: 'PLANS_CHANGED' }));
    const e = await book(w, '2026-11-05', '2026-11-07');
    await checkIn(w, e, w.room['102']!);
    expect(await ok(call('POST', hk(w, 'turndown'), sup))).toEqual({ businessDate: '2026-11-05', made: 1, skippedDnd: 0 });
    expect((await tasksOf(w, w.room['102']!)).filter((x) => x.type === 'TURNDOWN').map((x) => x.status).sort()).toEqual(['DONE', 'PENDING']);
    // the desk can add one for a guest who asks
    expect(await ok(call('POST', hk(w, 'tasks'), sup, { roomId: w.room['101']!, taskType: 'TURNDOWN' }), 201)).toMatchObject({ type: 'TURNDOWN', credit: 0.25 });
  });

  it('marks a clean room for a touch-up where the branch switches it on; it is not ready until the touch-up is done', async () => {
    const w = await hotel({ rooms: 3 });
    await setBd(w, '2026-11-05');
    const sup = await staff(w, 'housekeeping_supervisor'), maid = await staff(w, 'housekeeper'), desk = await staff(w, 'front_desk_agent');
    const room = w.room['101']!;
    await code(call('POST', hk(w, `rooms/${room}/pickup`), sup, {}), 409, 'PICKUP_OFF');
    await ok(call('PUT', hk(w, 'settings'), O(), { pickup: true }));
    await code(call('POST', hk(w, `rooms/${room}/pickup`), sup, { note: 'x'.repeat(301) }), 400, 'VALIDATION_FAILED');

    // a guest arrives in it today: the touch-up is urgent, and check-in waits for it
    const r = await book(w, '2026-11-05', '2026-11-06');
    await ok(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/assignment`), O(), { roomId: room }));
    const task = await ok(call('POST', hk(w, `rooms/${room}/pickup`), desk, { note: 'Shown to a walk-in' }), 201);
    expect(task).toMatchObject({ type: 'PICKUP', priority: 2, roomStatus: 'PICKUP', notes: 'Shown to a walk-in', credit: 0.25 });
    await code(call('POST', hk(w, `rooms/${room}/pickup`), sup, {}), 409, 'ROOM_NOT_CLEAN');
    expect((await ok(call('GET', hk(w, 'board'), O()))).summary.byStatus.PICKUP).toBe(1);
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/check-in`), O(), { roomId: room, occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520299887761', nationality: 'PK' }] }), 409, 'ROOM_NOT_READY');
    const free = await ok(call('GET', u(w, `available-rooms?roomTypeId=${w.rt}&arrival=2026-11-05&departure=2026-11-06`), O()));
    expect(free.items.find((x: any) => x.id === room)?.rank?.ready ?? false).toBe(false);

    // the attendant does it: putting it down brings the room back to PICKUP, finishing makes it clean, with no inspection asked
    await ok(call('PUT', hk(w, 'settings'), O(), { requireInspection: true }));
    await ok(call('POST', hk(w, `tasks/${task.id}/start`), maid, {}));
    expect(await hkOf(w, room)).toBe('CLEANING');
    await ok(call('POST', hk(w, `tasks/${task.id}/release`), maid, {}));
    expect(await hkOf(w, room)).toBe('PICKUP');
    await ok(call('POST', hk(w, `tasks/${task.id}/start`), maid, {}));
    expect(await ok(call('POST', hk(w, `tasks/${task.id}/finish`), maid, {}))).toMatchObject({ status: 'DONE', inspection: null, roomStatus: 'CLEAN' });
    await checkIn(w, r, room);

    // a touch-up called off: the room is clean again; switching touch-ups off makes any room still waiting for one dirty
    const t2 = await ok(call('POST', hk(w, `rooms/${w.room['102']}/pickup`), sup, {}), 201);
    expect(t2.priority).toBe(3);
    await ok(call('POST', hk(w, `tasks/${t2.id}/cancel`), sup, { reason: 'Not needed after all' }));
    expect(await hkOf(w, w.room['102']!)).toBe('CLEAN');
    await ok(call('POST', hk(w, `rooms/${w.room['103']}/pickup`), sup, {}), 201);
    await ok(call('PUT', hk(w, 'settings'), O(), { pickup: false }));
    expect(await hkOf(w, w.room['103']!)).toBe('DIRTY');
    const history = await adminDb.selectFrom('room_status_event').select(['from_status', 'to_status', 'reason']).where('room_id', '=', room).orderBy('occurred_at').orderBy('seq').execute();
    expect(history.map((h) => h.to_status)).toEqual(['PICKUP', 'CLEANING', 'PICKUP', 'CLEANING', 'CLEAN']);
  });
});

describe('charges from the housekeeping phone', () => {
  it('posts the extras the manager marks for housekeeping to the bill of the guest in the room, by permission only', async () => {
    const w = await hotel({ rooms: 3 });
    await setBd(w, '2026-11-05');
    const water = await ok(call('POST', u(w, 'addons'), O(), { code: 'MBW', name: 'Minibar water', txnCode: 'MINIBAR', price: '150', hkPost: true }), 201);
    const shirt = await ok(call('POST', u(w, 'addons'), O(), { code: 'LSH', name: 'Shirt washed', txnCode: 'LAUNDRY', price: '400' }), 201);
    expect(water.hkPost).toBe(true); expect(shirt.hkPost).toBe(false);
    await code(call('POST', u(w, 'addons'), O(), { code: 'APT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'TRANSPORT_THIRDPARTY', price: '3000', hkPost: true }), 400, 'VALIDATION_FAILED');
    const s2 = await ok(call('PATCH', u(w, `addons/${shirt.id}`), O(), { hkPost: true, version: shirt.version }));
    expect(s2.hkPost).toBe(true);
    const r = await book(w, '2026-11-05', '2026-11-07');
    await checkIn(w, r, w.room['101']!);
    const sup = await staff(w, 'housekeeping_supervisor'), maid = await staff(w, 'housekeeper');

    // the housekeeper does not have the right by default; the supervisor does
    await code(call('GET', hk(w, 'charge-options'), maid), 403, 'PERMISSION_DENIED');
    await code(call('POST', hk(w, 'charges'), maid, { roomId: w.room['101'], items: [{ addonId: water.id, quantity: 1 }] }), 403, 'PERMISSION_DENIED');
    const opts = await ok(call('GET', hk(w, 'charge-options'), sup));
    expect(opts.items.map((x: any) => [x.name, x.price])).toEqual([['Shirt washed', '400.00'], ['Minibar water', '150.00']]);
    expect(opts.rooms.map((x: any) => x.number)).toEqual(['101']);

    await code(call('POST', hk(w, 'charges'), sup, { roomId: w.room['102'], items: [{ addonId: water.id, quantity: 1 }] }), 409, 'NO_GUEST_IN_ROOM');
    await code(call('POST', hk(w, 'charges'), sup, { roomId: w.room['101'], items: [{ addonId: water.id, quantity: 21 }] }), 400, 'VALIDATION_FAILED');
    await code(call('POST', hk(w, 'charges'), sup, { roomId: w.room['101'], items: [{ addonId: water.id, quantity: 1 }, { addonId: water.id, quantity: 2 }] }), 422, 'VALIDATION_FAILED');
    await ok(call('PATCH', u(w, `addons/${shirt.id}`), O(), { hkPost: false, version: s2.version }));
    await code(call('POST', hk(w, 'charges'), sup, { roomId: w.room['101'], items: [{ addonId: shirt.id, quantity: 1 }] }), 422, 'ITEM_NOT_FOR_HOUSEKEEPING');

    const posted = await ok(call('POST', hk(w, 'charges'), sup, { roomId: w.room['101'], items: [{ addonId: water.id, quantity: 3 }], note: 'Two bottles and one large' }), 201);
    expect(posted).toMatchObject({ room: '101', total: '450.00', lines: [{ name: 'Minibar water', quantity: 3, amount: '450.00' }] });
    const bill = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    const p = bill.postings.find((x: any) => x.id === posted.lines[0].postingId);
    expect(p).toMatchObject({ type: 'CHARGE', txnCode: 'MINIBAR', description: 'Minibar water', amount: { amount: '450.00' }, quantity: 3, sourceType: 'HOUSEKEEPING', lineId: r.lines[0]!.id });
    const day = await ok(call('GET', hk(w, 'charges'), sup));
    expect(day.items.map((x: any) => [x.room, x.item, x.quantity, x.amount, x.reversed])).toEqual([['101', 'Minibar water', 3, '450.00', false]]);
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', '=', 'housekeeping.post_charge').execute();
    expect(audit).toHaveLength(1);
  });
});

describe('pick-ups and drop-offs', () => {
  it('keeps the branch drivers, gives a transfer its driver and marks the trip done', async () => {
    const w = await hotel({ rooms: 2 });
    await setBd(w, '2026-11-05');
    const desk = await staff(w, 'front_desk_agent'), maid = await staff(w, 'housekeeper');
    const apt = await ok(call('POST', u(w, 'addons'), O(), { code: 'APT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'TRANSPORT_THIRDPARTY', price: '3000' }), 201);
    const cake = await ok(call('POST', u(w, 'addons'), O(), { code: 'CK', name: 'Cake', txnCode: 'FNB', price: '2000' }), 201);
    const r = await book(w, '2026-11-05', '2026-11-07');
    const pick = await ok(call('POST', u(w, `reservations/${r.id}/extras`), desk, { lineId: r.lines[0]!.id, addonId: apt.id, serviceDate: '2026-11-05', serviceTime: '14:30', transfer: { flight: 'PK-301', place: 'Arrivals hall', passengers: 2 } }), 201);
    const ck = await ok(call('POST', u(w, `reservations/${r.id}/extras`), desk, { lineId: r.lines[0]!.id, addonId: cake.id, serviceDate: '2026-11-06' }), 201);

    await code(call('POST', u(w, 'drivers'), maid, { name: 'Akram' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', u(w, 'drivers'), desk, { name: 'Akram', phone: 'call me' }), 400, 'VALIDATION_FAILED');
    const akram = await ok(call('POST', u(w, 'drivers'), desk, { name: 'Akram', phone: '0300 1234567', vehicle: 'White Corolla LEA-1234' }), 201);
    await code(call('POST', u(w, 'drivers'), desk, { name: ' akram ' }), 409, 'DRIVER_EXISTS');
    const bilal = await ok(call('POST', u(w, 'drivers'), desk, { name: 'Bilal' }), 201);
    expect((await ok(call('GET', u(w, 'drivers'), desk))).items.map((d: any) => d.name)).toEqual(['Akram', 'Bilal']);

    await code(call('PUT', u(w, `extras/${ck.id}/driver`), desk, { driverId: akram.id }), 422, 'NOT_A_TRANSFER');
    expect(await ok(call('PUT', u(w, `extras/${pick.id}/driver`), desk, { driverId: akram.id }))).toMatchObject({ driver: { name: 'Akram', vehicle: 'White Corolla LEA-1234' }, tripDone: false });
    await ok(call('PATCH', u(w, `drivers/${bilal.id}`), desk, { active: false }));
    await code(call('PUT', u(w, `extras/${pick.id}/driver`), desk, { driverId: bilal.id }), 422, 'DRIVER_INACTIVE');
    let today = (await ok(call('GET', u(w, 'extras'), desk))).items.find((x: any) => x.id === pick.id);
    expect(today).toMatchObject({ driver: { name: 'Akram', phone: '0300 1234567' }, tripDone: false, transfer: { flight: 'PK-301' } });
    expect(await ok(call('POST', u(w, `extras/${pick.id}/trip`), desk, { done: true }))).toEqual({ id: pick.id, tripDone: true });
    today = (await ok(call('GET', u(w, 'extras'), desk))).items.find((x: any) => x.id === pick.id);
    expect(today.tripDone).toBe(true);
    await ok(call('POST', u(w, `extras/${pick.id}/trip`), desk, { done: false }));
    // a cancelled transfer keeps its driver on record but takes no more changes
    await ok(call('POST', u(w, `reservations/${r.id}/extras/${pick.id}/cancel`), desk));
    await code(call('POST', u(w, `extras/${pick.id}/trip`), desk, { done: true }), 409, 'EXTRA_GONE');
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', 'like', 'transport.%').orderBy('occurred_at').execute();
    expect(audit.map((a) => a.action)).toEqual(['transport.driver', 'transport.trip_done', 'transport.trip_undone']);
  });
});
