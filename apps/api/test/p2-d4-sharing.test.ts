import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D4, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): a second guest sharing a room on a bill of their own (04.07), and
// day-use bookings priced for their hours (04.08).
const K = p1Kit('dsh3');
const { call, ok, code, key, at, hotel, u, setBd: setBdOnly, staff, guest, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const setBd = async (w: W, d: string, time = '10:00') => { await setBdOnly(w, d); at(d, time); };
const book = async (w: W, arrival: string, departure: string, o: { adults?: number; guestId?: string } = {}) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: o.adults ?? 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: o.guestId ?? await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201) as Promise<{ id: string; guestId: string; lines: Array<{ id: string }> }>;
};
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const windows = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}/windows`), O()));
const roomCharges = (win: any) => win.charges.filter((c: any) => !c.reversed && ['ROOM', 'ROOM_DISCOUNT'].includes(c.txnCode)).map((c: any) => [c.businessDate, c.txnCode, c.amount.amount]);
const audits = async (action: string, id: string) => (await adminDb.selectFrom('audit_log').select(['action', 'after']).where('action', '=', action).where('resource_id', '=', id).execute());
const setRule = async (w: W, r: unknown) => { const v = (await call('GET', `/v1/properties/${w.pid}`, O())).json().version; return ok(call('PATCH', `/v1/properties/${w.pid}`, O(), { shortStayRule: r, version: v })); };

describe('shared rooms', () => {
  it('puts a share of each night on the sharer\'s own bill until the share ends, and the stay leaves once that bill is paid', async () => {
    const w = await hotel({ rooms: 3 });
    await setBd(w, '2026-11-05');
    const booker = await guest({ fullName: 'Kamran Booker' }), sharer = await guest({ fullName: 'Sadia Sharer' }), third = await guest();
    const r = await book(w, '2026-11-05', '2026-11-08', { guestId: booker });
    const line = r.lines[0]!.id;
    await checkIn(w, r, w.room['101']!);
    const desk = await staff(w, 'front_desk_agent'), maid = await staff(w, 'housekeeper');
    const add = (body: unknown, h = O()) => call('POST', u(w, `reservations/${r.id}/rooms/${line}/shares`), h, body);

    // who can be added, and how much they can pay
    await code(add({ guestId: sharer, percent: 50 }, maid), 403, 'PERMISSION_DENIED');
    await code(add({ guestId: sharer, percent: 101 }), 400, 'VALIDATION_FAILED');
    await code(add({ guestId: sharer, percent: 33.333 }), 400, 'VALIDATION_FAILED');
    await code(add({ guestId: booker, percent: 50 }), 422, 'SHARER_IS_BOOKER');
    await code(add({ guestId: '00000000-0000-4000-8000-000000000000', percent: 50 }), 422, 'GUEST_UNKNOWN');
    const s = await ok(add({ guestId: sharer, percent: 50, note: 'Colleague, pays half' }, desk), 201);
    expect(s).toMatchObject({ lineId: line, guest: { id: sharer, name: 'Sadia Sharer' }, percent: 50, note: 'Colleague, pays half', bill: { window: 2, balance: { amount: '0.00' }, status: 'OPEN' }, ended: null });
    await code(add({ guestId: sharer, percent: 10 }), 409, 'ALREADY_SHARING');
    await code(add({ guestId: third, percent: 10 }), 422, 'ROOM_FULL');                      // two adults booked: the booker and one sharer
    let v = await windows(w, r.id);
    expect(v.windows[1]).toMatchObject({ no: 2, label: 'Shares room (line 1)', payer: { kind: 'GUEST', name: 'Sadia Sharer', guestId: sharer } });
    expect((await ok(call('GET', u(w, `reservations/${r.id}/shares`), desk))).items.map((x: any) => [x.guest.name, x.percent])).toEqual([['Sadia Sharer', 50]]);

    // the first night: half the room on each bill
    at('2026-11-06', '01:00'); await audit(w);
    v = await windows(w, r.id);
    expect(roomCharges(v.windows[0])).toEqual([['2026-11-05', 'ROOM', '6000.00']]);
    expect(roomCharges(v.windows[1])).toEqual([['2026-11-05', 'ROOM', '6000.00']]);
    expect(v.windows[1].charges[0].description).toBe('Room 2026-11-05 (shared room, 50%)');

    // a quarter from the second night; what was charged stays where it is
    await code(call('PATCH', u(w, `reservations/${r.id}/shares/${s.id}`), O(), {}), 400, 'VALIDATION_FAILED');
    expect(await ok(call('PATCH', u(w, `reservations/${r.id}/shares/${s.id}`), desk, { percent: 25 }))).toMatchObject({ percent: 25 });
    at('2026-11-06', '10:00');
    at('2026-11-07', '01:00'); await audit(w);
    v = await windows(w, r.id);
    expect(roomCharges(v.windows[0])).toEqual([['2026-11-05', 'ROOM', '6000.00'], ['2026-11-06', 'ROOM', '9000.00']]);
    expect(roomCharges(v.windows[1])).toEqual([['2026-11-05', 'ROOM', '6000.00'], ['2026-11-06', 'ROOM', '3000.00']]);

    // the sharer leaves: the last night is the booker's alone
    const ended = await ok(call('POST', u(w, `reservations/${r.id}/shares/${s.id}/end`), desk, { reason: 'Left a day early' }));
    expect(ended.ended).not.toBeNull();
    await code(call('POST', u(w, `reservations/${r.id}/shares/${s.id}/end`), O(), {}), 409, 'SHARE_ENDED');
    await code(call('PATCH', u(w, `reservations/${r.id}/shares/${s.id}`), O(), { percent: 10 }), 409, 'SHARE_ENDED');
    at('2026-11-07', '10:00');
    at('2026-11-08', '01:00'); await audit(w);
    v = await windows(w, r.id);
    expect(roomCharges(v.windows[0]).at(-1)).toEqual(['2026-11-07', 'ROOM', '12000.00']);
    expect(roomCharges(v.windows[1])).toHaveLength(2);

    // check-out waits for the sharer's bill, like any window
    at('2026-11-08', '10:00');
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    const main = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.balance.amount;
    if (Number(main) > 0) await ok(call('POST', u(w, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: main }, key()), 201);
    const blocked = await call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), O(), {});
    expect(blocked.statusCode, blocked.body).toBe(409); expect(blocked.json()).toMatchObject({ code: 'WINDOW_BALANCE_DUE', window: 2 });
    const owed = (await windows(w, r.id)).windows[1].balance.amount;
    await ok(call('POST', u(w, `folios/${s.bill.folioId}/payments`), O(), { method: 'CASH', amount: owed }, key()), 201);
    expect((await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), O(), {}))).lines[0].status).toBe('CHECKED_OUT');
    await code(add({ guestId: third, percent: 10 }), 409, 'NOT_LIVE');
    // the stay and the sharer's own bill count for the sharer; the booker keeps what was on theirs
    const prof = async (g: string) => (await ok(call('GET', `/v1/guests/${g}/profile`, O()))).summary;
    const [ps, pb] = [await prof(sharer), await prof(booker)];
    expect(ps).toMatchObject({ stays: 1, nights: 3 });
    expect(Number(ps.spend.total.amount)).toBe(9000);
    expect(Number(pb.spend.total.amount)).toBe(27000);

    const hist = (await ok(call('GET', u(w, `reservations/${r.id}`), O()))).history.map((h: any) => h.action);
    expect(hist).toEqual(expect.arrayContaining(['SHARE_ADDED', 'SHARE_CHANGED', 'SHARE_ENDED']));
    expect((await audits('reservation.share_added', r.id))[0]!.after).toMatchObject({ guest: 'Sadia Sharer', percent: 50, window: 2 });
    expect(await audits('reservation.share_ended', r.id)).toHaveLength(1);
  });

  it('keeps the sharers together under the whole room, and splits the discount too', async () => {
    const w = await hotel({ rooms: 2 });
    await setBd(w, '2026-11-05');
    const r = await book(w, '2026-11-05', '2026-11-06', { adults: 3 });
    const line = r.lines[0]!.id;
    const a = await guest(), b = await guest();
    const add = (g: string, percent: number) => call('POST', u(w, `reservations/${r.id}/rooms/${line}/shares`), O(), { guestId: g, percent });
    const sa = await ok(add(a, 60), 201);
    await code(add(b, 50), 422, 'SHARE_OVER_100');
    const sb = await ok(add(b, 40), 201);
    await code(call('PATCH', u(w, `reservations/${r.id}/shares/${sb.id}`), O(), { percent: 41 }), 422, 'SHARE_OVER_100');
    // a booking discount of 10%: each bill carries its part of the room and of the discount
    await adminDb.updateTable('stay_night').set({ discount_minor: '150000', total_minor: '1350000' }).where('reservation_room_id', '=', line).execute();
    await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w);
    const v = await windows(w, r.id);
    const nights = (await adminDb.selectFrom('stay_night').select(['room_minor', 'extras_minor']).where('reservation_room_id', '=', line).executeTakeFirstOrThrow());
    const gross = (BigInt(nights.room_minor) + BigInt(nights.extras_minor)) / 100n;
    const sum = (win: any) => win.charges.filter((c: any) => c.txnCode.startsWith('ROOM')).reduce((x: number, c: any) => x + Number(c.amount.amount), 0);
    expect(sum(v.windows[1])).toBeCloseTo(Number(gross) * 0.6, 2);
    expect(sum(v.windows[2])).toBeCloseTo(Number(gross) * 0.4, 2);
    expect(sum(v.windows[0])).toBeCloseTo(0, 2);                                                  // the sharers pay the whole room between them
    expect([sa.bill.window, sb.bill.window]).toEqual([2, 3]);
    // the first sharer carries the night's own reference (nothing is left on the booking's bill), the second a share of it
    const postings = await adminDb.selectFrom('folio_posting').select(['folio_id', 'source_type', 'amount_minor']).where('reservation_room_id', '=', line).where('txn_code', '=', 'ROOM_DISCOUNT').orderBy('seq').execute();
    expect(postings.map((x) => [x.folio_id, x.source_type, x.amount_minor])).toEqual([[sa.bill.folioId, 'ROOM_NIGHT', '-90000'], [sb.bill.folioId, 'ROOM_SHARE', '-60000']]);
  });
  it('takes a night the guest did not stay off both bills', async () => {
    const w = await hotel({ rooms: 2 });
    await setBd(w, '2026-11-05');
    const r = await book(w, '2026-11-05', '2026-11-08');
    const line = r.lines[0]!.id;
    await checkIn(w, r, w.room['101']!);
    const s = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/shares`), O(), { guestId: await guest(), percent: 50 }), 201);
    at('2026-11-06', '01:00'); await audit(w);
    at('2026-11-06', '23:30'); await audit(w);
    // both had left on the evening of the 6th, before the audit charged that night: the day is reopened and the night comes off both bills
    at('2026-11-07', '08:00');
    const runId = (await adminDb.selectFrom('night_audit_run').select('id').where('property_id', '=', w.pid).where('status', '=', 'COMPLETED').orderBy('business_date', 'desc').executeTakeFirstOrThrow()).id;
    await ok(call('POST', u(w, 'night-audit/reopen'), K.k.OM, { runId, reason: 'Both guests had left at 9 pm' }));
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: '6000' }, key()), 201);
    await ok(call('POST', u(w, `folios/${s.bill.folioId}/payments`), O(), { method: 'CASH', amount: '6000' }, key()), 201);
    const out = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), K.k.OM, { leftOn: '2026-11-06', reason: 'Left early, both of them' }));   // nights off the bill: a fresh second factor (D-24)
    expect(out.lines[0].status).toBe('CHECKED_OUT');
    const v = await windows(w, r.id);
    expect(roomCharges(v.windows[0])).toEqual([['2026-11-05', 'ROOM', '6000.00']]);
    expect(roomCharges(v.windows[1])).toEqual([['2026-11-05', 'ROOM', '6000.00']]);
    expect(v.windows.map((x: any) => [x.balance.amount, x.status])).toEqual([['0.00', 'CLOSED'], ['0.00', 'CLOSED']]);
  });
});

