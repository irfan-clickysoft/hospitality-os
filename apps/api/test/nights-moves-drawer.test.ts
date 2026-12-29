import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Money that has to follow a stay: a branch move that would waive a fee needs someone who may waive it; a room night moved to another window takes its
// discount with it and still comes off when the night is not stayed, with the fixed charges of that night; a paid-out is made once per key and, once taken
// back, is in the drawer again; a transfer still being checked keeps the booking where it is; and the desk and the guest see every window of the stay.
const K = p1Kit('nmd');
const { call, ok, code, at, hotel, u, setBd, book, checkIn, key, guest } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
const person = async (w: W | null, role: string, also: W[] = []) => {
  const id = await addUser(K.k.T.tenantId, `${role}${++K.k.n}@nmd.test`);
  await assignRole(K.k.T.tenantId, id, role, w ? 'PROPERTY' : 'TENANT', w ? w.pid : null);
  for (const x of also) await assignRole(K.k.T.tenantId, id, role, 'PROPERTY', x.pid);
  return { id, h: as(K.k.T.tenantId, id), hm: as(K.k.T.tenantId, id, { mfa: true }) };
};
const windows = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}/windows`), O()));
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const detail = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}`), O()));
const iso = (date: string, time: string) => new Date(zonedToUtcMs(date, time, 'Asia/Karachi')).toISOString();
const late = (w: W, resId: string, date: string, time: string) => ok(call('POST', u(w, `revenue-protect/bookings/${resId}/contacts`), O(), { how: 'PHONE', outcome: 'LATE_ARRIVAL', arrivalAt: iso(date, time) }), 201);
const guaranteed = (resId: string) => adminDb.updateTable('reservation').set({ guarantee_type: 'DEPOSIT' } as never).where('id', '=', resId).execute();
/** What is left of each source on a stay's bills once its reversals are counted, in rupees. */
const net = async (resId: string, source: string) => {
  const r = await sql<{ n: string }>`SELECT coalesce(sum(p.amount_minor), 0)::text AS n FROM folio_posting p JOIN folio f ON f.id = p.folio_id
    WHERE f.reservation_id = ${resId} AND p.posting_type IN ('CHARGE','DISCOUNT','REVERSAL')
      AND (p.source_type = ${source} OR EXISTS (SELECT 1 FROM folio_posting o WHERE o.id = p.reverses_posting_id AND o.source_type = ${source}))`.execute(adminDb);
  return Number(r.rows[0]!.n) / 100;
};
/** A hotel whose BAR plan charges a night for a cancellation within 72 hours. */
async function feeHotel() {
  const n = ++K.k.n; const O_ = O();
  const pid = (await call('POST', '/v1/properties', O_, { legalEntityId: K.k.T.legalEntityId, code: `NF${n}`, name: `nmd fee ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O_, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O_, { roomTypeId: rt, from: 101, to: 106 });
  await call('POST', `/v1/properties/${pid}/go-live`, O_, { openingBusinessDate: '2026-11-01' });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O_, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 } })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O_, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O_)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, bar, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> } as W;
}
const quoteAt = async (w: W, arrival: string, departure: string) => (await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
const move = (from: W, to: W, r: { id: string; lines: Array<{ id: string }> }, qt: string, h: Record<string, string>) =>
  call('POST', u(from, `reservations/${r.id}/move-branch`), h, { toPropertyId: to.pid, lines: [{ lineId: r.lines[0]!.id, quoteToken: qt }], reason: 'Guest asked to move' }, key());

describe('a branch move that would waive a fee', () => {
  it('needs the right to waive fees and a fresh code; outside the fee window anyone who may change the booking can move it', async () => {
    const a = await feeHotel(); const b = await feeHotel();
    for (const w of [a, b]) await setBd(w, '2026-11-05');
    at('2026-11-05', '10:00');
    const agent = await person(a, 'reservation_agent', [b]);            // may change bookings, may neither cancel nor waive a fee
    // inside the 72 hours: cancelling now would cost a night
    const r = await book(a, { arrival: '2026-11-06', departure: '2026-11-08' });
    await code(call('POST', u(a, `reservations/${r.id}/cancel`), agent.hm, { reason: 'Guest cancels' }), 403, 'PERMISSION_DENIED');
    const refused = await move(a, b, r, await quoteAt(b, '2026-11-06', '2026-11-08'), agent.hm);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'MOVE_WAIVES_FEE', fee: { amount: '12000.00' }, permission: 'reservation.waive_fee' });
    let old = await detail(a, r.id);
    expect(old.status).toBe('CONFIRMED');
    expect(old.penalty.amount.amount).toBe('0.00');
    // someone who may waive, but without a fresh code, is asked for one; with it the move goes through and the fee is waived on the record
    await code(move(a, b, r, await quoteAt(b, '2026-11-06', '2026-11-08'), O()), 403, 'MFA_REQUIRED');
    const moved = await ok(move(a, b, r, await quoteAt(b, '2026-11-06', '2026-11-08'), OM()));
    old = await detail(a, r.id);
    expect(old.status).toBe('CANCELLED');
    expect(old.penalty).toMatchObject({ amount: { amount: '12000.00' }, waived: true });
    expect((await detail(b, moved.to.reservationId)).status).toBe('CONFIRMED');
    // a week away: cancelling would cost nothing, so the agent may move it
    const far = await book(a, { arrival: '2026-11-12', departure: '2026-11-14' });
    const ok2 = await ok(move(a, b, far, await quoteAt(b, '2026-11-12', '2026-11-14'), agent.h));
    expect((await detail(a, far.id)).status).toBe('CANCELLED');
    expect((await detail(b, ok2.to.reservationId)).status).toBe('CONFIRMED');
  });
});

describe('a room night moved to another window', () => {
  it('takes its discount, and a moved night still comes off when the guest does not come', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const q = (await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE', discountPct: 20 }))).options[0];
    const r = await ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.quoteToken }], discountReason: { code: 'MANAGER_DISCRETION' } }, key()), 201);
    at('2026-11-05', '14:00'); await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w);
    const room = (await windows(w, r.id)).windows[0].charges.find((c: any) => c.txnCode === 'ROOM');
    expect(room.roomNight).toBe(true);
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Ali Raza (brother)' } }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${room.id}/move`), OM(), { toFolioId: w2.id, reason: 'The brother pays the room' }));
    const v = await windows(w, r.id);
    expect(v.windows.map((x: any) => x.balance.amount)).toEqual(['0.00', '9600.00']);           // 12,000 less the 20% agreed at booking, all on window 2
    expect(v.windows[1].charges.find((c: any) => c.txnCode === 'ROOM').withTaxAndDiscounts.amount).toBe('9600.00');
    // moved back, it is still the whole night
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${v.windows[1].charges[0].id}/move`), OM(), { toFolioId: v.windows[0].id, reason: 'The guest pays after all' }));
    expect((await windows(w, r.id)).windows.map((x: any) => x.balance.amount)).toEqual(['9600.00', '0.00']);
  });

  it('a night held for a late arrival and moved to window 2 is taken off when the guest cancels', async () => {
    const w = await hotel(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await guaranteed(r.id);
    await late(w, r.id, '2026-11-06', '06:00');
    at('2026-11-06', '03:00'); await audit(w);                                               // the audit keeps the room and charges the night
    const room = (await windows(w, r.id)).windows[0].charges.find((c: any) => c.txnCode === 'ROOM');
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Travel agent' } }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${room.id}/move`), OM(), { toFolioId: w2.id, reason: 'Agent pays the room' }));
    expect((await windows(w, r.id)).windows[1].balance.amount).toBe('12000.00');
    at('2026-11-06', '05:00');
    await ok(call('POST', u(w, `reservations/${r.id}/cancel`), O(), { reason: 'Not coming after all' }));
    expect((await windows(w, r.id)).windows.map((x: any) => x.balance.amount)).toEqual(['0.00', '0.00']);
    expect(await net(r.id, 'ROOM_NIGHT') + await net(r.id, 'WINDOW_MOVE')).toBe(0);
  });
});

