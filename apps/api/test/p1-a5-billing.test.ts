import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A5: bill windows with their own payers (15.02), routing by kind of charge (15.03, 15.27), moving a charge (15.08),
// paid-outs from the drawer (15.21), fixed charges posted by the night audit (09.15), and a credit limit per stay (15.28).
const K = p1Kit('bil');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn, key } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const windows = (w: W, id: string, h = O()) => ok(call('GET', u(w, `reservations/${id}/windows`), h));
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const charge = (w: W, fid: string, amount: string, txnCode = 'LAUNDRY') => ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode, amount, description: 'Item' }), 201);

describe('bill windows and routing', () => {
  it('splits a stay\'s bill: the room to the company\'s window, laundry to a third, a charge moved back, and check-out only when every window is settled', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const co = await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Engro Corp', creditLimit: '500000' }), 201);
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { label: 'Company', payer: { kind: 'COMPANY', companyId: co.id } }), 201);
    const w3 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Ali Raza (brother)' } }), 201);
    expect([w2.no, w3.no]).toEqual([2, 3]);
    await ok(call('PUT', u(w, `reservations/${r.id}/routes`), O(), { routes: [{ key: 'ROOM', folioId: w2.id }, { key: 'LAUNDRY', folioId: w3.id }] }));
    // a kind of charge goes to its window as it is posted
    at('2026-11-06', '01:00'); await audit(w);
    let v = await windows(w, r.id);
    const [one, two, three] = v.windows;
    expect(one.charges.filter((c: any) => c.txnCode === 'ROOM'), JSON.stringify(v.windows.map((x: any) => x.charges))).toHaveLength(0);
    expect(two.charges.map((c: any) => c.txnCode)).toEqual(['ROOM']);
    expect(two.payer).toMatchObject({ kind: 'COMPANY', name: 'Engro Corp' });
    expect(three.payer).toMatchObject({ kind: 'OTHER', name: 'Ali Raza (brother)' });
    const main = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio;
    expect((await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).roomChargesToWindow).toBe(2);
    await charge(w, main.id, '800');
    v = await windows(w, r.id);
    expect(v.windows[2].charges.map((c: any) => c.txnCode)).toEqual(['LAUNDRY']);
    expect(v.windows[2].balance.amount).toBe('800.00');
    // a wrong amount is put right on the window it was on, and a charge someone asked to have corrected is not moved away meanwhile
    const desk = await staff(w, 'front_desk_agent');
    const typed = v.windows[2].charges[0].id;
    const asked = await ok(call('POST', u(w, `folios/${w3.id}/postings/${typed}/corrections`), desk, { rightAmount: '600', reason: 'One shirt was pressed, not washed' }), 201);
    await code(call('POST', u(w, `reservations/${r.id}/postings/${typed}/move`), K.k.OM, { toFolioId: main.id, reason: 'Guest will pay the laundry himself' }), 409, 'CORRECTION_WAITING');
    await ok(call('POST', `/v1/bill-corrections/${asked.id}/approve`, K.k.OM, {}));
    v = await windows(w, r.id);
    expect(v.windows[2].balance.amount).toBe('600.00'); expect(v.windows[0].charges.filter((c: any) => c.txnCode === 'LAUNDRY')).toHaveLength(0);
    // moved back by hand, with a reason: reversed on window 3, posted again on window 1
    const laundry = v.windows[2].charges.find((c: any) => c.id !== typed && c.amount.amount === '600.00').id;
    await code(call('POST', u(w, `reservations/${r.id}/postings/${laundry}/move`), K.k.OM, { toFolioId: main.id }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${laundry}/move`), K.k.OM, { toFolioId: main.id, reason: 'Guest will pay the laundry himself' }));
    v = await windows(w, r.id);
    expect(v.windows[2].balance.amount).toBe('0.00');
    expect(v.windows[0].charges.find((c: any) => c.txnCode === 'LAUNDRY')).toMatchObject({ movedFrom: true });
    await code(call('POST', u(w, `reservations/${r.id}/postings/${laundry}/move`), K.k.OM, { toFolioId: main.id, reason: 'Again' }), 409, 'ALREADY_REVERSED');
    // a charge can go to another stay in the house, not to one that is over
    const other = await book(w, { arrival: '2026-11-06', departure: '2026-11-07' });
    await setBd(w, '2026-11-06'); at('2026-11-06', '15:00');
    await checkIn(w, other, w.room['102']!);
    const minibar = (await charge(w, main.id, '300', 'MINIBAR'));
    const mb = (await windows(w, r.id)).windows[0].charges.find((c: any) => c.txnCode === 'MINIBAR').id;
    expect(minibar).toBeTruthy();
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${mb}/move`), K.k.OM, { toReservationId: other.id, reason: 'Taken from the wrong room\'s minibar' }));
    expect((await ok(call('GET', u(w, `reservations/${other.id}/folio`), O()))).folio.balance.amount).toBe('300.00');

    // check-out: window 2 still owes the room
    at('2026-11-07', '01:00'); await audit(w);
    at('2026-11-07', '10:00');
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    const owed = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.balance.amount;
    if (Number(owed) > 0) await ok(call('POST', u(w, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: owed }, key()), 201);
    const blocked = await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), O(), {});
    expect(blocked.statusCode).toBe(409); expect(blocked.json()).toMatchObject({ code: 'WINDOW_BALANCE_DUE', window: 2 });
    // the company's window goes to its account; the desk may do that for the company on the window
    await ok(call('POST', u(w, `reservations/${r.id}/bill-to-company`), desk, { folioId: w2.id }, key()), 201);
    const out = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), O(), {}));
    expect(out.lines[0].status).toBe('CHECKED_OUT');
    v = await windows(w, r.id);
    expect(v.windows.every((x: any) => x.status === 'CLOSED')).toBe(true);
    // the company's window gets its own invoice, made out to the company
    const inv = await ok(call('POST', u(w, `reservations/${r.id}/invoices`), O(), { folioId: w2.id }), 201);
    expect(inv.billTo.name).toBe('Engro Corp'); expect(inv.reference.folioNo).toBe(w2.folioNo);
    // a stay has at most 8 windows
    const r2 = await book(w, { arrival: '2026-11-07', departure: '2026-11-08' });
    for (let n = 2; n <= 8; n++) await ok(call('POST', u(w, `reservations/${r2.id}/windows`), O(), { payer: { kind: 'GUEST' } }), 201);
    await code(call('POST', u(w, `reservations/${r2.id}/windows`), O(), { payer: { kind: 'GUEST' } }), 422, 'WINDOWS_FULL');
  });
});

