import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D3, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): offers. A branch offers an upgrade (a price a night), a late check-out
// and extras at an offer price, for some dates, from some days before arrival and with a limit a day. The guest takes them on their booking page, the
// desk at check-in; an upgrade moves the booking to the better room type and keeps its price, with the upgrade a night on top. A report counts offers
// made, taken and what they brought in.
const K = p1Kit('doff');
const { call, ok, code, key, at, hotel, u, setBd: setBdOnly, staff, guest, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>> & { dlx: string };
/** A branch with Standard rooms 101–106 and one Deluxe room, 201, both sold on BAR. */
const branch = async (): Promise<W> => {
  const w = await hotel();
  const dlx = (await ok(call('POST', u(w, 'room-types'), O(), { code: 'DLX', name: 'Deluxe', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 }), 201)).id as string;
  await ok(call('POST', u(w, 'rooms/bulk'), O(), { roomTypeId: dlx, from: 201, to: 201 }), 201);
  await ok(call('PUT', u(w, `rate-plans/${w.bar}/base-rates`), O(), { items: [{ roomTypeId: w.rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: dlx, amount: '20000', extraAdult: '3000', extraChild: '1500' }] }));
  const rooms = (await ok(call('GET', u(w, 'rooms'), O()))).items as Array<{ id: string; number: string }>;
  return { ...w, dlx, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) };
};
/** The business date, and the clock at 10:00 that day. */
const setBd = async (w: W, d: string) => { await setBdOnly(w, d); at(d, '10:00'); };
/** A booking of one Standard room on BAR, for two adults. */
const book = async (w: W, o: { arrival: string; departure: string; guestId?: string }) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: o.arrival, departure: o.departure, adults: 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: o.guestId ?? await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201) as Promise<{ id: string; lines: Array<{ id: string }> }>;
};
const addon = async (w: W, code: string, name: string, price: string) => (await ok(call('POST', u(w, 'addons'), O(), { code, name, txnCode: 'MISC', price }), 201)).id as string;
const offer = async (w: W, body: Record<string, unknown>) => (await ok(call('POST', u(w, 'offers'), O(), body), 201)).id as string;
const tokenOf = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/guest-link`), O()))).token as string;
const offersOn = async (t: string) => (await ok(call('GET', `/v1/guest/booking/${t}`, {}))).offers;
const take = (t: string, offerId: string) => call('POST', `/v1/guest/booking/${t}/offers/${offerId}`, {});
const line = (id: string) => adminDb.selectFrom('reservation_room').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

describe('the offer list', () => {
  it('keeps upgrades, late check-outs and extras at an offer price, checked against the branch’s room types and extras', async () => {
    const w = await branch();
    const cake = await addon(w, 'CAKE', 'Birthday cake', '3500');
    const late = await addon(w, 'LATE', 'Late check-out', '4000');
    await code(call('POST', u(w, 'offers'), O(), { kind: 'UPGRADE', name: 'Deluxe', toRoomTypeId: w.dlx, fromRoomTypeIds: [w.dlx], price: '3000' }), 422, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'offers'), O(), { kind: 'UPGRADE', name: 'Deluxe', toRoomTypeId: w.dlx, price: '3000' }), 422, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'offers'), O(), { kind: 'LATE_CHECKOUT', name: 'Stay later', addonId: late, untilTime: '11:00', price: '2500' }), 422, 'VALIDATION_FAILED');   // before check-out time
    await code(call('POST', u(w, 'offers'), O(), { kind: 'EXTRA', name: 'Cake', price: '2500' }), 422, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'offers'), O(), { kind: 'EXTRA', name: 'Cake', addonId: cake, price: '2500', validFrom: '2026-12-10', validTo: '2026-12-01' }), 422, 'VALIDATION_FAILED');
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, 'offers'), hk, { kind: 'EXTRA', name: 'Cake', addonId: cake, price: '2500' }), 403, 'PERMISSION_DENIED');
    const up = await offer(w, { kind: 'UPGRADE', name: 'Move up to Deluxe', description: 'More room and a city view', toRoomTypeId: w.dlx, fromRoomTypeIds: [w.rt], price: '3000' });
    await offer(w, { kind: 'LATE_CHECKOUT', name: 'Stay until 2 pm', addonId: late, untilTime: '14:00', price: '2500' });
    await offer(w, { kind: 'EXTRA', name: 'A cake for the day', addonId: cake, price: '2500', dailyLimit: 1, validFrom: '2026-11-01', validTo: '2026-12-31' });
    const list = await ok(call('GET', u(w, 'offers'), O()));
    expect(list.items.map((x: any) => [x.kind, x.name, x.price])).toEqual([['EXTRA', 'A cake for the day', '2500.00'], ['LATE_CHECKOUT', 'Stay until 2 pm', '2500.00'], ['UPGRADE', 'Move up to Deluxe', '3000.00']]);
    expect(list.items.find((x: any) => x.id === up)).toMatchObject({ toRoomType: 'Deluxe', fromRoomTypes: ['Standard'], daysBefore: 14 });
    const v = list.items.find((x: any) => x.id === up).version;
    await code(call('PATCH', u(w, `offers/${up}`), O(), { price: '3500', version: v + 1 }), 409, 'STALE');
    expect(await ok(call('PATCH', u(w, `offers/${up}`), O(), { price: '3500', daysBefore: 7, version: v }))).toMatchObject({ price: '3500.00', daysBefore: 7, version: v + 1 });
  });
});

describe('offers on the booking page', () => {
  it('show from the days before arrival; the guest takes an upgrade, a late check-out and an extra, each once', async () => {
    const w = await branch();
    const cake = await addon(w, 'CAKE', 'Birthday cake', '3500');
    const late = await addon(w, 'LATE', 'Late check-out', '4000');
    const up = await offer(w, { kind: 'UPGRADE', name: 'Move up to Deluxe', toRoomTypeId: w.dlx, fromRoomTypeIds: [w.rt], price: '3000', daysBefore: 7 });
    const lc = await offer(w, { kind: 'LATE_CHECKOUT', name: 'Stay until 2 pm', addonId: late, untilTime: '14:00', price: '2500' });
    const ck = await offer(w, { kind: 'EXTRA', name: 'A cake for the day', addonId: cake, price: '2500', dailyLimit: 1 });
    const b = await book(w, { guestId: await guest({ fullName: 'Ayesha Khan' }), arrival: '2026-11-20', departure: '2026-11-22' });
    const t = await tokenOf(w, b.id);
    const owedBefore = (await ok(call('GET', `/v1/guest/booking/${t}`, {}))).pricing.balance.amount;
    await setBd(w, '2026-11-05');                                                             // 15 days before: nothing yet
    expect(await offersOn(t)).toBeNull();
    await setBd(w, '2026-11-08');                                                             // 12 days before: the late check-out and the cake, not yet the upgrade
    expect((await offersOn(t)).items.map((x: any) => x.id).sort()).toEqual([ck, lc].sort());
    await setBd(w, '2026-11-14');
    const items = (await offersOn(t)).items;
    expect(items.find((x: any) => x.id === up)).toMatchObject({ kind: 'UPGRADE', per: 'NIGHT', nights: 2, price: { amount: '3000.00' }, roomType: { name: 'Deluxe' }, taken: false, open: true });
    expect(items.find((x: any) => x.id === lc)).toMatchObject({ kind: 'LATE_CHECKOUT', per: 'STAY', untilTime: '14:00', day: '2026-11-22', taken: false });
    expect(items.find((x: any) => x.id === ck)).toMatchObject({ kind: 'EXTRA', day: '2026-11-20', taken: false });
    await offersOn(t);                                                                         // seen again: still once a booking
    const shown = await adminDb.selectFrom('offer_event').select(['offer_id', 'channel']).where('reservation_id', '=', b.id).where('kind', '=', 'SHOWN').execute();
    expect(shown).toHaveLength(3); expect(shown.every((x) => x.channel === 'GUEST_PAGE')).toBe(true);

    // the upgrade: the booking moves to Deluxe at its price, with 3000 a night on top
    const before = await line(b.lines[0].id);
    const done = await ok(take(t, up));
    expect(done.taken).toMatchObject({ kind: 'UPGRADE', amount: { amount: '6000.00' } });
    const l = await line(b.lines[0].id);
    expect(l.room_type_id).toBe(w.dlx); expect(String(l.total_minor)).toBe(String(before.total_minor)); expect(before.room_type_id).toBe(w.rt);
    const fc = await adminDb.selectFrom('fixed_charge').select(['txn_code', 'amount_minor', 'frequency', 'created_by']).where('reservation_room_id', '=', b.lines[0].id).execute();
    expect(fc).toEqual([{ txn_code: 'ROOM', amount_minor: '300000', frequency: 'NIGHTLY', created_by: null }]);
    expect(done.offers.items.find((x: any) => x.id === up)).toMatchObject({ taken: true });
    await code(take(t, up), 409, 'OFFER_TAKEN');
    // the late check-out and the cake
    await ok(take(t, lc)); await ok(take(t, ck));
    expect((await line(b.lines[0].id)).late_until).toBe('14:00:00');
    const extras = await adminDb.selectFrom('stay_extra').select(['name', 'service_date', 'service_time', 'created_by']).where('reservation_id', '=', b.id).orderBy('service_date').execute();
    expect(extras.map((x) => [x.name, String(x.service_date), x.service_time, x.created_by])).toEqual([['Birthday cake', '2026-11-20', null, null], ['Stay until 2 pm', '2026-11-22', '14:00:00', null]]);
    const owedAfter = (await ok(call('GET', `/v1/guest/booking/${t}`, {}))).pricing.balance.amount;
    expect(Number(owedAfter) - Number(owedBefore)).toBeGreaterThanOrEqual(6000 + 2500 + 2500);     // and the tax on them
    const traces = await adminDb.selectFrom('trace').select(['message', 'due_date']).where('reservation_id', '=', b.id).orderBy('message').execute();
    expect(traces.map((x) => [x.message, String(x.due_date)])).toEqual([
      ['Taken on their booking page: A cake for the day', '2026-11-20'], ['Taken on their booking page: Move up to Deluxe (give a room of the new type)', '2026-11-20'], ['Taken on their booking page: Stay until 2 pm (until 14:00)', '2026-11-20']]);

    // the cake is one a day: another guest arriving that day no longer sees it; nor the upgrade, as the one Deluxe room is taken
    const b2 = await book(w, { arrival: '2026-11-20', departure: '2026-11-21' });
    const t2 = await tokenOf(w, b2.id);
    expect((await offersOn(t2)).items.map((x: any) => x.id)).toEqual([lc]);
    await code(take(t2, ck), 409, 'OFFER_GONE');
    const desk = await ok(call('GET', u(w, `reservations/${b2.id}/rooms/${b2.lines[0].id}/offers`), O()));
    expect(desk.items.filter((x: any) => !x.open).map((x: any) => [x.id, x.why]).sort()).toEqual([[ck, 'SOLD_OUT'], [up, 'SOLD_OUT']].sort());
  });

  it('a late check-out bought moves the time the late fee starts from, and the time shown before leaving', async () => {
    const w = await branch();
    const late = await addon(w, 'LATE', 'Late check-out', '4000');
    const lc = await offer(w, { kind: 'LATE_CHECKOUT', name: 'Stay until 2 pm', addonId: late, untilTime: '14:00', price: '2500' });
    await adminDb.updateTable('property').set({ timing_fee_rule: JSON.stringify({ early: [], late: [{ upToMinutes: 240, percent: 50 }] }) }).where('id', '=', w.pid).execute();
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const t = await tokenOf(w, b.id);
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    await checkIn(w, b, w.room['101']!);
    expect((await ok(call('GET', `/v1/guest/booking/${t}`, {}))).departure).toMatchObject({ date: '2026-11-06', time: '12:00' });
    expect((await offersOn(t)).items.map((x: any) => x.id)).toEqual([lc]);                    // in the house: still on offer
    await ok(take(t, lc));
    expect((await ok(call('GET', `/v1/guest/booking/${t}`, {}))).departure).toMatchObject({ time: '14:00' });
    at('2026-11-06', '13:30');
    const fee = (kind: string) => ok(call('GET', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/timing-fee?kind=${kind}`), O()));
    expect(await fee('LATE_CHECKOUT')).toMatchObject({ standardTime: '14:00', applies: false });
    at('2026-11-06', '15:00');
    expect(await fee('LATE_CHECKOUT')).toMatchObject({ standardTime: '14:00', applies: true, minutes: 60 });
  });
});