describe('fixed charges on a night held for a late arrival', () => {
  const held = async () => {
    const w = await hotel(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await guaranteed(r.id);
    await ok(call('POST', u(w, `reservations/${r.id}/fixed-charges`), O(), { lineId: r.lines[0].id, txnCode: 'MISC', description: 'Parking', amount: '500', frequency: 'NIGHTLY', startDate: '2026-11-05' }), 201);
    await late(w, r.id, '2026-11-06', '06:00');
    at('2026-11-06', '03:00'); await audit(w);
    expect([await net(r.id, 'ROOM_NIGHT'), await net(r.id, 'FIXED_CHARGE')]).toEqual([12000, 500]);
    return { w, r };
  };
  it('come off with the night when the guest cancels', async () => {
    const { w, r } = await held();
    at('2026-11-06', '05:00');
    await ok(call('POST', u(w, `reservations/${r.id}/cancel`), O(), { reason: 'Not coming after all' }));
    expect([await net(r.id, 'ROOM_NIGHT'), await net(r.id, 'FIXED_CHARGE')]).toEqual([0, 0]);
  });
  it('come off with the night when the next audit marks the no-show', async () => {
    const { w, r } = await held();
    at('2026-11-06', '23:00'); await audit(w);
    expect((await adminDb.selectFrom('reservation_room').select('status').where('id', '=', r.lines[0].id).executeTakeFirstOrThrow()).status).toBe('NO_SHOW');
    expect([await net(r.id, 'ROOM_NIGHT'), await net(r.id, 'FIXED_CHARGE')]).toEqual([0, 0]);
  });
});

describe('paid-outs and the drawer', () => {
  it('one key makes one paid-out; one taken back is in the drawer again; one moved to another window is still out', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    const desk = await person(w, 'front_desk_agent');
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk.h, { openingFloat: '5000' }), 201);
    const expected = async () => (await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O()))).expected.amount as string;
    const body = { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' };
    await code(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, body), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    const hdr = key();
    const p1 = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, body, hdr), 201);
    const p2 = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, body, hdr), 201);
    expect(p2).toMatchObject({ id: p1.id, postingId: p1.postingId, replayed: true });
    expect((await adminDb.selectFrom('paid_out').select('id').where('cashier_session_id', '=', sess.id).execute()).length).toBe(1);
    expect(await expected()).toBe('3500.00');
    // a second paid-out, entered by mistake and taken back
    const wrong = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, { amount: '700', payee: 'Shop', reason: 'Entered on the wrong stay' }, key()), 201);
    expect(await expected()).toBe('2800.00');
    await ok(call('POST', u(w, `folios/${wrong.folioId}/postings/${wrong.postingId}/reverse`), OM(), { reason: 'Entered on the wrong stay' }));
    expect(await expected()).toBe('3500.00');
    // the first moved to window 2: the cash is still out of the drawer; taken back there, it is in again
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Father' } }), 201);
    const mv = await ok(call('POST', u(w, `reservations/${r.id}/postings/${p1.postingId}/move`), OM(), { toFolioId: w2.id, reason: 'The father pays the taxi' }));
    expect(await expected()).toBe('3500.00');
    await ok(call('POST', u(w, `folios/${w2.id}/postings/${mv.postingId}/reverse`), OM(), { reason: 'The taxi was never paid' }));
    expect(await expected()).toBe('5000.00');
  });

  it('a paid-out taken back after the drawer closed is listed with the drawer', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    const desk = await person(w, 'front_desk_agent');
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk.h, { openingFloat: '5000' }), 201);
    const po = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }, key()), 201);
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk.h, { counted: '3500' }));
    at('2026-11-05', '16:00');
    await ok(call('POST', u(w, `folios/${po.folioId}/postings/${po.postingId}/reverse`), OM(), { reason: 'The taxi was never paid' }));
    const s = await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O()));
    expect(s.expected.amount).toBe('3500.00');                                   // what it closed with stays on the record; the correction says what changed since
    expect(s.corrections).toEqual([expect.objectContaining({ kind: 'PAID_OUT', guest: 'Rickshaw driver', amount: expect.objectContaining({ amount: '1500.00' }), reason: 'The taxi was never paid' })]);
  });
});

