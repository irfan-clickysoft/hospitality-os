import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

/** Phase 1, work package B1: the list of booking sources (register 04.17, 11.14), and nights with more bookings than rooms (05.09). */
const K = p1Kit('b1so');
const { call, ok, code, key, hotel, u, setBd, staff, quote, guest, book, detail, checkIn, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);
const O = () => K.k.O; const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
const sources = async (h = O()) => (await ok(call('GET', '/v1/booking-sources', h))).items as any[];
const source = async (c: string) => (await sources()).find((s) => s.code === c);

describe('booking sources', () => {
  let w: W;
  beforeAll(async () => { w = await hotel(); });

  it('starts as the built-in list, and a business adds its own with a code made from the name', async () => {
    const before = await sources();
    expect(before.map((s) => s.code)).toEqual(['WALK_IN', 'PHONE', 'WHATSAPP', 'WEBSITE', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER']);
    expect(await ok(call('POST', '/v1/booking-sources', O(), { name: 'Trip.com', kind: 'OTA' }), 201)).toMatchObject({ code: 'OTA_TRIP', name: 'Trip.com', ota: true, reportsAs: 'OTA_OTHER', active: true, builtIn: false });
    expect((await ok(call('POST', '/v1/booking-sources', O(), { name: 'Expedia', nameUr: 'ایکسپیڈیا', kind: 'OTA' }), 201)).code).toBe('OTA_EXPEDIA');
    expect(await ok(call('POST', '/v1/booking-sources', O(), { name: 'Instagram', kind: 'DIRECT', reportsAs: 'WHATSAPP' }), 201)).toMatchObject({ code: 'DIRECT_INSTAGRAM', ota: false, reportsAs: 'WHATSAPP' });
    await code(call('POST', '/v1/booking-sources', O(), { name: 'airbnb', kind: 'OTA' }), 409, 'SOURCE_EXISTS');
    await code(call('POST', '/v1/booking-sources', O(), { name: 'EXPEDIA', kind: 'DIRECT' }), 409, 'SOURCE_EXISTS');
    await code(call('POST', '/v1/booking-sources', O(), { name: 'Hotels', kind: 'OTA', reportsAs: 'PHONE' }), 400, 'VALIDATION_FAILED');
  });

  it('is seen by everyone at a branch and changed only by whoever manages the business', async () => {
    const desk = await staff(w, 'front_desk_agent'); const acc = await staff(w, 'accountant');
    expect((await sources(desk)).length).toBe(15); expect((await sources(acc)).length).toBe(15);
    await code(call('POST', '/v1/booking-sources', desk, { name: 'Facebook', kind: 'DIRECT' }), 403, 'PERMISSION_DENIED');
    await code(call('PATCH', '/v1/booking-sources/OTA_EXPEDIA', desk, { active: false }), 403, 'PERMISSION_DENIED');
  });

  it('switches built-in ones off, but not those the system books with, and keeps their names', async () => {
    expect((await ok(call('PATCH', '/v1/booking-sources/OTA_AGODA', O(), { active: false }))).active).toBe(false);
    await code(call('PATCH', '/v1/booking-sources/WEBSITE', O(), { active: false }), 409, 'SOURCE_ALWAYS_ON');
    await code(call('PATCH', '/v1/booking-sources/PHONE', O(), { name: 'Call' }), 409, 'SOURCE_BUILT_IN');
    await code(call('PATCH', '/v1/booking-sources/OTA_NOPE', O(), { active: false }), 404, 'NOT_FOUND');
    await code(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'OTA_AGODA', externalRef: 'A1', lines: [{ quoteToken: await quote(w) }] }, key()), 422, 'SOURCE_OFF');
    await ok(call('PATCH', '/v1/booking-sources/OTA_AGODA', O(), { active: true }));
  });

  it('a booking takes a source from the list, and no other', async () => {
    const r = await book(w, { source: 'OTA_EXPEDIA', extra: { externalRef: 'EXP-1' } });
    expect(await detail(w, r.id)).toMatchObject({ source: 'OTA_EXPEDIA' });
    await code(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'OTA_MADE_UP', lines: [{ quoteToken: await quote(w) }] }, key()), 400, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'nonsense', lines: [{ quoteToken: await quote(w) }] }, key()), 400, 'VALIDATION_FAILED');
    // the database itself refuses what is not on the list
    await expect(adminDb.updateTable('reservation').set({ source: 'OTA_MADE_UP' }).where('id', '=', r.id).execute()).rejects.toThrow(/not on the list/);
  });

  it('a renamed source shows its new name on old bookings in reports, and one switched off still works for its bookings', async () => {
    await book(w, { source: 'DIRECT_INSTAGRAM' });
    await ok(call('PATCH', '/v1/booking-sources/DIRECT_INSTAGRAM', O(), { name: 'Instagram & Facebook', active: false }));
    const rep = await ok(call('GET', u(w, 'insights/channel-performance?from=2026-11-01&to=2026-11-30'), O()));
    expect(rep.rows).toEqual(expect.arrayContaining([expect.objectContaining({ what: 'Expedia', as: 'Other OTA' }), expect.objectContaining({ what: 'Instagram & Facebook', as: 'WhatsApp' })]));
    expect(rep.columns.map((c: any) => c.key)).toContain('as');
    await code(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'DIRECT_INSTAGRAM', lines: [{ quoteToken: await quote(w) }] }, key()), 422, 'SOURCE_OFF');
  });

  it('follows the commission rate of the source it counts as, until it has its own', async () => {
    await ok(call('PUT', u(w, 'commission/rates/OTA_OTHER'), OM(), { pct: 15, settlement: 'WE_PAY' }));
    let r = (await ok(call('GET', u(w, 'commission/rates'), OM()))).items.find((x: any) => x.source === 'OTA_EXPEDIA'); expect(r.follows).toBe('OTA_OTHER');
    await ok(call('PUT', u(w, 'commission/rates/OTA_EXPEDIA'), OM(), { pct: 18, settlement: 'WE_PAY' }));
    r = (await ok(call('GET', u(w, 'commission/rates'), OM()))).items.find((x: any) => x.source === 'OTA_EXPEDIA'); expect(r.follows).toBeUndefined();
    await code(call('PUT', u(w, 'commission/rates/OTA_MADE_UP'), OM(), { pct: 18, settlement: 'WE_PAY' }), 400, 'VALIDATION_FAILED');
    await ok(call('PUT', u(w, 'commissions/OTA_OTHER'), OM(), { pct: 12 }));
    const list = (await ok(call('GET', u(w, 'commissions'), OM()))).items; expect(list.find((x: any) => x.source === 'OTA_TRIP')).toMatchObject({ pct: 12, set: false, follows: 'OTA_OTHER' });
  });

  it('commission on a stay uses the followed rate', async () => {
    const h = await hotel({ rate: '10000' }); await ok(call('POST', '/v1/finance/accounts/starter', OM())); await ok(call('POST', '/v1/finance/pms/enable', OM(), { from: '2026-11-01' })); await ok(call('PUT', u(h, 'commission/rates/OTA_OTHER'), OM(), { pct: 10, settlement: 'WE_PAY' }));
    const r = await book(h, { source: 'OTA_TRIP', arrival: '2026-11-01', departure: '2026-11-02', extra: { externalRef: 'T-9' } }); await setBd(h, '2026-11-01');
    await checkIn(h, r, h.room['101']!); await adminDb.updateTable('reservation_room').set({ status: 'CHECKED_OUT', checked_out_business_date: '2026-11-02', checked_out_at: new Date() }).where('id', '=', r.lines[0].id).execute(); await setBd(h, '2026-11-03');
    await ok(call('POST', u(h, 'commission/accrue'), OM()), 201);
    const a = (await ok(call('GET', u(h, 'commission/accruals'), OM()))).items[0]; expect(a).toMatchObject({ source: 'OTA_TRIP' }); expect(Number(a.pct ?? a.ratePct ?? a.rate)).toBe(10);
  });
});