describe('paid-outs, fixed charges and the credit limit', () => {
  it('pays cash out of the drawer onto the bill, posts parking every night until stopped, and warns when the bill passes its limit', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    await checkIn(w, r, w.room['103']!);
    const desk = await staff(w, 'front_desk_agent');
    // a paid-out needs the cashier's own open drawer
    await code(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk, { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }, key()), 409, 'NO_OPEN_SESSION');
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk, { openingFloat: '5000' }), 201);
    const po = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk, { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station', receiptRef: 'slip 22' }, key()), 201);
    expect(po.amount.amount).toBe('1500.00');
    const fol = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    const p = fol.postings.find((x: any) => x.txnCode === 'PAID_OUT');
    expect(p).toMatchObject({ type: 'CHARGE' }); expect(fol.postings.some((x: any) => x.parentId === p.id && x.type === 'TAX')).toBe(false);
    const s = await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O()));      // the drawer's expected cash is for whoever reviews it (the cashier counts blind)
    expect(JSON.stringify(s)).toContain('PAID_OUT');
    expect(s.expected.amount).toBe('3500.00');
    const hk = await staff(w, 'housekeeper');
    expect((await call('POST', u(w, `reservations/${r.id}/paid-outs`), hk, { amount: '100', payee: 'Shop', reason: 'Soap' }, key())).statusCode).toBe(403);

    // parking every night, posted by the night audit; a cot once
    await ok(call('POST', u(w, `reservations/${r.id}/fixed-charges`), desk, { lineId: r.lines[0].id, txnCode: 'MISC', description: 'Parking', amount: '500', frequency: 'NIGHTLY', startDate: '2026-11-05' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/fixed-charges`), desk, { lineId: r.lines[0].id, txnCode: 'MISC', description: 'Baby cot', amount: '1000', frequency: 'ONCE', startDate: '2026-11-06' }), 201);
    await code(call('POST', u(w, `reservations/${r.id}/fixed-charges`), desk, { lineId: r.lines[0].id, txnCode: 'MISC', description: 'Late', amount: '100', frequency: 'NIGHTLY', startDate: '2026-11-04' }), 422, 'DATE_OUTSIDE_STAY');
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk, { counted: '3500' }));
    at('2026-11-06', '01:00'); await audit(w);
    let v = await windows(w, r.id);
    const misc = () => v.windows[0].charges.filter((c: any) => c.txnCode === 'MISC' && !c.reversed).map((c: any) => c.description);
    expect(misc()).toEqual(['Parking (2026-11-05)']);
    at('2026-11-07', '01:00'); await audit(w);
    v = await windows(w, r.id);
    expect(misc()).toEqual(['Parking (2026-11-05)', 'Parking (2026-11-06)', 'Baby cot (2026-11-06)']);
    const parking = v.fixedCharges.find((f: any) => f.description === 'Parking');
    void sess;
    await ok(call('POST', u(w, `reservations/${r.id}/fixed-charges/${parking.id}/stop`), desk, {}));
    at('2026-11-08', '01:00'); await audit(w);
    v = await windows(w, r.id);
    expect(misc().filter((d: string) => d.startsWith('Parking'))).toHaveLength(2);

    // credit limit: only those with the right set it; past it, the booking and Today say so
    expect((await call('PUT', u(w, `reservations/${r.id}/credit-limit`), desk, { amount: '1000' })).statusCode).toBe(403);
    await ok(call('PUT', u(w, `reservations/${r.id}/credit-limit`), O(), { amount: '1000' }));
    v = await windows(w, r.id, desk);
    expect(v.credit.limit.amount).toBe('1000.00'); expect(v.credit.over).toBe(true);
    const watch = await ok(call('GET', u(w, 'credit-watch'), desk));
    expect(watch.items.map((x: any) => x.reservationId)).toEqual([r.id]);
    await ok(call('PUT', u(w, `reservations/${r.id}/credit-limit`), O(), { amount: null }));
    expect((await ok(call('GET', u(w, 'credit-watch'), desk))).items).toEqual([]);
  });
});