describe('offers at the desk, and how they did', () => {
  it('the desk takes an upgrade at check-in; the report counts offers made, taken and what they brought in', async () => {
    const w = await branch();
    const cake = await addon(w, 'CAKE', 'Birthday cake', '3500');
    const up = await offer(w, { kind: 'UPGRADE', name: 'Move up to Deluxe', toRoomTypeId: w.dlx, fromRoomTypeIds: [w.rt], price: '3000' });
    const ck = await offer(w, { kind: 'EXTRA', name: 'A cake for the day', addonId: cake, price: '2500' });
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await ok(call('GET', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/offers`), O()));                // the booking opened: not counted as offered
    expect(await adminDb.selectFrom('offer_event').select('id').where('reservation_id', '=', b.id).execute()).toEqual([]);
    const list = await ok(call('GET', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/offers?at=check-in`), O()));
    expect(list.items.map((x: any) => [x.id, x.open]).sort()).toEqual([[ck, true], [up, true]].sort());
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/offers/${up}`), hk), 403, 'PERMISSION_DENIED');
    expect((await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/offers/${up}`), O()))).taken).toMatchObject({ kind: 'UPGRADE', amount: { amount: '6000.00' } });
    expect((await line(b.lines[0].id)).room_type_id).toBe(w.dlx);
    await checkIn(w, b, w.room['201']!);
    // a second booking takes the cake on its page, then is cancelled: shown and taken, but nothing brought in
    await setBd(w, '2026-11-06');
    const c = await book(w, { arrival: '2026-11-10', departure: '2026-11-11' });
    const tc = await tokenOf(w, c.id);
    await ok(take(tc, ck));
    await ok(call('POST', u(w, `reservations/${c.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    const d = await book(w, { arrival: '2026-11-12', departure: '2026-11-13' });
    await offersOn(await tokenOf(w, d.id));                                                   // shown, not taken
    const rep = await ok(call('GET', u(w, 'offers-report?from=2026-11-01&to=2026-11-30'), O()));
    const byId = Object.fromEntries(rep.items.map((x: any) => [x.offerId, x]));
    // shown: at the desk on the first booking, then on the booking pages of the other two
    expect(rep.items.map((x: any) => x.offerId)).toEqual([up, ck]);
    expect(byId[up]).toMatchObject({ shown: 3, taken: 1, kept: 1, takeRate: 33.3, revenue: { amount: '6000.00' } });
    expect(byId[ck]).toMatchObject({ shown: 3, taken: 1, kept: 0, revenue: { amount: '0.00' } });
    expect(rep.totals).toMatchObject({ taken: 2, kept: 1, revenue: { amount: '6000.00' } });
    expect((await ok(call('GET', u(w, 'offers-report?from=2026-11-07&to=2026-11-30'), O()))).items).toEqual([]);   // nothing shown or taken from then
    await code(call('GET', u(w, 'offers-report'), hk), 403, 'PERMISSION_DENIED');
  });
});
