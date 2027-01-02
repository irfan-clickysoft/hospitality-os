import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AutoCheckOutScheduler } from '../src/front-desk/auto-check-out.js';
import { adminDb, as, provision, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 3, track J (docs/opera-gap-analysis/04-phase-3-plan.md): calls on a booking (04.31), repeat bookings (04.09), check-out by itself (06.27).
const K = p1Kit('hde');
const { call, ok, code, key, hotel, u, setBd, book, detail, staff, checkIn, guest, at } = K;
type W = Awaited<ReturnType<typeof hotel>>;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const count = async (w: W) => Number((await adminDb.selectFrom('reservation').select((e) => e.fn.countAll().as('n')).where('property_id', '=', w.pid).executeTakeFirstOrThrow()).n);

describe('calls on a booking', () => {
  it('are written down with who, when and what was agreed, and one put down by mistake comes off the list', async () => {
    const w = await hotel(); const b = await book(w); at('2026-11-02', '12:00');
    let l = await ok(call('POST', u(w, `reservations/${b.id}/calls`), O(), { direction: 'IN', withName: 'Ali', phone: '0300 1234567', at: '2026-11-02T10:00:00+05:00', note: 'Arrives at 10 pm, wants a quiet room' }), 201);
    expect(l.items).toMatchObject([{ direction: 'IN', withName: 'Ali', phone: '0300 1234567', answered: true, note: 'Arrives at 10 pm, wants a quiet room', fromCallback: false, by: expect.any(String), at: '2026-11-02T05:00:00.000Z' }]);
    l = await ok(call('POST', u(w, `reservations/${b.id}/calls`), O(), { direction: 'OUT', withName: 'Ali', answered: false, note: 'No answer, try tomorrow' }), 201);
    expect(l.items.map((x: any) => x.direction)).toEqual(['OUT', 'IN']);                       // the latest first
    await code(call('POST', u(w, `reservations/${b.id}/calls`), O(), { direction: 'IN', withName: 'Ali', at: '2026-11-03T10:00:00+05:00', note: 'Later' }), 422, 'CALL_IN_FUTURE');
    await code(call('POST', u(w, `reservations/${b.id}/calls`), O(), { direction: 'IN', withName: 'Ali', note: '' }), 400, 'VALIDATION_FAILED');
    l = await ok(call('POST', u(w, `reservations/${b.id}/calls/${l.items[0].id}/remove`), O()));
    expect(l.items).toHaveLength(1);
    expect(await adminDb.selectFrom('booking_call').select('removed_at').where('reservation_id', '=', b.id).where('removed_at', 'is not', null).execute()).toHaveLength(1);   // kept in the record
  });

  it('a housekeeper cannot write one, and another business or branch sees none', async () => {
    const w = await hotel(), x = await hotel(); const b = await book(w); const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `reservations/${b.id}/calls`), hk, { direction: 'IN', withName: 'Ali', note: 'Hello' }), 403, 'PERMISSION_DENIED');
    await code(call('GET', u(x, `reservations/${b.id}/calls`), O()), 404, 'NOT_FOUND');
    const T2 = await provision(K.k.app, 'hdeother');
    expect((await call('GET', u(w, `reservations/${b.id}/calls`), as(T2.tenantId, T2.ownerUserId))).statusCode).toBeGreaterThanOrEqual(403);
  });

  it('a call back asked of the voice agent goes on the booking it was about, when it is closed or later', async () => {
    const w = await hotel(); const gid = await guest({ fullName: 'Sara Khan', phone: '03217654321' }); const b = await book(w, { guestId: gid }), other = await book(w);
    const ask = async (phone: string) => (await adminDb.insertInto('callback_request').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, name: 'Sara', phone, topic: 'Airport pick-up' } as never).returning('id').executeTakeFirstOrThrow()).id;
    const a = await ask('+923217654321'), c = await ask('+923217654321'), stranger = await ask('+923990000001');
    let list = (await ok(call('GET', u(w, 'callbacks'), O()))).items;
    expect(list.find((x: any) => x.id === a)).toMatchObject({ booking: null, maybe: [{ confirmationNo: b.confirmationNo, guest: 'Sara Khan' }] });
    expect(list.find((x: any) => x.id === stranger).maybe).toEqual([]);
    await code(call('POST', u(w, `callbacks/${a}/done`), O(), { outcome: 'Agreed', confirmationNo: 'NO-SUCH' }), 404, 'BOOKING_NOT_FOUND');
    expect((await ok(call('GET', u(w, 'callbacks'), O()))).items.find((x: any) => x.id === a).status).toBe('NEW');      // nothing half done
    expect(await ok(call('POST', u(w, `callbacks/${a}/done`), O(), { outcome: 'Car at 9 pm', confirmationNo: b.confirmationNo.toLowerCase() }))).toEqual({ status: 'DONE', booking: { reservationId: b.id, confirmationNo: b.confirmationNo } });
    const calls = (await ok(call('GET', u(w, `reservations/${b.id}/calls`), O()))).items;
    expect(calls).toMatchObject([{ direction: 'OUT', withName: 'Sara', note: 'Airport pick-up\nCar at 9 pm', fromCallback: true }]);
    await code(call('POST', u(w, `callbacks/${c}/booking`), O(), { confirmationNo: b.confirmationNo }), 409, 'CALLBACK_NOT_DONE');
    await ok(call('POST', u(w, `callbacks/${c}/done`), O(), {}));
    await ok(call('POST', u(w, `callbacks/${c}/booking`), O(), { confirmationNo: other.confirmationNo }));
    await code(call('POST', u(w, `callbacks/${c}/booking`), O(), { confirmationNo: b.confirmationNo }), 409, 'CALLBACK_LINKED');
    // put on the wrong booking: taken off there, it can go on the right one
    const wrong = (await ok(call('GET', u(w, `reservations/${other.id}/calls`), O()))).items[0];
    await ok(call('POST', u(w, `reservations/${other.id}/calls/${wrong.id}/remove`), O()));
    await ok(call('POST', u(w, `callbacks/${c}/booking`), O(), { confirmationNo: b.confirmationNo }));
    list = (await ok(call('GET', u(w, 'callbacks'), O()))).items;
    expect(list.find((x: any) => x.id === c).booking.confirmationNo).toBe(b.confirmationNo);
  });
});

