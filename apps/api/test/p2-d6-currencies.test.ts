import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Money } from '@hos/domain-types';
import { p1Kit } from './p1-kit.js';

// Phase 2 D6 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the currencies a branch accepts, with a daily exchange rate set by a person who holds
// fx.rate_set, and prices shown in the guest's currency at that rate: on a quote, on the booking (which keeps the rate the guest was told), on a quotation
// and on the guest's page. Every amount is kept and billed in the branch's own currency.
const K = p1Kit('d6fx');
const { call, ok, code, key, hotel, u, guest, staff, detail, OPEN } = K;
beforeAll(K.setup); afterAll(K.teardown);
const usd = (pkr: string, rate: string) => Money.parse(pkr, 'PKR').atRate('USD', rate).toDecimalString();

describe('currencies', () => {
  it('a branch lists the currencies it takes, sets a rate each day, and shows quotes, bookings and quotations in the guest’s currency', async () => {
    const w = await hotel(), w2 = await hotel();
    const O = K.k.O;
    const acc = await staff(w, 'accountant'), desk = await staff(w, 'front_desk_agent'), mgr = await staff(w, 'property_admin');

    // 1. the list: the branch's own currency, and none accepted yet
    let list = await ok(call('GET', u(w, 'currencies'), desk));
    expect(list).toMatchObject({ base: 'PKR', businessDate: OPEN, items: [] });
    expect(list.canAdd).toContain('USD'); expect(list.canAdd).not.toContain('PKR');
    // the currencies taken are part of the prices: whoever manages rates adds them (the branch manager too); the accountant sets the day's rate only
    const add = (b: Record<string, unknown>, h = mgr) => call('POST', u(w, 'currencies'), h, b);
    await code(add({ currency: 'USD', rateSource: 'State Bank of Pakistan' }, desk), 403, 'PERMISSION_DENIED');
    await code(add({ currency: 'USD', rateSource: 'State Bank of Pakistan' }, acc), 403, 'PERMISSION_DENIED');
    await code(add({ currency: 'PKR', rateSource: 'Ours' }), 422, 'BASE_CURRENCY');
    await code(add({ currency: 'XYZ', rateSource: 'Nowhere' }), 422, 'UNSUPPORTED_CURRENCY');
    await code(add({ currency: 'usd', rateSource: 'State Bank of Pakistan' }), 400, 'VALIDATION_FAILED');
    expect(await ok(add({ currency: 'USD', rateSource: 'State Bank of Pakistan, interbank selling' }), 201)).toMatchObject({ currency: 'USD', status: 'ACTIVE', today: null });
    await code(add({ currency: 'USD', rateSource: 'Again' }), 409, 'CURRENCY_EXISTS');

    // 2. no rate today yet: a quote in dollars says so; a currency not taken is refused
    const quote = (extra: Record<string, unknown> = {}, h = desk) => call('POST', u(w, 'quotes'), h, { arrival: '2026-11-10', departure: '2026-11-12', adults: 2, channel: 'PHONE', ...extra });
    await code(quote({ currency: 'USD' }), 422, 'NO_RATE_TODAY');
    await code(quote({ currency: 'GBP' }), 422, 'CURRENCY_NOT_ACCEPTED');

    // 3. the day's rate: only a person with the right sets it; a second rate the same day needs a reason, and the latest counts
    const rate = (b: Record<string, unknown>, h = acc, c = 'USD') => call('POST', u(w, `currencies/${c}/rates`), h, b);
    await code(rate({ rate: '278.50' }, desk), 403, 'PERMISSION_DENIED');
    await code(rate({ rate: '0' }), 400, 'VALIDATION_FAILED');
    await code(rate({ rate: '278.1234567' }), 400, 'VALIDATION_FAILED');
    expect(await ok(rate({ rate: '278.50' }), 201)).toMatchObject({ currency: 'USD', rate: '278.5', date: OPEN, source: 'State Bank of Pakistan, interbank selling', reason: null });
    await code(rate({ rate: '280' }), 422, 'REASON_REQUIRED');
    await ok(rate({ rate: '280', reason: 'Interbank moved at noon' }), 201);
    list = await ok(call('GET', u(w, 'currencies'), desk));
    expect(list.items).toEqual([expect.objectContaining({ currency: 'USD', rateSource: 'State Bank of Pakistan, interbank selling', today: expect.objectContaining({ rate: '280', times: 2, reason: 'Interbank moved at noon', setBy: { id: expect.any(String), name: expect.stringContaining('accountant') } }) })]);
    const hist = (await ok(call('GET', u(w, 'currencies/USD/rates?days=7'), desk))).items;
    expect(hist.map((h: any) => h.rate)).toEqual(['280', '278.5']);

    // 4. a quote in dollars: the rate, and each option's totals in dollars; the price itself stays in rupees
    const q = await ok(quote({ currency: 'USD' }));
    expect(q.fx).toMatchObject({ currency: 'USD', rate: '280', date: OPEN, source: 'State Bank of Pakistan, interbank selling' });
    const bar = q.options.find((o: any) => o.plan.code === 'BAR');
    expect(bar.totalExTax).toEqual({ amount: '24000.00', currency: 'PKR' });
    expect(bar.inCurrency).toEqual({ currency: 'USD', rate: '280', base: 'PKR', date: OPEN, source: 'State Bank of Pakistan, interbank selling',
      totalExTax: '85.71', taxTotal: usd(bar.taxTotal.amount, '280'), totalIncTax: usd(bar.totalIncTax.amount, '280'), depositDue: usd(bar.depositDue.amount, '280') });
    const plain = await ok(quote({ currency: 'PKR' }));
    expect(plain.fx).toBeNull(); expect(plain.options[0].inCurrency).toBeUndefined();

    // 5. booked from that quote: the booking keeps the rate the guest was told, even after the day's rate changes
    const b = await ok(call('POST', u(w, 'reservations'), desk, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: bar.quoteToken }] }, key()), 201);
    expect((await detail(w, b.id)).guestCurrency).toMatchObject({ currency: 'USD', rate: '280', base: 'PKR', date: OPEN, totalExTax: '85.71' });
    await ok(rate({ rate: '300', reason: 'Correction from the bank' }), 201);
    expect((await detail(w, b.id)).guestCurrency.rate).toBe('280');
    const token = (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token;
    const page = await ok(call('GET', `/v1/guest/booking/${token}`));
    expect(page.pricing.inCurrency).toMatchObject({ currency: 'USD', rate: '280', total: usd(page.pricing.total.amount, '280') });
    // the desk can show an existing booking in another currency at today's rate, or in rupees again
    expect((await ok(call('POST', u(w, `reservations/${b.id}/guest-currency`), desk, { currency: 'USD' }))).guestCurrency).toMatchObject({ currency: 'USD', rate: '300' });
    expect((await ok(call('POST', u(w, `reservations/${b.id}/guest-currency`), desk, { currency: null }))).guestCurrency).toBeNull();
    expect((await detail(w, b.id)).guestCurrency).toBeNull();
    await code(call('POST', u(w, `reservations/${b.id}/guest-currency`), desk, { currency: 'GBP' }), 422, 'CURRENCY_NOT_ACCEPTED');

    // 6. a quotation in dollars shows its total in dollars at the day's rate, says the bill is in rupees, and the booking made from it keeps that rate
    const qt = await ok(call('POST', u(w, 'quotations'), O, { customerName: 'Mr Smith', phone: '0300 1112223', validUntil: '2026-11-20', currency: 'USD', discount: { kind: 'NONE' },
      lines: [{ roomTypeId: w.rt, rooms: 1, arrival: '2026-11-10', departure: '2026-11-12', adults: 2, discount: { kind: 'NONE' } }] }), 201);
    expect(qt.pricing.fx).toMatchObject({ currency: 'USD', rate: '300', date: OPEN, total: Money.ofMinor(BigInt(qt.pricing.total), 'PKR').atRate('USD', '300').toDecimalString() });
    const html = (await call('GET', u(w, `quotations/${qt.id}/page`), O)).body;
    expect(html).toContain('In USD, about'); expect(html).toContain('At 300 PKR to 1 USD'); expect(html).toContain('Prices are charged in PKR');
    // sent later, it goes at the rate of the day it is sent; the booking made from it keeps the rate that was sent, whatever today's rate is by then
    await ok(rate({ rate: '305', reason: 'Afternoon rate' }), 201);
    await ok(call('POST', u(w, `quotations/${qt.id}/link`), O, {}));
    expect((await ok(call('GET', u(w, `quotations/${qt.id}`), O))).pricing.fx).toMatchObject({ currency: 'USD', rate: '305' });
    expect((await call('GET', u(w, `quotations/${qt.id}/page`), O)).body).toContain('At 305 PKR to 1 USD');
    await ok(rate({ rate: '310', reason: 'Evening rate' }), 201);
    await ok(call('POST', u(w, `quotations/${qt.id}/mark`), O, { status: 'ACCEPTED' }));
    const made = await ok(call('POST', u(w, `quotations/${qt.id}/convert`), O, {}));
    expect((await detail(w, made.bookings[0].id)).guestCurrency).toMatchObject({ currency: 'USD', rate: '305' });
    expect((await ok(call('GET', u(w, `quotations/${qt.id}`), O))).pricing.fx).toMatchObject({ currency: 'USD', rate: '305' });

    // 7. switched off: not offered, no rate can be set; switched back on
    const v = (await ok(call('GET', u(w, 'currencies'), O))).items[0].version;
    await code(call('PATCH', u(w, 'currencies/USD'), desk, { status: 'OFF', version: v }), 403, 'PERMISSION_DENIED');
    expect((await ok(call('PATCH', u(w, 'currencies/USD'), O, { status: 'OFF', version: v }))).status).toBe('OFF');
    await code(call('PATCH', u(w, 'currencies/USD'), O, { status: 'ACTIVE', version: v }), 409, 'STALE');
    await code(quote({ currency: 'USD' }), 422, 'CURRENCY_NOT_ACCEPTED');
    await code(rate({ rate: '301', reason: 'While off' }), 409, 'CURRENCY_OFF');
    expect((await ok(call('PATCH', u(w, 'currencies/USD'), O, { status: 'ACTIVE', rateSource: 'Open market', version: v + 1 }))).rateSource).toBe('Open market');
    expect((await ok(quote({ currency: 'USD' }))).fx.rate).toBe('310');

    // 8. the other branch has its own list
    expect((await ok(call('GET', u(w2, 'currencies'), O))).items).toEqual([]);
    await code(call('POST', u(w2, 'currencies/USD/rates'), O, { rate: '280' }), 404, 'NOT_FOUND');
  });
});