describe('a transfer still being checked when the booking would move', () => {
  it('keeps the booking at its branch until the transfer is verified; then the money goes with it', async () => {
    const a = await hotel(); const b = await hotel();
    for (const w of [a, b]) await setBd(w, '2026-11-05');
    at('2026-11-05', '10:00');
    const bank = await ok(call('POST', '/v1/payment-accounts', OM(), { kind: 'BANK', name: `Meezan ${++K.k.n}`, bankName: 'Meezan Bank', accountTitle: 'NMD Hotels', accountNumber: `0202-${String(1000000 + K.k.n)}-01`, ownerType: 'COMPANY' }), 201);
    const r = await book(a, { arrival: '2026-11-08', departure: '2026-11-10' });
    const t = await ok(call('POST', u(a, `reservations/${r.id}/payments`), O(), { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '5000', reference: 'FT 2611 778812', counterparty: 'Guest (HBL)', paymentAccountId: bank.id }, key()), 201);
    expect(t.payment.status).toBe('PENDING_VERIFICATION');
    const refused = await move(a, b, r, await quoteAt(b, '2026-11-08', '2026-11-10'), O());
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ code: 'PAYMENT_BEING_CHECKED', payments: [t.payment.id] });
    expect((await detail(a, r.id)).status).toBe('CONFIRMED');
    const acc = await person(null, 'accountant');
    await ok(call('POST', u(a, `payments/${t.payment.id}/verify`), acc.h, { approve: true }));
    const moved = await ok(move(a, b, r, await quoteAt(b, '2026-11-08', '2026-11-10'), O()));
    expect(moved.deposit.amount).toBe('5000.00');
    expect((await ok(call('GET', u(b, `reservations/${moved.to.reservationId}/folio`), O()))).folio.balance.amount).toBe('-5000.00');
    expect((await ok(call('GET', u(a, `reservations/${r.id}/folio`), O()))).folio.balance.amount).toBe('0.00');
  });
});