describe('repeat bookings', () => {
  const preview = (w: W, id: string, everyWeeks = 1, times = 3) => ok(call('POST', u(w, `reservations/${id}/repeat/preview`), O(), { everyWeeks, times }));
  const repeat = (w: W, id: string, stays: unknown[]) => ok(call('POST', u(w, `reservations/${id}/repeat`), O(), { stays }));
  const pick = (p: any) => p.items.filter((x: any) => x.total).map((x: any) => ({ arrival: x.arrival, total: x.total.amount }));

  it('shows each date with its price first, then books the ones picked, each a booking of its own in one series', async () => {
    const w = await hotel(); await setBd(w, '2026-11-01');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07', rooms: 2, source: 'WALK_IN', extra: { notesInternal: 'Crew of two' } }); const n = await count(w);
    const p = await preview(w, b.id);
    expect(p.from).toMatchObject({ arrival: '2026-11-05', departure: '2026-11-07', rooms: 2, total: { amount: '48000.00' } });
    expect(p.items.map((x: any) => [x.arrival, x.departure, x.total.amount, x.problem])).toEqual([['2026-11-12', '2026-11-14', '48000.00', null], ['2026-11-19', '2026-11-21', '48000.00', null], ['2026-11-26', '2026-11-28', '48000.00', null]]);
    expect(await count(w)).toBe(n);                                                            // nothing is booked by looking
    const r = await repeat(w, b.id, pick(p).slice(0, 2));
    expect(r).toMatchObject({ done: 2, failed: 0 }); expect(await count(w)).toBe(n + 2);
    expect(r.series.map((x: any) => [x.arrival, x.status, x.current])).toEqual([['2026-11-05', 'CONFIRMED', true], ['2026-11-12', 'CONFIRMED', false], ['2026-11-19', 'CONFIRMED', false]]);
    const d = await detail(w, r.results[0].reservationId);
    expect(d).toMatchObject({ source: 'PHONE', guest: { id: b.guest.id }, notes: { internal: 'Crew of two' }, guarantee: { depositPaid: { amount: '0.00' } } });      // the next stays do not walk in
    expect(d.lines).toHaveLength(2); expect(d.seriesId).toBe((await detail(w, b.id)).seriesId);
    expect(d.history.find((h: any) => h.action === 'REPEATED_FROM').details.confirmationNo).toBe(b.confirmationNo);

    // sent again, or repeated from one of the others: a date the series has is not booked twice
    const again = await repeat(w, b.id, pick(p).slice(0, 2));
    expect(again).toMatchObject({ done: 0, failed: 0 }); expect(again.results.every((x: any) => x.already)).toBe(true); expect(await count(w)).toBe(n + 2);
    const q = await preview(w, d.id, 1, 2);
    expect(q.items.map((x: any) => [x.arrival, x.booked?.confirmationNo ?? null])).toEqual([['2026-11-19', r.results[1].confirmationNo], ['2026-11-26', null]]);
    // two people pressing at once
    const both = await Promise.all([repeat(w, b.id, pick(p).slice(2)), repeat(w, d.id, pick(p).slice(2))]);
    expect(both.map((x) => x.done).sort()).toEqual([0, 1]); expect(await count(w)).toBe(n + 3);
  });

  it('says which dates are full or have a new price, and books the others', async () => {
    const w = await hotel({ rooms: 2 }); await setBd(w, '2026-11-01');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06', rooms: 2 });
    await book(w, { arrival: '2026-11-12', departure: '2026-11-13' });                          // one of the two rooms is gone on the 12th
    const p = await preview(w, b.id);
    expect(p.items[0]).toMatchObject({ arrival: '2026-11-12', total: null, problem: { code: 'SOLD_OUT' } });
    const r = await repeat(w, b.id, [{ arrival: '2026-11-12', total: '24000.00' }, { arrival: '2026-11-19', total: '20000.00' }, { arrival: '2026-11-26', total: '24000.00' }]);
    expect(r.results.map((x: any) => x.code ?? 'OK')).toEqual(['SOLD_OUT', 'PRICE_CHANGED', 'OK']);
    expect(r).toMatchObject({ done: 1, failed: 2 });
  });

  it('goes on from today for an old booking, and refuses what cannot be repeated', async () => {
    const w = await hotel(); await setBd(w, '2026-11-01');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }), long = await book(w, { arrival: '2026-11-05', departure: '2026-11-15' });
    await setBd(w, '2026-11-20');
    expect((await preview(w, b.id, 1, 1)).items[0].arrival).toBe('2026-11-26');
    await code(call('POST', u(w, `reservations/${long.id}/repeat/preview`), O(), { everyWeeks: 1, times: 2 }), 422, 'REPEAT_OVERLAPS');
    expect((await preview(w, long.id, 2, 1)).items[0].arrival).toBe('2026-12-03');
    await code(call('POST', u(w, `reservations/${b.id}/repeat`), O(), { stays: [{ arrival: '2026-11-12', total: '24000.00' }] }), 422, 'DATE_IN_PAST');
    await code(call('POST', u(w, `reservations/${b.id}/repeat`), O(), { stays: [{ arrival: '2026-11-27', total: '24000.00' }] }), 422, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `reservations/${long.id}/cancel`), K.k.OM, { reason: 'Plans changed', waiveFee: true }));
    await code(call('POST', u(w, `reservations/${long.id}/repeat/preview`), O(), { everyWeeks: 2, times: 1 }), 409, 'NOTHING_TO_REPEAT');
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `reservations/${b.id}/repeat/preview`), hk, { everyWeeks: 1, times: 1 }), 403, 'PERMISSION_DENIED');
  });

  it('the stays still to come are cancelled together, and a cancelled date can be booked again', async () => {
    const w = await hotel(); await setBd(w, '2026-11-01'); const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const r = await repeat(w, b.id, pick(await preview(w, b.id))); const ids = r.results.map((x: any) => x.reservationId); const stranger = await book(w);
    const c = await ok(call('POST', u(w, `reservations/${b.id}/series/cancel`), O(), { reservationIds: [ids[1], ids[2], stranger.id], code: 'PLANS_CHANGED', reason: 'The crew goes elsewhere' }));
    expect(c.results.map((x: any) => x.code ?? 'OK')).toEqual(['OK', 'OK', 'NOT_IN_SERIES']);
    expect(c.series.map((x: any) => x.status)).toEqual(['CONFIRMED', 'CONFIRMED', 'CANCELLED', 'CANCELLED']);
    expect((await detail(w, stranger.id)).status).toBe('CONFIRMED');
    expect((await ok(call('POST', u(w, `reservations/${b.id}/series/cancel`), O(), { reservationIds: [ids[1]], code: 'PLANS_CHANGED', reason: 'Once more' }))).results[0].code).toBe('NOT_COMING');
    expect((await preview(w, b.id)).items.map((x: any) => !!x.booked)).toEqual([true, false, false]);
    const fd = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `reservations/${b.id}/series/cancel`), fd, { reservationIds: [ids[0]], code: 'PLANS_CHANGED', reason: 'No right' }), 403, 'PERMISSION_DENIED');
  });
});

