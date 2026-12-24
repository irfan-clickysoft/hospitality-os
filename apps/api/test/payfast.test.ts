import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PAYMENT_PROVIDERS, type CheckoutRequest, type GatewayCredentials, type PaymentProviders } from '../src/online-payments/provider.js';
import { PayFastProvider } from '../src/online-payments/payfast.js';
import { OnlinePaymentScheduler } from '../src/online-payments/scheduler.js';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';

// The key, the order and both hashes are the worked example in PayFast's IPN guide 1.2, sections 6.1 and 6.2: a made-up key, not anyone's.
const C: GatewayCredentials = { environment: 'SANDBOX', merchantId: '102', securedKey: 'jdnkaabcks' };
const TXN = 'ea5fb1f7-7bcd-4d6a-a091-df1960cb6673';
const HASH = 'e8192a7554dd699975adf39619c703a492392edf5e416a61e183866ecdf6a2a2', DATA = 'bc007b11afba73ce39e514f4a6f49b7a567957941fbe7f3a5ebb2aee7070cc22';
const hash = (...p: string[]) => createHash('sha256').update(p.join('|')).digest('hex');
/** A message as in the guide's sample. `amount` is not in the hash. */
const ipn = (basket: string, o: Record<string, string> = {}, key = C.securedKey) => {
  const m: Record<string, string> = { err_code: '000', err_msg: 'SUCCESS', transaction_currency: 'PKR', basket_id: basket, transaction_id: TXN, PaymentName: 'Card', amount: '5', additional_value: '', issuer_name: 'NayaPay', discounted_amount: '0', x_request_id: 'QRVhwXHMFGllbSTg', order_date: '2026-11-26', ...o };
  return { validation_hash: hash(basket, key, C.merchantId, m.err_code!), ...m };
};
const pf = new PayFastProvider(); const read = (m: unknown, c = C) => pf.verifyCallback(c, m);

