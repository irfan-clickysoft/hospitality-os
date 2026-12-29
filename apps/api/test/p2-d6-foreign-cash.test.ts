import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D6 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): foreign cash at the cashier. A guest pays in dollars at the day's rate, with change in
// rupees; the payment keeps what was handed over and the rate. The cashier buys dollars for rupees from the drawer. The drawer holds each currency
// apart, and at the close each one is counted blind and has its own difference.
const K = p1Kit('d6fc');
const { call, ok, code, key, hotel, u, book, staff } = K;
beforeAll(K.setup); afterAll(K.teardown);
const NIL = '00000000-0000-4000-8000-000000000000';

describe('foreign cash', () => {
  it('takes a guest’s dollars on the bill at the day’s rate, buys dollars at the exchange, and counts each currency apart at the close', async () => {
    const w = await hotel(); const O = K.k.O;
    const desk = await staff(w, 'front_desk_agent'), acc = await staff(w, 'accountant'), mgr = await staff(w, 'property_admin');
    await ok(call('POST', u(w, 'currencies'), mgr, { currency: 'USD', rateSource: 'State Bank of Pakistan' }), 201);
    const r = await book(w);
    const pay = (b: Record<string, unknown>, h = desk) => call('POST', u(w, `reservations/${r.id}/payments`), h, b, key());
    const usd = (amount: string, rateId: string, change?: string) => ({ method: 'CASH', foreign: { currency: 'USD', amount, rateId, ...(change ? { change } : {}) } });

    // 1. not without today's rate, not in a currency the branch does not take, only cash, only into an open drawer
    await code(pay(usd('100', NIL)), 422, 'NO_RATE_TODAY');
    await code(pay({ method: 'CASH', foreign: { currency: 'GBP', amount: '100', rateId: NIL } }), 422, 'CURRENCY_NOT_ACCEPTED');
    const r280 = await ok(call('POST', u(w, 'currencies/USD/rates'), acc, { rate: '280' }), 201);
    await code(pay({ ...usd('100', r280.id), method: 'CARD_SLIP', approvalCode: '123456', cardLast4: '4242' }), 422, 'FOREIGN_CASH_ONLY');
    await code(pay(usd('100', r280.id)), 409, 'NO_OPEN_SESSION');
    await code(pay({ method: 'CASH' }), 400, 'VALIDATION_FAILED');                                   // an amount, or foreign cash
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk, { openingFloat: '5000' }), 201);

    // 2. the rate the guest was told must still be today's; the change comes out of the drawer's rupees
    await code(pay(usd('100', NIL)), 409, 'RATE_CHANGED');
    expect(JSON.parse((await pay(usd('100', NIL))).body)).toMatchObject({ rate: '280', rateId: r280.id, value: { amount: '28000.00' } });
    await code(pay(usd('100.005', r280.id)), 422, 'AMOUNT_INVALID');
    await code(pay(usd('100', r280.id, '28000')), 422, 'CHANGE_TOO_LARGE');
    await code(pay(usd('100', r280.id, '6000')), 422, 'NOT_ENOUGH_CASH');                          // only 5,000 in the drawer
    await code(pay({ ...usd('100', r280.id, '500'), amount: '27000' }), 422, 'FX_AMOUNT_MISMATCH');
    // USD 100 for a bill of PKR 27,500: PKR 500 back, PKR 27,500 paid
    const p1 = await ok(pay({ ...usd('100', r280.id, '500'), amount: '27500' }), 201);
    expect(p1.payment).toMatchObject({ method: 'CASH', amount: { amount: '27500.00', currency: 'PKR' }, foreign: { currency: 'USD', amount: { amount: '100.00', currency: 'USD' }, rate: '280', change: { amount: '500.00' } } });
    const fol = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O));
    expect(JSON.stringify(fol)).toContain('"foreign":{"currency":"USD"');
    // the receipt says what was handed over, at which rate, and the change given back
    const receipt = (await call('GET', u(w, `documents/payment/${p1.payment.id}`), O)).body;
    expect(receipt).toContain('Cash handed over'); expect(receipt).toMatch(/USD 100(\.00)?</); expect(receipt).toContain('280 PKR to 1 USD'); expect(receipt).toMatch(/Change given[\s\S]{0,80}PKR 500/);
    // what was handed over and its rate never change, even for the database's owner of the app's tables
    await expect(K.adminDb.updateTable('payment').set({ tendered_minor: '1' } as never).where('id', '=', p1.payment.id).execute()).rejects.toThrow(/never changed/);
    await ok(pay({ method: 'CASH', amount: '20000' }), 201);                                        // rupees too: the drawer now has 24,500

    // 3. the exchange: the guest's dollars for rupees from the drawer, at today's rate
    const r282 = await ok(call('POST', u(w, 'currencies/USD/rates'), acc, { rate: '282', reason: 'Afternoon rate from the bank' }), 201);
    const ex = (b: Record<string, unknown>, h = desk) => call('POST', u(w, `cashier/sessions/${sess.id}/exchanges`), h, b);
    await code(ex({ currency: 'USD', amount: '50', rateId: r280.id, customer: 'Mr Smith, room 101' }), 409, 'RATE_CHANGED');
    await code(ex({ currency: 'USD', amount: '500', rateId: r282.id, customer: 'Mr Smith, room 101' }), 422, 'NOT_ENOUGH_CASH');     // 141,000 > 24,500
    await code(ex({ currency: 'PKR', amount: '50', rateId: r282.id, customer: 'Mr Smith' }), 422, 'CURRENCY_NOT_ACCEPTED');
    await code(ex({ currency: 'USD', amount: '50', rateId: r282.id, customer: 'Mr Smith' }, mgr), 403, 'NOT_YOUR_SESSION');
    const e1 = await ok(ex({ currency: 'USD', amount: '50', rateId: r282.id, customer: 'Mr Smith, room 101', reservationId: r.id }), 201);
    expect(e1).toMatchObject({ currency: 'USD', amount: { amount: '50.00' }, paid: { amount: '14100.00', currency: 'PKR' }, rate: '282', slipNo: expect.stringMatching(/^EXC-/) });
    const e2 = await ok(ex({ currency: 'USD', amount: '10', rateId: r282.id, customer: 'Walk-in' }), 201);
    // one made by mistake is cancelled, with a reason, and stays on the list
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/exchanges/${e2.id}/cancel`), desk, { reason: 'no' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/exchanges/${e2.id}/cancel`), desk, { reason: 'Guest changed their mind' }));
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/exchanges/${e2.id}/cancel`), desk, { reason: 'Again' }), 409, 'ALREADY_CANCELLED');
    const list = await ok(call('GET', u(w, `cashier/sessions/${sess.id}/exchanges`), desk));
    expect(list.items).toHaveLength(2);
    expect(list.items.find((x: any) => x.id === e2.id).cancelled).toMatchObject({ reason: 'Guest changed their mind' });
    await expect(K.adminDb.deleteFrom('currency_exchange').where('id', '=', e1.id).execute()).rejects.toThrow();

    // 4. the drawer: the cashier sees which currencies to count, never how much; whoever reviews it sees each expected amount
    const mine = await ok(call('GET', u(w, 'cashier/sessions/current'), desk));
    expect(mine.session.foreign).toEqual([{ currency: 'USD', payments: 1, exchanges: 1 }]);
    expect(mine.session.expected).toBeUndefined();
    const seen = await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O));
    expect(seen.expected.amount).toBe('10400.00');                                                 // 5,000 + 20,000 − 500 change − 14,100 paid out at the exchange
    expect(seen.foreign).toEqual([{ currency: 'USD', payments: 1, exchanges: 1, expected: { amount: '150.00', currency: 'USD' } }]);
    expect(seen.cash).toMatchObject({ changeGiven: { amount: '500.00' }, exchanged: { amount: '14100.00' } });

    // 5. the close counts each currency; a difference in dollars needs a note at the review like one in rupees
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk, { counted: '10400' }), 422, 'COUNT_MISSING');
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk, { counted: '10400', foreign: [{ currency: 'USD', counted: '140' }, { currency: 'USD', counted: '140' }] }), 422, 'COUNT_INVALID');
    const closed = await ok(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk, { counted: '10400', foreign: [{ currency: 'USD', counted: '140' }] }));
    expect(closed).toMatchObject({ status: 'CLOSED', variance: { amount: '0.00' }, foreign: [{ currency: 'USD', expected: { amount: '150.00' }, counted: { amount: '140.00' }, variance: { amount: '-10.00' } }] });
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/exchanges`), desk, { currency: 'USD', amount: '5', rateId: r282.id, customer: 'Late guest' }), 409, 'SESSION_NOT_OPEN');
    await code(call('POST', u(w, `cashier/sessions/${sess.id}/review`), O, {}), 422, 'NOTE_REQUIRED');
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/review`), O, { note: 'Ten dollars short: guest given change twice, recovered tomorrow' }));

    // 6. the dollars cancelled after the close: the dollar count and the change both come out, and the drawer goes back to its reviewer
    await ok(call('POST', u(w, `payments/${p1.payment.id}/void`), K.k.OM, { reason: 'Taken on the wrong booking' }));       // the owner, with the second factor
    const after = await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O));
    expect(after).toMatchObject({ status: 'CLOSED', expected: { amount: '10900.00' }, variance: { amount: '-500.00' }, foreign: [{ currency: 'USD', expected: { amount: '50.00' }, counted: { amount: '140.00' }, variance: { amount: '90.00' } }] });
  });
});