describe('day use', () => {
  it('prices a one-night booking for its hours, lets the guest leave the same day without a reason, and frees the night', async () => {
    const w = await hotel({ rooms: 1 });
    await setBd(w, '2026-11-05', '08:00');
    const r = await book(w, '2026-11-05', '2026-11-06');
    const line = r.lines[0]!.id;
    const desk = await staff(w, 'front_desk_agent');
    const put = (body: unknown, h = O(), id = r.id, l = line) => call('PUT', u(w, `reservations/${id}/rooms/${l}/day-use`), h, body);

    await code(put({ from: '10:00', to: '14:00' }), 422, 'DAY_USE_NO_RULE');
    await setRule(w, { tiers: [{ upToHours: 4, percent: 40 }, { upToHours: 8, percent: 60 }] });
    await code(put({ from: '14:00', to: '10:00' }), 400, 'VALIDATION_FAILED');
    await code(put({ from: '10:00', to: '10:30' }), 400, 'VALIDATION_FAILED');
    await code(put({ from: '9:00', to: '12:00' }), 400, 'VALIDATION_FAILED');
    await code(put({ from: '08:00', to: '20:00' }), 422, 'DAY_USE_FULL_NIGHT');
    await code(put({ from: '10:00', to: '14:00', amount: '5000' }, desk), 403, 'PERMISSION_DENIED');
    await code(put({ from: '10:00', to: '14:00', amount: '13000' }), 422, 'VALIDATION_FAILED');
    expect(await ok(put({ off: true }, desk))).toMatchObject({ dayUse: null, total: { amount: '12000.00' } });

    // four hours: the branch's first step, 40% of the night
    expect(await ok(put({ from: '10:00', to: '14:00' }, desk))).toMatchObject({ dayUse: { from: '10:00', to: '14:00', percent: 40, price: { amount: '4800.00' } }, total: { amount: '4800.00' } });
    let d = await ok(call('GET', u(w, `reservations/${r.id}`), O()));
    expect(d.lines[0]).toMatchObject({ dayUse: { from: '10:00', to: '14:00' }, total: { amount: '4800.00' } });
    // changed to six hours: priced again from the full night, not from the day price
    expect(await ok(put({ from: '10:00', to: '16:00' }, desk))).toMatchObject({ dayUse: { percent: 60, price: { amount: '7200.00' } } });
    expect(await ok(put({ from: '10:00', to: '14:00', amount: '5000' }))).toMatchObject({ dayUse: { percent: null, price: { amount: '5000.00' } }, total: { amount: '5000.00' } });
    expect(await ok(put({ from: '10:00', to: '14:00' }))).toMatchObject({ total: { amount: '4800.00' } });
    // the dates and price wait until day use is off
    await code(call('PATCH', u(w, `reservations/${r.id}/rooms/${line}`), O(), { departure: '2026-11-07', version: d.lines[0].version, reason: 'Guest asked to stay' }), 409, 'DAY_USE_SET');

    // a booking of two nights is not a day use
    const two = await book(w, '2026-11-07', '2026-11-09');
    await code(put({ from: '10:00', to: '14:00' }, O(), two.id, two.lines[0]!.id), 422, 'DAY_USE_ONE_NIGHT');

    // the room is held for the date until the guest leaves
    const full = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }));
    expect(full.options.filter((x: any) => x.roomType.code === 'STD' && x.available)).toHaveLength(0);
    at('2026-11-05', '10:05');
    await checkIn(w, r, w.room['101']!);
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${line}/extend`), O(), { departure: '2026-11-07' }), 409, 'DAY_USE_SET');
    at('2026-11-05', '14:00');
    expect(await ok(call('GET', u(w, `reservations/${r.id}/rooms/${line}/check-out-preview`), O()))).toMatchObject({ eligible: false, dayUse: { from: '10:00', to: '14:00' } });
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), O(), { shortStay: { mode: 'RULE' } }), 422, 'SHORT_STAY_NOT_ELIGIBLE');
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: '4800' }, key()), 201);
    const out = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), O(), {}));      // no reason asked for leaving the day the guest came
    expect(out.lines[0].status).toBe('CHECKED_OUT');
    const f = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    const lines = f.postings.filter((x: any) => ['ROOM', 'ROOM_DISCOUNT'].includes(x.txnCode)).map((x: any) => [x.txnCode, x.amount.amount, x.description]);
    expect(lines).toEqual([['ROOM', '12000.00', 'Room 2026-11-05'], ['ROOM_DISCOUNT', '-7200.00', 'Day use: part of the night 2026-11-05']]);
    // and the night can be sold again
    const again = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }));
    expect(again.options.filter((x: any) => x.roomType.code === 'STD' && x.available).length).toBeGreaterThan(0);
    await code(put({ off: true }), 409, 'DAY_USE_TOO_LATE');
    expect(await audits('reservation.day_use', r.id)).toHaveLength(4);          // taking off a day use that was never set changes nothing
  });

  it('lists a day-use guest still in the room at the night audit; taking day use off charges the full night', async () => {
    const w = await hotel({ rooms: 2 });
    await setBd(w, '2026-11-05', '09:00');
    await setRule(w, { tiers: [{ upToHours: 6, percent: 50 }] });
    const g = await guest({ fullName: 'Nadia Dayuse' });
    const r = await book(w, '2026-11-05', '2026-11-06', { guestId: g });
    const line = r.lines[0]!.id;
    await ok(call('PUT', u(w, `reservations/${r.id}/rooms/${line}/day-use`), O(), { from: '11:00', to: '17:00' }));
    await checkIn(w, r, w.room['102']!);
    at('2026-11-05', '23:30');
    const st = await ok(call('GET', u(w, 'night-audit/status'), O()));
    expect(st.exceptions.find((e: any) => e.kind === 'DAY_USE_IN_HOUSE')).toMatchObject({ severity: 'WARNING', count: 1, items: [{ guest: 'Nadia Dayuse', room: '102', until: '17:00' }] });
    // the guest stays the night: day use comes off while the night is not on the bill yet
    expect(await ok(call('PUT', u(w, `reservations/${r.id}/rooms/${line}/day-use`), O(), { off: true }))).toMatchObject({ dayUse: null, total: { amount: '12000.00' } });
    expect((await ok(call('GET', u(w, 'night-audit/status'), O()))).exceptions.map((e: any) => e.kind)).not.toContain('DAY_USE_IN_HOUSE');
    at('2026-11-06', '01:00'); await audit(w);
    const f = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    expect(f.postings.filter((x: any) => x.txnCode.startsWith('ROOM')).map((x: any) => [x.txnCode, x.amount.amount])).toEqual([['ROOM', '12000.00']]);
    await code(call('PUT', u(w, `reservations/${r.id}/rooms/${line}/day-use`), O(), { from: '11:00', to: '17:00' }), 409, 'DAY_USE_TOO_LATE');
  });
});