describe('PayFast’s messages', () => {
  it('are proved with PayFast’s own published example, and read in paisa', async () => {
    expect(await read({ ...ipn('BAS-01'), validation_hash: HASH })).toEqual({ ref: 'BAS-01', state: 'PAID', providerRef: TXN, amountMinor: 500n, currency: 'PKR', instrument: 'CARD' });
    expect(await read({ ...ipn('BAS-01'), validation_hash: HASH.toUpperCase() })).toMatchObject({ state: 'PAID' });
    expect(await read({ ...ipn('BAS-01', { qr_type: 'STATIC', transaction_amount: '5', PaymentName: 'RAAST QR' }), validation_hash: HASH, validation_data: DATA })).toMatchObject({ state: 'PAID', amountMinor: 500n, instrument: 'BANK' });
  });
  it('are read just as well with the fields PayFast’s sandbox really sent after a card payment (24 December 2026), which are not those of the guide', async () => {
    const real = { err_code: '000', err_msg: 'MIGS(PAY) transaction completed.', transaction_id: TXN, basket_id: 'BAS-01', order_date: '2026-12-24', Rdv_Message_Key: '', Response_Key: 'X', PaymentType: '', PaymentName: 'Card', validation_hash: HASH, transaction_amount: '10', merchant_amount: '10.00', discounted_amount: '', issuer_name: '', transaction_currency: 'PKR', BillNumber: '', CustomerId: '', Recurring_txn: 'false', additional_value: '', additional_fee: '' };
    expect(await read(real)).toEqual({ ref: 'BAS-01', state: 'PAID', providerRef: TXN, amountMinor: 1000n, currency: 'PKR', instrument: 'CARD' });
  });
  it('are not believed when signed with another key, for another merchant, about another order or result, or not at all', async () => {
    expect(await read(ipn('BAS-01', {}, 'another-key'))).toBeNull();
    expect(await read(ipn('BAS-01'), { ...C, merchantId: '103' })).toBeNull();
    expect(await read({ ...ipn('BAS-01'), basket_id: 'BAS-02' })).toBeNull();
    expect(await read({ ...ipn('BAS-01', { err_code: '97' }), err_code: '000' })).toBeNull();          // a refusal turned into a payment
    for (const bad of [{ ...ipn('BAS-01'), validation_hash: '' }, { basket_id: 'BAS-01', err_code: '000' }, {}, null, 'text', [], { ...ipn('BAS-01'), validation_hash: [HASH] }]) expect(await read(bad)).toBeNull();
  });
  it('about a printed QR code must have the number and the amount right as well', async () => {
    const qr = { ...ipn('BAS-01', { qr_type: 'STATIC', transaction_amount: '5' }), validation_data: DATA };
    expect(await read({ ...qr, transaction_amount: '5.00' })).toBeNull(); expect(await read({ ...qr, transaction_id: 'x' })).toBeNull(); expect(await read({ ...qr, validation_data: '' })).toBeNull();
  });
  it('say paid only with 000 or 00; a time-out is not called a failure, any code we do not know is', async () => {
    const state = async (err_code: string) => (await read(ipn('BAS-01', { err_code })))!.state;
    expect(await Promise.all(['000', '00', '002', '804', '97', '0', '54', '9000', '12345'].map(state))).toEqual(['PAID', 'PAID', 'PENDING', 'PENDING', 'FAILED', 'FAILED', 'FAILED', 'FAILED', 'FAILED']);
  });
  it.each([['5', 500n], ['10000', 1000000n], ['10000.5', 1000050n], ['10000.05', 1000005n], ['10000.0000', 1000000n], ['5.005', 0n], ['1e4', 0n], ['-5', 0n], ['', 0n]])('amount "%s" is %s paisa', async (amount, minor) => {
    expect(await read(ipn('BAS-01', { amount }))).toMatchObject({ state: 'PAID', amountMinor: minor });
  });
  it('that prove a payment but not all of it are not dropped: they fit no request, so a person looks', async () => {
    expect(await read(ipn('BAS-01', { transaction_id: '' }))).toMatchObject({ state: 'PAID', providerRef: 'no number', amountMinor: 0n });
    expect(await read(ipn('BAS-01', { transaction_currency: '' }))).toMatchObject({ state: 'PAID', providerRef: TXN, amountMinor: 0n, currency: 'PKR' });
    expect(await read(ipn('BAS-01', { amount: '100', transaction_amount: '90' }))).toMatchObject({ amountMinor: 9000n });
    expect(await read(ipn('BAS-01', { amount: '100', discounted_amount: '15.50' }))).toMatchObject({ amountMinor: 8450n });
    expect(await read(ipn('BAS-01', { amount: '100', discounted_amount: '200' }))).toMatchObject({ amountMinor: 0n });
  });
});

const R: CheckoutRequest = { ref: 'HOS0123456789ABCDEFG', amountMinor: 1000000n, currency: 'PKR', description: 'Deposit for booking SBB-1, Sunset & Sons', hotel: 'Sunset & Sons', guest: { name: 'Ali Raza', phone: '923001234567', email: 'ali@example.com' }, notifyUrl: 'https://stay.test/v1/hooks/payfast', returnUrl: 'https://stay.test/v1/guest/pay-return' };
/** PayFast's token service, for the length of a test. */
const tokenService = (answer: () => Response | Promise<Response> = () => Response.json({ MERCHANT_ID: '102', ACCESS_TOKEN: 'tok-1', NAME: 'x', GENERATED_DATE_TIME: 'x' })) => {
  const calls: Array<{ url: string; init: RequestInit; sent: Record<string, string> }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => { calls.push({ url, init, sent: Object.fromEntries(init.body as URLSearchParams) }); return answer(); });
  return calls;
};
afterEach(() => { vi.unstubAllGlobals(); });