describe('check-out by itself', () => {
  const round = () => K.k.app.get(AutoCheckOutScheduler).round();
  const view = (w: W) => ok(call('GET', u(w, 'auto-check-out'), O()));
  const status = async (b: any) => (await adminDb.selectFrom('reservation_room').select('status').where('reservation_id', '=', b.id).orderBy('line_no').execute()).map((x) => x.status);
  const pay = async (w: W, id: string) => {
    if (!(await ok(call('GET', u(w, 'cashier/sessions/current'), O()))).session) await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    const f = await ok(call('GET', u(w, `reservations/${id}/folio`), O()));
    await ok(call('POST', u(w, `reservations/${id}/payments`), O(), { method: 'CASH', amount: f.projection.balanceAtEndOfStay.amount }, key()), 201);
  };
  /** In the house since the 5th, leaving on the 6th; paid unless told otherwise. */
  const inHouse = async (w: W, room: string, o: { paid?: boolean; departure?: string } = {}) => {
    const b = await book(w, { arrival: '2026-11-05', departure: o.departure ?? '2026-11-06' }); await checkIn(w, b, w.room[room]!); if (o.paid !== false) await pay(w, b.id); return b;
  };
  const start = async (on = true) => { const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00'); if (on) await ok(call('PUT', u(w, 'auto-check-out'), O(), { active: true, time: '12:00' })); return w; };
  beforeEach(async () => { await adminDb.updateTable('auto_checkout_setting').set({ active: false }).where('tenant_id', '=', K.k.T.tenantId).execute(); });

  it('does nothing until it is switched on, by someone who may, and never before the check-out time', async () => {
    const w = await start(false); const b = await inHouse(w, '101'); const fd = await staff(w, 'front_desk_agent');
    expect(await view(w)).toMatchObject({ active: false, time: '12:00', today: null });
    at('2026-11-06', '12:05'); await round(); expect(await status(b)).toEqual(['CHECKED_IN']);
    await code(call('PUT', u(w, 'auto-check-out'), O(), { active: true, time: '11:00' }), 422, 'AUTO_OUT_TOO_EARLY');
    await code(call('PUT', u(w, 'auto-check-out'), await staff(w, 'housekeeper'), { active: true, time: '12:00' }), 403, 'PERMISSION_DENIED');
    void fd;
    // switched on after today's time: it begins tomorrow
    expect((await ok(call('PUT', u(w, 'auto-check-out'), O(), { active: true, time: '12:00' }))).today.phase).toBe('TOMORROW');
    await round(); expect(await status(b)).toEqual(['CHECKED_IN']);
  });

  it('checks out whoever leaves today with a settled bill, and leaves the others to the desk with the reason', async () => {
    const w = await start(); const paid = await inHouse(w, '101'), owes = await inHouse(w, '102', { paid: false }), stays = await inHouse(w, '103', { departure: '2026-11-08' }), kept = await inHouse(w, '104');
    await ok(call('PUT', u(w, `reservations/${kept.id}/auto-check-out`), O(), { keep: true }));
    expect((await detail(w, kept.id)).noAutoCheckOut).toBe(true);
    at('2026-11-06', '11:55'); await round(); expect(await status(paid)).toEqual(['CHECKED_IN']);      // not before the time
    expect((await view(w)).today).toMatchObject({ phase: 'BEFORE', out: [], toDesk: [], waiting: [{ rooms: '101', kept: false }, { rooms: '102' }, { rooms: '104', kept: true }] });
    at('2026-11-06', '12:03'); expect(await round()).toEqual({ out: 1, toDesk: 1 });
    expect(await status(paid)).toEqual(['CHECKED_OUT']); expect(await status(owes)).toEqual(['CHECKED_IN']); expect(await status(stays)).toEqual(['CHECKED_IN']); expect(await status(kept)).toEqual(['CHECKED_IN']);
    expect((await view(w)).today).toMatchObject({ phase: 'AFTER', out: [{ reservationId: paid.id, rooms: '101' }], toDesk: [{ reservationId: owes.id, rooms: '102', reason: 'BALANCE_DUE' }], waiting: [{ reservationId: kept.id, kept: true }] });
    expect((await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['101']!).executeTakeFirstOrThrow()).hk_status).toBe('DIRTY');
    expect((await adminDb.selectFrom('folio').select('status').where('reservation_id', '=', paid.id).where('folio_type', '=', 'GUEST').executeTakeFirstOrThrow()).status).toBe('CLOSED');
    expect(await adminDb.selectFrom('trace').select(['message', 'created_by']).where('reservation_id', '=', paid.id).execute()).toEqual([{ message: 'Checked out by itself: see that the room 101 is empty and collect the key', created_by: null }]);
    // each booking is tried once: paying afterwards does not check the guest out behind the desk's back
    await pay(w, owes.id); at('2026-11-06', '12:08'); expect(await round()).toEqual({ out: 0, toDesk: 0 }); expect(await status(owes)).toEqual(['CHECKED_IN']);
    // a refused one leaves no half of a check-out behind
    expect(await adminDb.selectFrom('trace').select('id').where('reservation_id', '=', owes.id).execute()).toEqual([]);
  });

  it('a booking of two rooms goes as a whole or not at all, and one put back in its room stays', async () => {
    const w = await start(); const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06', rooms: 2 }); await checkIn(w, b, w.room['101']!, 0); await checkIn(w, b, w.room['102']!, 1); await pay(w, b.id);
    const part = await book(w, { arrival: '2026-11-05', departure: '2026-11-06', rooms: 2 }); await checkIn(w, part, w.room['103']!, 0); await pay(w, part.id);      // the second room never came
    at('2026-11-06', '12:03'); expect(await round()).toEqual({ out: 1, toDesk: 1 });
    expect(await status(b)).toEqual(['CHECKED_OUT', 'CHECKED_OUT']); expect(await status(part)).toEqual(['CHECKED_IN', 'CONFIRMED']);
    expect((await view(w)).today.toDesk[0].reason).toBe('OTHER_ROOMS');
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/undo-check-out`), K.k.OM, { reason: 'Still here' }));
    at('2026-11-06', '12:08'); expect(await round()).toEqual({ out: 0, toDesk: 0 }); expect(await status(b)).toEqual(['CHECKED_IN', 'CHECKED_OUT']);
    expect((await view(w)).today).toMatchObject({ out: [], waiting: [{ reservationId: b.id, kept: true }] });
  });

  it('a server that was down at the time does it a little later, but not in the evening', async () => {
    const w = await start(); const b = await inHouse(w, '101');
    at('2026-11-06', '18:00'); expect(await round()).toEqual({ out: 0, toDesk: 0 }); expect(await status(b)).toEqual(['CHECKED_IN']);
    at('2026-11-06', '13:30'); expect(await round()).toEqual({ out: 1, toDesk: 0 }); expect(await status(b)).toEqual(['CHECKED_OUT']);
  });
});