describe('oversold nights', () => {
  const D = '2026-11-05', D2 = '2026-11-07';
  /** Two Standard rooms, three bookings for them, and a deluxe and a sister branch with room. */
  async function full() {
    const w = await hotel({ rooms: 2 });
    await ok(call('PUT', u(w, `room-types/${w.rt}/overbook`), OM(), { from: '2026-11-01', to: '2026-12-30', limit: 1 }));
    const a = await book(w, { arrival: D, departure: D2 }), b = await book(w, { arrival: D, departure: D2 }), c = await book(w, { arrival: D, departure: '2026-11-06', source: 'OTA_BOOKING_COM', extra: { externalRef: `B-${w.pid.slice(0, 6)}` } });
    return { w, a, b, c };
  }
  const list = (w: W, h = O()) => ok(call('GET', u(w, 'oversold'), h)); const night = (w: W, d = D, h = O()) => ok(call('GET', u(w, `oversold/night?roomTypeId=${w.rt}&date=${d}`), h));
  const walk = (w: W, r: string, b: Record<string, unknown> = {}, h = O()) => call('POST', u(w, `reservations/${r}/walk`), h, { hotelName: 'Creek Lodge', reason: 'We had no room', ...b });

  it('a hotel with rooms for everyone has an empty list', async () => {
    const w = await hotel(); await book(w); expect(await list(w)).toMatchObject({ nights: [], waiting: 0, moved: { items: [], cost: null } });
    await code(call('POST', u(w, 'oversold/accept'), OM(), { roomTypeId: w.rt, date: D, reason: 'No reason' }), 409, 'NOT_OVERSOLD');
  });

  it('lists the night, though it was allowed, with who could move and where', async () => {
    const { w, a, c } = await full();
    const l = await list(w); expect(l.nights.map((n: any) => n.date)).toEqual([D]); expect(l.nights[0].types[0]).toMatchObject({ short: 1, rooms: 2, closed: 0, booked: 3, overbookLimit: 1, settled: false }); expect(l.waiting).toBe(1);
    const kids = await adminDb.updateTable('reservation_room').set({ children: 1 }).where('reservation_id', '=', a.id).executeTakeFirst(); expect(Number(kids.numUpdatedRows)).toBe(1);
    const n = await night(w); expect(n.night.short).toBe(1); expect(n.guests).toHaveLength(3);
    expect(n.guests[0]).toMatchObject({ reservationId: c.id, ota: true, nights: 1, keep: [], movable: true });                // the shortest stay, and nothing against it
    expect(n.guests[2]).toMatchObject({ reservationId: a.id, keep: ['CHILDREN'] });
    expect(n.branches.length).toBeGreaterThan(0); expect(n.branches.map((x: any) => x.id)).not.toContain(w.pid);
    const mine = await night(w, D, await staff(w, 'front_desk_agent')); expect(mine.branches).toEqual([]); expect(mine.branchesUnseen).toBeGreaterThan(0);          // not "no room elsewhere": this person cannot see it
    const inbox = (await ok(call('GET', u(w, 'inbox'), O()))).items.find((x: any) => x.kind === 'OVERSOLD'); expect(inbox).toMatchObject({ level: 'ACTION', count: 1, title: D });
    await setBd(w, '2026-11-04'); expect((await ok(call('GET', u(w, 'inbox'), O()))).items.find((x: any) => x.kind === 'OVERSOLD').level).toBe('BLOCKER');
  });

  it('shows closed rooms that would help, and counts them as the reason', async () => {
    const w = await hotel({ rooms: 2 }); await book(w, { arrival: D, departure: D2 }); await book(w, { arrival: D, departure: D2 });
    await ok(call('POST', u(w, 'room-blocks'), OM(), { roomId: w.room['101'], type: 'OUT_OF_ORDER', startDate: D, endDate: D2, reason: 'Leaking pipe', acknowledgeOversell: true }), 201);
    const l = await list(w); expect(l.nights.map((n: any) => n.date)).toEqual([D, '2026-11-06']); expect(l.nights[0].types[0]).toMatchObject({ short: 1, closed: 1 });
    expect((await night(w)).closedRooms).toMatchObject([{ room: '101', reason: 'Leaking pipe', from: D, to: D2 }]);
  });

  it('a manager leaves a night as it is, until it gets worse', async () => {
    const { w } = await full(); const desk = await staff(w, 'front_desk_agent');
    await code(call('POST', u(w, 'oversold/accept'), { ...desk, 'x-test-mfa': '1' }, { roomTypeId: w.rt, date: D, reason: 'One will not come' }), 403, 'PERMISSION_DENIED');
    await ok(call('POST', u(w, 'oversold/accept'), OM(), { roomTypeId: w.rt, date: D, reason: 'One will not come' }));
    const l = await list(w, desk); expect(l.waiting).toBe(0); expect(l.nights[0].types[0]).toMatchObject({ settled: true, note: { short: 1, reason: 'One will not come' } });
    expect((await ok(call('GET', u(w, 'inbox'), O()))).items.some((x: any) => x.kind === 'OVERSOLD')).toBe(false);
    await ok(call('PUT', u(w, `room-types/${w.rt}/overbook`), OM(), { from: '2026-11-01', to: '2026-12-30', limit: 2 })); await book(w, { arrival: D, departure: D2 });
    expect((await list(w)).waiting).toBeGreaterThan(0);
  });

  it('moves a guest to another hotel: the room is given back, no fee, the costs kept, and the site told first', async () => {
    const { w, c } = await full(); const desk = await staff(w, 'front_desk_agent');
    await code(walk(w, c.id, {}, desk), 422, 'TELL_OTA_FIRST');
    const r = await ok(walk(w, c.id, { otaTold: true, hotelPhone: '0300 1234567', price: '4000', transport: '800.50' }, desk), 201);
    expect(r.walk).toMatchObject({ where: 'Creek Lodge', from: D, to: '2026-11-06', comesBack: false, guestTold: 'NOT_YET', otaTold: true, cost: { amount: '4800.50' }, undone: false });
    const d = await detail(w, c.id); expect(d.lines[0].status).toBe('CANCELLED');
    expect(await adminDb.selectFrom('reservation_room').select(['cancel_code', 'cancel_initiator']).where('reservation_id', '=', c.id).executeTakeFirst()).toEqual({ cancel_code: 'OVERBOOKED', cancel_initiator: 'PROPERTY' });
    expect((await list(w)).nights).toEqual([]);
    const e = await ok(call('PATCH', u(w, `oversold/walks/${r.walk.id}`), desk, { goodwill: '500', guestTold: 'CALL', hotelReference: 'CL-77' })); expect(e).toMatchObject({ guestTold: 'CALL', hotelReference: 'CL-77', cost: { amount: '5300.50' } });
    expect((await list(w)).moved).toMatchObject({ cost: { amount: '5300.50' }, items: [{ kind: 'HOTEL', reservationId: c.id }] });
    expect((await adminDb.selectFrom('reservation_history').select('action').where('reservation_id', '=', c.id).execute()).map((x) => x.action)).toContain('WALKED');
    await code(walk(w, c.id, { otaTold: true }), 409, 'WALK_ARRIVED');
  });

  it('a guest the procedure protects is moved only when a manager agrees', async () => {
    const { w, a } = await full(); const desk = await staff(w, 'front_desk_agent'); await adminDb.updateTable('reservation_room').set({ children: 1 }).where('reservation_id', '=', a.id).execute();
    await code(walk(w, a.id, { managerAgreed: true }, desk), 403, 'WALK_NEEDS_MANAGER'); await code(walk(w, a.id), 422, 'WALK_NEEDS_AGREEMENT');
    await ok(walk(w, a.id, { managerAgreed: true }), 201);
  });

  it('a guest who comes back keeps the rest of the stay at the price agreed', async () => {
    const { w, a } = await full();
    await code(walk(w, a.id, { comesBackOn: D2 }), 422, 'COMES_BACK_OUTSIDE');
    const r = await ok(walk(w, a.id, { comesBackOn: '2026-11-06' }), 201); expect(r.walk).toMatchObject({ comesBack: true, from: D, to: '2026-11-06', undone: false });
    const d = await detail(w, a.id); expect(d.lines[0]).toMatchObject({ status: 'CONFIRMED', arrival: '2026-11-06', departure: D2 }); expect((await list(w)).nights).toEqual([]);
  });

  it('is only for a booking on an oversold night, so it never stands in for a cancellation', async () => {
    const { w } = await full(); await ok(call('PUT', u(w, `room-types/${w.rt}/overbook`), OM(), { from: '2026-11-20', to: '2026-11-22', limit: 0 })); const r = await book(w, { arrival: '2026-11-20', departure: '2026-11-21' });
    await code(walk(w, r.id), 409, 'NOT_OVERSOLD');
    const other = await hotel(); await code(call('POST', u(other, `reservations/${r.id}/walk`), O(), { hotelName: 'Creek Lodge', reason: 'We had no room' }), 404, 'NOT_FOUND');
    await code(walk(w, r.id, {}, await staff(w, 'housekeeper')), 403, 'PERMISSION_DENIED');
  });

  it('a move to a sister branch at our asking is on the same list', async () => {
    const { w, b } = await full(); const to = await hotel();
    const m = await ok(call('POST', u(w, `reservations/${b.id}/move-branch`), O(), { toPropertyId: to.pid, lines: [{ lineId: b.lines[0].id, quoteToken: await quote(to, { arrival: D, departure: D2 }) }], reason: 'We had no room', initiator: 'PROPERTY' }, key())); expect(m).toBeTruthy();
    const l = await list(w); expect(l.nights).toEqual([]); expect(l.moved.items[0]).toMatchObject({ kind: 'BRANCH', reservationId: b.id, from: D, to: D2, reason: 'We had no room' });
  });
});