describe('opening a payment at PayFast', () => {
  it('gets a token with the key, then has the browser post the same order and amount without it', async () => {
    const calls = tokenService(); const c = await pf.startCheckout(C, R);
    expect(calls).toHaveLength(1); expect(calls[0]!.url).toBe('https://ipguat.apps.net.pk/Ecommerce/api/Transaction/GetAccessToken');
    expect(calls[0]!.sent).toEqual({ MERCHANT_ID: '102', SECURED_KEY: C.securedKey, BASKET_ID: R.ref, TXNAMT: '10000', CURRENCY_CODE: 'PKR' });
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'error' }); expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal); expect((calls[0]!.init.headers as Record<string, string>)['user-agent']).toBeTruthy();
    expect(c).toMatchObject({ url: 'https://ipguat.apps.net.pk/Ecommerce/api/Transaction/PostTransaction', method: 'POST' });
    expect(c.fields).toMatchObject({ MERCHANT_ID: '102', BASKET_ID: R.ref, TXNAMT: '10000', CURRENCY_CODE: 'PKR', TOKEN: 'tok-1', MERCHANT_NAME: 'Sunset & Sons', CUSTOMER_MOBILE_NO: '03001234567', CUSTOMER_EMAIL_ADDRESS: 'ali@example.com', CHECKOUT_URL: R.notifyUrl, SUCCESS_URL: R.returnUrl, FAILURE_URL: R.returnUrl, PROCCODE: '00', TRAN_TYPE: 'ECOMM_PURCHASE' });
    expect(c.fields.ORDER_DATE).toMatch(/^\d{4}-\d\d-\d\d$/); expect(JSON.stringify(c)).not.toContain(C.securedKey);
    // everything the guide calls mandatory (3.3)
    for (const k of ['MERCHANT_ID', 'MERCHANT_NAME', 'TOKEN', 'PROCCODE', 'TXNAMT', 'CUSTOMER_MOBILE_NO', 'CUSTOMER_EMAIL_ADDRESS', 'SIGNATURE', 'VERSION', 'TXNDESC', 'SUCCESS_URL', 'FAILURE_URL', 'BASKET_ID', 'ORDER_DATE', 'CHECKOUT_URL']) expect(c.fields[k], k).toBeTruthy();
  });
  it('live keys go to the live system; paisa are written only where there are any; a foreign or missing phone is left as it is', async () => {
    const calls = tokenService(); const c = await pf.startCheckout({ ...C, environment: 'LIVE' }, { ...R, amountMinor: 1000005n, guest: { name: 'A', phone: '447700900123', email: null } });
    expect(calls[0]!.url).toMatch(/^https:\/\/ipg1\.apps\.net\.pk\//); expect(c.url).toMatch(/^https:\/\/ipg1\.apps\.net\.pk\//);
    expect([calls[0]!.sent.TXNAMT, c.fields.TXNAMT]).toEqual(['10000.05', '10000.05']); expect(c.fields).toMatchObject({ CUSTOMER_MOBILE_NO: '447700900123', CUSTOMER_EMAIL_ADDRESS: '' });
  });
  it('without a token nobody is sent anywhere, and the reason in the log never has the key in it', async () => {
    for (const a of [() => new Response(`<html>no such key ${C.securedKey}</html>`), () => Response.json({ ACCESS_TOKEN: '' }), () => Response.json(null), () => Response.json({ ACCESS_TOKEN: 'x' }, { status: 401 })]) {
      tokenService(a); const e = await pf.startCheckout(C, R).then(() => null, (x: Error) => x); expect(e?.message).toMatch(/^no token \(HTTP \d+\)/); expect(e?.message).not.toContain(C.securedKey);
    }
  });
});