describe('every window of a stay', () => {
  it('counts on the departures list: a room billed to window 2 is owed', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    await checkIn(w, r, w.room['101']!);
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Father' } }), 201);
    await ok(call('PUT', u(w, `reservations/${r.id}/routes`), O(), { routes: [{ key: 'ROOM', folioId: w2.id }] }));
    at('2026-11-06', '01:00'); await audit(w);
    at('2026-11-06', '09:00');
    const d = (await ok(call('GET', u(w, 'today'), O()))).departures.find((x: any) => x.reservationId === r.id);
    expect(d.balance.amount).toBe('12000.00');
    expect(d.blockers).toContainEqual(expect.objectContaining({ code: 'BALANCE_DUE', amount: expect.objectContaining({ amount: '12000.00' }) }));
    // the guest's own bill in credit while window 2 still owes: both are shown, as check-out wants both settled
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: '2000' }, key()), 201);
    const d2 = (await ok(call('GET', u(w, 'today'), O()))).departures.find((x: any) => x.reservationId === r.id);
    expect(d2.blockers.map((x: any) => [x.code, x.amount?.amount])).toEqual(expect.arrayContaining([['BALANCE_DUE', '12000.00'], ['OVERPAID', '2000.00']]));
  });

  it('counts on the guest\'s booking page: a payment on window 2 is paid', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'GUEST' } }), 201);
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `folios/${w2.id}/payments`), O(), { method: 'CASH', amount: '5000' }, key()), 201);
    const tok = (await ok(call('GET', u(w, `reservations/${r.id}/guest-link`), O()))).token as string;
    const page = await ok(call('GET', `/v1/guest/booking/${tok}`));
    expect(page.pricing).toMatchObject({ total: { amount: '24000.00' }, paid: { amount: '5000.00' }, other: null, balance: { amount: '19000.00' } });
    expect(page.payments.items.map((x: any) => [x.state, x.amount.amount])).toEqual([['RECEIVED', '5000.00']]);
  });
});