describe('PayFast in the whole system', () => {
  let app: NestFastifyApplication, O: Record<string, string>, pid: string, guestId: string, n = 0;
  const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string> = {}, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
  const ok = async (r: ReturnType<typeof call>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
  /** A booking whose 10,000 deposit was asked for, and whose guest has gone to PayFast to pay it. */
  async function paying() {
    const q = await ok(call('POST', `/v1/properties/${pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 }));
    const r = await ok(call('POST', `/v1/properties/${pid}/reservations`, { ...O, 'idempotency-key': `payfast-${++n}-${Date.now()}` }, { guestId, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }), 201);
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '1000000', at_risk: true, guarantee_deadline: new Date(testClock.now() + 24 * 3_600_000) } as never).where('id', '=', r.id).execute();
    const token = (await ok(call('GET', `/v1/properties/${pid}/reservations/${r.id}/guest-link`, O))).token as string;
    const asked = await ok(call('POST', `/v1/properties/${pid}/reservations/${r.id}/online-payments`, O, {}), 201);
    const sent = await ok(call('POST', `/v1/guest/booking/${token}/online-payment`));
    return { id: r.id as string, token, ref: asked.ref as string, request: asked.id as string, sent };
  }
  const tell = (m: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/hooks/payfast', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-request-id': m.x_request_id ?? '' }, payload: new URLSearchParams(m).toString() });
  const list = async (id: string) => ok(call('GET', `/v1/properties/${pid}/reservations/${id}/online-payments`, O));
  const payments = async (id: string) => (await ok(call('GET', `/v1/properties/${pid}/reservations/${id}/folio`, O))).payments as Array<Record<string, any>>;
  const full = { amount: '10000' };

  beforeAll(async () => {
    process.env.PUBLIC_BASE_URL = 'https://stay.test';
    app = await createTestApp(); const T = await provision(app, 'payfast'); O = as(T.tenantId, T.ownerUserId); const OM = as(T.tenantId, T.ownerUserId, { mfa: true }); pid = T.propertyIds[0];
    const rt = (await ok(call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'DLX', name: 'Deluxe', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseOccupancy: 2 }), 201)).id;
    const fl = (await ok(call('POST', `/v1/properties/${pid}/floors`, O, { name: 'Ground' }), 201)).id;
    await ok(call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, floorId: fl, from: 101, to: 120 }), 201);
    await ok(call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' }));
    const plan = (await ok(call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT' }), 201)).id;
    await ok(call('PUT', `/v1/properties/${pid}/rate-plans/${plan}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '3000', extraChild: '1500' }] }));
    guestId = (await ok(call('POST', '/v1/guests', O, { fullName: 'Ali Raza', phone: '03001234567', nationality: 'PK' }), 201)).id;
    const acct = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'GATEWAY', name: 'PayFast', propertyId: pid }), 201)).id;
    await ok(call('PUT', `/v1/payment-accounts/${acct}/gateway`, OM, { environment: 'SANDBOX', merchantId: C.merchantId, securedKey: C.securedKey }));
  });
  beforeEach(() => { testClock.reset(); tokenService(); });
  afterAll(async () => { testClock.reset(); process.env.PUBLIC_BASE_URL = ''; await app.close(); });

  it('is what a real system uses, and a hotel with keys can ask its guests at once', () => { expect(app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST).toBeInstanceOf(PayFastProvider); });
  it('a card payment: the guest is sent with the right order, PayFast’s message puts the deposit on the bill, and PayFast gets the answer its guide asks for', async () => {
    const b = await paying(); expect(b.sent.fields).toMatchObject({ BASKET_ID: b.ref, TXNAMT: '10000', CHECKOUT_URL: 'https://stay.test/v1/hooks/payfast' }); expect(JSON.stringify(b.sent)).not.toContain(b.token);
    const r = await tell(ipn(b.ref, full)); expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+05:00$/), 'x-request-id': 'QRVhwXHMFGllbSTg', merchant_id: '102', basket_id: b.ref });
    expect((await tell(ipn(b.ref, full))).statusCode).toBe(200);                                       // sent again
    expect(await payments(b.id)).toMatchObject([{ kind: 'DEPOSIT', method: 'CARD_SLIP', status: 'CAPTURED', amount: { amount: '10000.00' }, reference: TXN, counterparty: 'PayFast' }]);
    expect((await list(b.id)).items[0]).toMatchObject({ status: 'PAID', review: null });
    const e = await adminDb.selectFrom('online_payment_event').select('payload').where('request_id', '=', b.request).executeTakeFirstOrThrow(); expect(e.payload).toMatchObject({ x_request_id: 'QRVhwXHMFGllbSTg' });       // for asking PayFast about it later
  });
  it('is heard just the same when the message comes in the address, by GET or with an empty form', async () => {
    const a = await paying(); expect((await app.inject({ method: 'GET', url: `/v1/hooks/payfast?${new URLSearchParams(ipn(a.ref, full))}` })).statusCode).toBe(200); expect((await list(a.id)).items[0].status).toBe('PAID');
    const b = await paying(); expect((await app.inject({ method: 'POST', url: `/v1/hooks/payfast?${new URLSearchParams(ipn(b.ref, full))}` })).statusCode).toBe(200); expect((await list(b.id)).items[0].status).toBe('PAID');
    const c = await paying(); expect((await app.inject({ method: 'GET', url: `/v1/hooks/payfast?${new URLSearchParams(ipn(c.ref, full, 'another-key'))}` })).statusCode).toBe(403); expect((await list(c.id)).items[0].status).toBe('OPEN');
  });
  it('coming back in the browser with PayFast’s own words in the address still proves nothing', async () => {
    const b = await paying(); const back = await app.inject({ method: 'GET', url: `/v1/guest/pay-return?${new URLSearchParams(ipn(b.ref, full))}` });
    expect(back.statusCode).toBe(200); expect(await payments(b.id)).toHaveLength(0);
  });
  it('a refused card leaves it open to try again with the same order; a time-out is not called a failure', async () => {
    const b = await paying(); await tell(ipn(b.ref, { ...full, err_code: '97' })); const page = async () => (await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment;
    expect(await page()).toMatchObject({ state: 'DUE', lastTryFailed: true });
    expect((await ok(call('POST', `/v1/guest/booking/${b.token}/online-payment`))).fields.BASKET_ID).toBe(b.ref);
    await tell(ipn(b.ref, { ...full, err_code: '002' })); expect(await page()).toMatchObject({ started: true, lastTryFailed: false });
    await tell(ipn(b.ref, full)); expect((await list(b.id)).items[0].status).toBe('PAID');
  });
  // PayFast's hash leaves the amount and its own number out, and the guest's browser gets to see it. So someone who paid less could send our server the same message with the full amount in it.
  it('two messages about one order that contradict each other never settle by themselves, whichever comes first', async () => {
    const less = { amount: '1', transaction_id: 'T-REAL' };
    const a = await paying(); await tell(ipn(a.ref, less)); await tell(ipn(a.ref, full)); await tell(ipn(a.ref, { ...full, transaction_id: 'T-REAL' }));
    expect(await payments(a.id)).toHaveLength(0);
    expect((await list(a.id)).items[0].review.items.map((x: any) => [x.reason, x.providerRef, x.amount.amount])).toEqual([['WRONG_AMOUNT', 'T-REAL', '1.00'], ['PAID_TWICE', TXN, '10000.00']]);
    // the false one first: it is on the bill, but the real one is not taken for a repeat, and a person is told
    const b = await paying(); await tell(ipn(b.ref, { ...full, transaction_id: 'T-REAL' })); await tell(ipn(b.ref, less)); await tell(ipn(b.ref, less));
    expect(await payments(b.id)).toHaveLength(1);
    expect((await list(b.id)).items[0].review).toMatchObject({ done: false, items: [{ reason: 'WRONG_AMOUNT', providerRef: 'T-REAL', amount: { amount: '1.00' } }] });
  });
  it('a payment without its amount waits for a person', async () => {
    const b = await paying(); expect((await tell(ipn(b.ref, { amount: '' }))).statusCode).toBe(200);
    expect(await payments(b.id)).toHaveLength(0); expect((await list(b.id)).items[0].review).toMatchObject({ reason: 'WRONG_AMOUNT', items: [{ providerRef: TXN, amount: { amount: '0.00' } }] });
  });
  it('PayFast cannot be asked about a payment, so nobody is offered it and the regular round does not try', async () => {
    const b = await paying(); expect(await list(b.id)).toMatchObject({ available: true, canCheck: false });
    expect((await call('POST', `/v1/properties/${pid}/online-payments/${b.request}/check`, O)).json().code).toBe('CANNOT_ASK');
    testClock.set(testClock.now() + 5 * 60_000); expect(await app.get(OnlinePaymentScheduler).round()).toMatchObject({ checked: 0 });
    expect((await list(b.id)).items[0].lastCheckedAt).toBeNull();
  });
  it('too many messages about one order get a "later", not a "no": PayFast would never send them again after a no', async () => {
    const b = await paying(); const all = await Promise.all(Array.from({ length: 31 }, () => tell(ipn(b.ref, full, 'another-key')))); expect(all.map((x) => x.statusCode).sort().slice(-2)).toEqual([403, 503]);
  });
});
