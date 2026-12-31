import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { expectedEnvironment, findRef, newRef, onlinePaymentLocked, PAYMENT_PROVIDERS, type PaymentProviders } from '../src/online-payments/provider.js';
import { OnlinePaymentScheduler } from '../src/online-payments/scheduler.js';
import { FakeGateway, KEY, message } from './fake-gateway.js';
import { addUser, adminDb, appDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication, gw: FakeGateway;
let T: Awaited<ReturnType<typeof provision>>, O: Record<string, string>, OM: Record<string, string>, pid: string, plan: string, rt: string, acct: string, guestId: string, n = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string> = {}, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: ReturnType<typeof call>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const env = { ...process.env };

/** A booking of two nights at 10,000 that needs a 10,000 deposit and is at risk until it is paid. */
async function booking() {
  const q = await ok(call('POST', `/v1/properties/${pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 }));
  const r = await ok(call('POST', `/v1/properties/${pid}/reservations`, { ...O, 'idempotency-key': `online-${++n}-${Date.now()}` }, { guestId, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }), 201);
  await adminDb.updateTable('reservation').set({ deposit_required_minor: '1000000', at_risk: true, guarantee_deadline: new Date(testClock.now() + 24 * 3_600_000) } as never).where('id', '=', r.id).execute();
  const token = (await ok(call('GET', `/v1/properties/${pid}/reservations/${r.id}/guest-link`, O))).token as string;
  return { id: r.id as string, token };
}
const ask = (id: string, body: object = {}, who = O) => call('POST', `/v1/properties/${pid}/reservations/${id}/online-payments`, who, body);
const list = async (id: string) => ok(call('GET', `/v1/properties/${pid}/reservations/${id}/online-payments`, O));
const guarantee = async (id: string) => (await ok(call('GET', `/v1/properties/${pid}/reservations/${id}`, O))).guarantee;
const bill = async (id: string) => ok(call('GET', `/v1/properties/${pid}/reservations/${id}/folio`, O));
const pay = (token: string) => call('POST', `/v1/guest/booking/${token}/online-payment`);
/** As a gateway sends it: a form, with no session, from its own address. */
const tell = (b: Record<string, string>) => app.inject({ method: 'POST', url: '/v1/hooks/payfast', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://gateway.test' }, payload: new URLSearchParams(b).toString() });
const events = (ref: string) => adminDb.selectFrom('online_payment_event as e').innerJoin('online_payment_request as q', 'q.id', 'e.request_id').select(['e.source', 'e.verified', 'e.state', 'e.payload']).where('q.ref', '=', ref).orderBy('e.received_at').execute();

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = 'https://stay.test';
  app = await createTestApp(); T = await provision(app, 'online'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); pid = T.propertyIds[0];
  rt = (await ok(call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'DLX', name: 'Deluxe', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseOccupancy: 2 }), 201)).id;
  const fl = (await ok(call('POST', `/v1/properties/${pid}/floors`, O, { name: 'Ground' }), 201)).id;
  await ok(call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, floorId: fl, from: 101, to: 140 }), 201);
  await ok(call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' }));
  plan = (await ok(call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT' }), 201)).id;
  await ok(call('PUT', `/v1/properties/${pid}/rate-plans/${plan}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '3000', extraChild: '1500' }] }));
  guestId = (await ok(call('POST', '/v1/guests', O, { fullName: 'Ali Raza', phone: '03001234567', nationality: 'PK' }), 201)).id;
  acct = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'GATEWAY', name: 'PayFast', propertyId: pid }), 201)).id;
});
beforeEach(async () => {
  testClock.reset(); gw = new FakeGateway(); app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = gw;
  await ok(call('PUT', `/v1/payment-accounts/${acct}/gateway`, OM, { environment: 'SANDBOX', merchantId: 'M-1', securedKey: KEY }));
});
afterEach(() => { process.env.NODE_ENV = env.NODE_ENV; delete process.env.HOS_TEST_COPY; delete process.env.ONLINE_PAYMENT_LIVE; });
afterAll(async () => { testClock.reset(); process.env.PUBLIC_BASE_URL = env.PUBLIC_BASE_URL ?? ''; await app.close(); });

describe('the merchant keys', () => {
  it('go in and never come out: not in the answer, not readable in the database, not in the audit trail', async () => {
    const m = await ok(call('GET', `/v1/payment-accounts/${acct}/gateway`, O));
    expect(m).toEqual({ expectedEnvironment: 'SANDBOX', locked: false, callbackUrl: 'https://stay.test/v1/hooks/payfast', merchant: { provider: 'PAYFAST', environment: 'SANDBOX', merchantId: 'M-1', hasKey: true, active: true, ready: true } });
    const row = await adminDb.selectFrom('gateway_merchant').selectAll().where('payment_account_id', '=', acct).executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(KEY);
    const trail = await adminDb.selectFrom('audit_log').selectAll().where('tenant_id', '=', T.tenantId).where('action', '=', 'gateway_merchant.save').execute();
    expect(trail.length).toBeGreaterThan(0); expect(JSON.stringify(trail)).not.toContain(KEY);
  });
  it('can be left out to keep the saved key, but not when the merchant id changes; only managers of accounts may set them, only on a gateway account', async () => {
    await ok(call('PUT', `/v1/payment-accounts/${acct}/gateway`, OM, { environment: 'SANDBOX', merchantId: 'M-1' }));
    expect((await call('PUT', `/v1/payment-accounts/${acct}/gateway`, OM, { environment: 'SANDBOX', merchantId: 'M-2' })).json().code).toBe('KEY_REQUIRED');
    const desk = await addUser(T.tenantId, 'desk1@online.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', pid);
    expect((await call('PUT', `/v1/payment-accounts/${acct}/gateway`, as(T.tenantId, desk, { mfa: true }), { environment: 'SANDBOX', merchantId: 'M-1' })).statusCode).toBe(403);
    const bank = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan' }), 201)).id;
    expect((await call('PUT', `/v1/payment-accounts/${bank}/gateway`, OM, { environment: 'SANDBOX', merchantId: 'M', securedKey: KEY })).json().code).toBe('NOT_A_GATEWAY');
  });
  it('test keys never work on a real business, and live keys never on a test copy', async () => {
    expect(expectedEnvironment({ NODE_ENV: 'production' })).toBe('LIVE');
    expect(expectedEnvironment({ NODE_ENV: 'production', HOS_TEST_COPY: '1' })).toBe('SANDBOX');
    expect(expectedEnvironment({ NODE_ENV: 'production', ONLINE_PAYMENT_SANDBOX: '1' })).toBe('SANDBOX');
    expect(expectedEnvironment({ NODE_ENV: 'production', HOS_TEST_COPY: '0', ONLINE_PAYMENT_SANDBOX: '0' })).toBe('LIVE');
    expect((await call('PUT', `/v1/payment-accounts/${acct}/gateway`, OM, { environment: 'LIVE', merchantId: 'M-1', securedKey: KEY })).json().code).toBe('WRONG_ENVIRONMENT');
    const b = await booking(); const r = await ok(ask(b.id), 201);
    process.env.NODE_ENV = 'production'; process.env.ONLINE_PAYMENT_LIVE = '1';      // the same database, started as the real thing
    expect((await list(b.id)).why).toBe('WRONG_ENVIRONMENT');
    expect((await ask((await booking()).id)).json()).toMatchObject({ code: 'ONLINE_PAYMENT_UNAVAILABLE' });
    expect((await tell(message(r.ref))).statusCode).toBe(503);                      // a test payment does not settle a real booking
    expect((await guarantee(b.id)).atRisk).toBe(true);
  });
  it('a real business is locked until its server opens online payment: no keys are taken, saved ones are not used, and money already under way still arrives', async () => {
    expect(onlinePaymentLocked({ NODE_ENV: 'production' })).toBe(true);
    for (const v of ['', '0', 'true', 'yes']) expect(onlinePaymentLocked({ NODE_ENV: 'production', ONLINE_PAYMENT_LIVE: v })).toBe(true);
    expect(onlinePaymentLocked({ NODE_ENV: 'production', ONLINE_PAYMENT_LIVE: '1' })).toBe(false);
    for (const e of [{}, { NODE_ENV: 'production', ONLINE_PAYMENT_SANDBOX: '1' }, { NODE_ENV: 'production', HOS_TEST_COPY: '1' }]) expect(onlinePaymentLocked(e)).toBe(false);      // a developer's machine, staging, a test copy

    const path = `/v1/payment-accounts/${acct}/gateway`; const live = { environment: 'LIVE', merchantId: 'M-9', securedKey: KEY }; const before = await booking();
    process.env.NODE_ENV = 'production';
    expect(await ok(call('GET', path, OM))).toMatchObject({ expectedEnvironment: 'LIVE', locked: true, merchant: { merchantId: 'M-1' } });
    for (const body of [live, { ...live, environment: 'SANDBOX' }, { ...live, active: false }]) { const r = await call('PUT', path, OM, body); expect([r.statusCode, r.json().code]).toEqual([409, 'NOT_OPEN_YET']); }
    expect((await ok(call('GET', path, OM))).merchant).toMatchObject({ merchantId: 'M-1', environment: 'SANDBOX' });                  // nothing was saved
    expect(await list(before.id)).toMatchObject({ available: false, canAsk: false, why: 'NOT_OPEN_YET' }); expect((await ask(before.id)).json()).toMatchObject({ code: 'ONLINE_PAYMENT_UNAVAILABLE' });

    process.env.ONLINE_PAYMENT_LIVE = '1'; expect(await ok(call('PUT', path, OM, live))).toMatchObject({ locked: false, merchant: { merchantId: 'M-9', environment: 'LIVE' } });
    const paying = await booking(); const r = await ok(ask(paying.id), 201); await ok(pay(paying.token)); const waiting = await booking(); await ok(ask(waiting.id), 201);
    delete process.env.ONLINE_PAYMENT_LIVE;                                          // locked again, with live keys saved, one guest on the payment page and one who has not begun
    expect((await pay(waiting.token)).json().code).toBe('ONLINE_PAYMENT_UNAVAILABLE'); expect((await list(waiting.id)).why).toBe('NOT_OPEN_YET');
    expect((await ok(call('GET', `/v1/guest/booking/${waiting.token}`))).onlinePayment).toBeNull();
    expect((await tell(message(r.ref))).statusCode).toBe(200); expect((await guarantee(paying.id)).atRisk).toBe(false);               // money that was already on its way is never lost
  });
});

describe('a gateway whose connection is not finished', () => {
  it('refuses everything, so no request can be made and no guest is sent to it', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201);
    gw.ready = false; gw.down = true;
    expect(await list(b.id)).toMatchObject({ available: false, why: 'NOT_BUILT' });
    expect((await ask((await booking()).id)).statusCode).toBe(409);
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toBeNull();
    expect((await pay(b.token)).statusCode).toBe(409);
    expect((await tell(message(r.ref))).statusCode).toBe(503);
    expect(await events(r.ref)).toMatchObject([{ source: 'CALLBACK', verified: false, state: null, payload: { order: r.ref } }]);   // yet what it sent is kept, word for word
    expect((await guarantee(b.id)).atRisk).toBe(true);
  });
});

describe('asking for the deposit', () => {
  it('asks for what the booking still needs, by its deadline; one at a time; never more than is owed', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201);
    expect(r).toMatchObject({ amount: { amount: '10000.00', currency: 'PKR' }, status: 'OPEN', review: null }); expect(r.ref).toMatch(/^HOS[0-9A-Z]{17}$/);
    expect(Math.abs(new Date(r.expiresAt).getTime() - (testClock.now() + 24 * 3_600_000))).toBeLessThan(60_000);
    expect((await ask(b.id)).json().code).toBe('ALREADY_OPEN');
    expect((await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/cancel`, O))).status).toBe('CANCELLED');
    expect((await ask(b.id, { amount: '20000.01' })).json().code).toBe('AMOUNT_TOO_LARGE');
    expect((await ask(b.id, { amount: '0' })).json().code).toBe('NOTHING_DUE');
    expect(await ok(ask(b.id, { amount: '5000', expiresInHours: 2 }), 201)).toMatchObject({ amount: { amount: '5000.00' } });
    expect((await list(b.id)).items).toHaveLength(2);
  });
  it('tells the desk what would be asked for before it asks, and who asked', async () => {
    const b = await booking(); const before = await list(b.id);
    expect(before).toMatchObject({ available: true, via: 'PayFast', canAsk: true, canCheck: true, usual: { amount: { amount: '10000.00' }, owed: { amount: '20000.00' } }, items: [] }); expect(before.usual.deadline).not.toBeNull();
    const r = await ok(ask(b.id), 201); const after = await list(b.id);
    expect(after.canAsk).toBe(false); expect(r.amount).toEqual(before.usual.amount); expect(r.expiresAt).toBe(before.usual.deadline); expect(after.items[0].askedBy).toBeTruthy();
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '0', guarantee_deadline: null } as never).where('id', '=', b.id).execute();
    expect((await list(b.id)).usual).toMatchObject({ amount: null, deadline: null });
  });
  it('writes the message for the guest: the amount, the time limit where the hotel is, and their link; only while there is something to pay', async () => {
    const b = await booking(); const compose = () => call('POST', `/v1/properties/${pid}/messages/compose`, O, { event: 'DEPOSIT_REQUEST', reservationId: b.id, origin: 'https://stay.test' });
    expect((await compose()).json().code).toBe('NOT_OPEN');
    const r = await ok(ask(b.id), 201); const { text } = await ok(compose());
    expect(text).toContain('please pay an advance of PKR 10,000.'); expect(text).toContain(`https://stay.test/#/b/${b.token}`); expect(text).not.toContain('{{');
    const at = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Karachi' }).format(new Date(r.expiresAt));
    expect(text).toContain(`Please pay by: ${at} at `);
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/cancel`, O)); expect((await compose()).statusCode).toBe(409);
  });
  it('two people asking at the same moment make one request', async () => {
    const b = await booking(); const r = await Promise.all([ask(b.id), ask(b.id), ask(b.id)]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 409, 409]);
  });
  it('needs the right to take payments, at that branch', async () => {
    const b = await booking(); const hk = await addUser(T.tenantId, 'hk@online.test'); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', pid);
    expect((await ask(b.id, {}, as(T.tenantId, hk))).statusCode).toBe(403);
    expect((await call('POST', `/v1/properties/${T.propertyIds[1]}/reservations/${b.id}/online-payments`, O, {})).statusCode).toBe(404);
  });
});

describe('the guest pays', () => {
  it('from the booking page to a guaranteed booking', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201);
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toMatchObject({ state: 'DUE', via: 'PayFast', zone: 'Asia/Karachi', amount: { amount: '10000.00' }, started: false, lastTryFailed: false });
    const s = await pay(b.token); expect(s.statusCode, s.body).toBe(200);
    expect(s.json()).toEqual({ url: 'https://gateway.test/pay', method: 'POST', fields: { order: r.ref } });
    expect(gw.opened[0]).toMatchObject({ c: { environment: 'SANDBOX', merchantId: 'M-1', securedKey: KEY }, r: { ref: r.ref, amountMinor: 1000000n, currency: 'PKR', notifyUrl: 'https://stay.test/v1/hooks/payfast', returnUrl: 'https://stay.test/v1/guest/pay-return' } });
    expect(JSON.stringify({ ...gw.opened[0]!.r, amountMinor: 0 })).not.toContain(b.token);                    // the gateway never learns the guest's private link
    // coming back proves nothing: it only leads to the booking page
    const cookie = String(s.headers['set-cookie']).split(';')[0]!;
    const form = await app.inject({ method: 'POST', url: '/v1/guest/pay-return', headers: { origin: 'https://gateway.test', 'content-type': 'application/x-www-form-urlencoded' }, payload: 'result=ok' });
    expect([form.statusCode, form.headers.location]).toEqual([303, '/v1/guest/pay-return']);
    const back = await app.inject({ method: 'GET', url: '/v1/guest/pay-return?result=ok', headers: { cookie } });
    expect([back.statusCode, back.headers.location]).toEqual([303, `/#/b/${b.token}`]);
    expect((await call('GET', '/v1/guest/pay-return')).statusCode).toBe(200);
    expect((await guarantee(b.id)).atRisk).toBe(true);
    // the gateway's own message does it
    expect((await tell(message(r.ref, { how: 'card' }))).statusCode).toBe(200);
    expect(await guarantee(b.id)).toMatchObject({ type: 'DEPOSIT', atRisk: false, depositPaid: { amount: '10000.00' } });
    const f = await bill(b.id);
    expect(f.payments).toMatchObject([{ kind: 'DEPOSIT', method: 'CARD_SLIP', status: 'CAPTURED', amount: { amount: '10000.00' }, counterparty: 'PayFast', reference: `PF-${r.ref.slice(-6)}`, account: { name: 'PayFast' }, cashierSessionId: null }]);
    expect(f.payments[0].receiptNo).toMatch(/^RCT-/);
    expect((await list(b.id)).items[0]).toMatchObject({ status: 'PAID', paymentId: f.payments[0].id });
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toBeNull();
    const ev = (await adminDb.selectFrom('outbox_event').select('event_type').where('aggregate_id', 'in', [b.id, f.payments[0].id]).execute()).map((e) => e.event_type);
    expect(ev).toEqual(expect.arrayContaining(['OnlinePaymentRequested', 'PaymentCaptured', 'GuaranteeSecured']));
  });
  it('what was paid online is refunded, never cancelled: not by a manager, not by asking finance, not once it is partly refunded', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await pay(b.token); await tell(message(r.ref));
    const p = (await bill(b.id)).payments[0]; expect(p).toMatchObject({ online: true, status: 'CAPTURED' });
    const at = (path: string) => `/v1/properties/${pid}/payments/${p.id}/${path}`;
    const refused = async (x: ReturnType<typeof call>) => { const y = await x; expect([y.statusCode, y.json().code], y.body).toEqual([409, 'PAID_ONLINE']); };
    expect(await ok(call('GET', at('void-check'), O))).toMatchObject({ can: false, why: 'PAID_ONLINE', reopensBill: false });
    await refused(call('POST', at('void'), OM, { reason: 'Entered by mistake' }));
    await refused(call('POST', at('requests'), O, { kind: 'VOID', reason: 'Entered by mistake' }));
    expect(await guarantee(b.id)).toMatchObject({ atRisk: false, depositPaid: { amount: '10000.00' } });              // still on the bill, still holding the room
    await ok(call('POST', at('refund'), { ...OM, 'idempotency-key': `online-refund-${n}` }, { amount: '4000', reason: 'Shorter stay', counterparty: 'Card of Ali Raza', paymentAccountId: acct }), 201);
    await refused(call('POST', at('void'), OM, { reason: 'Entered by mistake' }));
    // one typed in by the desk against the same gateway account is an ordinary entry, and can be a mistake
    const typed = (await ok(call('POST', `/v1/properties/${pid}/reservations/${b.id}/payments`, { ...O, 'idempotency-key': `online-typed-${n}` }, { kind: 'PAYMENT', method: 'CARD_SLIP', amount: '500', reference: 'RRN900100', approvalCode: 'AB12', paymentAccountId: acct }), 201)).payment;
    expect((await bill(b.id)).payments.find((x: { id: string }) => x.id === typed.id)).toMatchObject({ online: false });
    await ok(call('POST', `/v1/properties/${pid}/payments/${typed.id}/void`, OM, { reason: 'Entered by mistake' }));
  });
  it('a message sent again, or many at the same moment with the gateway asked too, puts the money on the bill once', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token)); const m = message(r.ref);
    gw.status.set(r.ref, { ref: r.ref, state: 'PAID', providerRef: m.txn, amountMinor: 1000000n, currency: 'PKR', instrument: null });
    const all = await Promise.all([tell(m), tell(m), tell(m), call('POST', `/v1/properties/${pid}/online-payments/${r.id}/check`, O)]);
    expect(all.map((x) => x.statusCode)).toEqual([200, 200, 200, 200]);
    expect((await tell(m)).statusCode).toBe(200);
    const f = await bill(b.id); expect(f.payments).toHaveLength(1); expect(f.folio.balance.amount).toBe('-10000.00');
    expect((await list(b.id)).items[0].review).toBeNull();
  });
  it('a failed try leaves the request open to try again', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token));
    expect((await tell(message(r.ref, { result: 'no' }))).statusCode).toBe(200);
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toMatchObject({ lastTryFailed: true });
    await ok(pay(b.token)); expect((await tell(message(r.ref))).statusCode).toBe(200);
    expect((await guarantee(b.id)).atRisk).toBe(false);
  });
  it('is not sent to pay what was meanwhile paid at the desk, or when the time is up, and is told plainly when the gateway is down', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201);
    gw.down = true; expect(await pay(b.token).then((x) => [x.statusCode, x.json().code])).toEqual([502, 'GATEWAY_UNREACHABLE']); gw.down = false;
    await call('POST', `/v1/properties/${pid}/cashier/sessions`, O, { openingFloat: '0' });
    await ok(call('POST', `/v1/properties/${pid}/reservations/${b.id}/payments`, { ...O, 'idempotency-key': `cash-${r.ref}` }, { method: 'CASH', amount: '15000' }), 201);
    expect((await pay(b.token)).json().code).toBe('NOTHING_DUE');
    const c = await booking(); await ok(ask(c.id, { expiresInHours: 1 }), 201); testClock.set(Date.now() + 2 * 3_600_000);
    expect((await pay(c.token)).json().code).toBe('NOT_OPEN');
  });
});

describe('what is not believed', () => {
  it('a forged or altered message, or one about an order we do not know', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token));
    expect((await tell(message(r.ref, {}, 'another-key'))).statusCode).toBe(403);
    expect((await tell({ ...message(r.ref, { amount: '100' }), amount: '1000000' })).statusCode).toBe(403);
    expect((await tell({ ...message(r.ref), sig: '' })).statusCode).toBe(403);
    expect((await tell(message(newRef()))).statusCode).toBe(403);
    expect((await tell({ hello: 'world' })).statusCode).toBe(403);
    // genuine, but about another order: our number is smuggled in beside it
    const other = await booking(); const o = await ok(ask(other.id), 201);
    expect((await tell({ a: r.ref, ...message(o.ref) })).statusCode).toBe(403);
    expect((await guarantee(b.id)).atRisk).toBe(true); expect((await bill(b.id)).payments).toHaveLength(0);
    expect((await events(r.ref)).every((e) => !e.verified)).toBe(true); expect(await events(r.ref)).toHaveLength(4);
  });
  it('another business sees none of it, and what the gateway said cannot be changed', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await tell(message(r.ref, { result: 'no' }));
    const U = await provision(app, 'online2'); const V = as(U.tenantId, U.ownerUserId);
    expect((await call('GET', `/v1/properties/${pid}/reservations/${b.id}/online-payments`, V)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await call('POST', `/v1/properties/${U.propertyIds[0]}/online-payments/${r.id}/cancel`, V)).statusCode).toBe(404);
    expect((await call('GET', `/v1/payment-accounts/${acct}/gateway`, V)).statusCode).toBe(404);
    expect(await appDb.selectFrom('online_payment_request').select('id').execute()).toEqual([]);
    await expect(adminDb.updateTable('online_payment_event').set({ verified: true }).execute()).rejects.toThrow();
  });
  it('finds our order number under any field name', () => { const r = newRef(); expect(findRef({ x: 1, whatever: r })).toBe(r); expect(findRef({ x: `${r}1` })).toBeNull(); expect(findRef('text')).toBeNull(); expect(new Set(Array.from({ length: 200 }, newRef)).size).toBe(200); });
});

describe('money that arrives but does not fit', () => {
  const waiting = async (id: string) => (await ok(call('GET', `/v1/properties/${pid}/online-payments/review`, O))).items.find((x: any) => x.reservationId === id);
  it.each([['WRONG_AMOUNT', { amount: '999900' }], ['WRONG_CURRENCY', { cur: 'USD' }]])('%s: waits for a person, nothing goes on the bill, and the guest is not asked to pay again', async (reason, o) => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token));
    expect((await tell(message(r.ref, o))).statusCode).toBe(200); expect((await tell(message(r.ref, o))).statusCode).toBe(200);
    expect((await bill(b.id)).payments).toHaveLength(0);
    expect(await waiting(b.id)).toMatchObject({ guestName: 'Ali Raza', review: { reason, done: false, items: [{ reason, providerRef: `PF-${r.ref.slice(-6)}` }] } });
    expect((await pay(b.token)).json().code).toBe('BEING_CHECKED');
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toEqual({ state: 'CHECKING' });        // someone who has paid must not be left wondering, or asked again
    const bell = (await ok(call('GET', `/v1/properties/${pid}/inbox`, O))).items.filter((x: any) => x.kind === 'ONLINE_PAYMENT_REVIEW' && x.reservationId === b.id);
    expect(bell).toMatchObject([{ level: 'ACTION', guest: 'Ali Raza', amount: reason === 'WRONG_CURRENCY' ? { amount: '10000.00', currency: 'USD' } : { amount: '9999.00', currency: 'PKR' } }]);
    expect((await list(b.id)).canAsk).toBe(false);
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/cancel`, O));
    expect((await ask(b.id)).json().code).toBe('REVIEW_FIRST');
    const desk = await addUser(T.tenantId, `d-${reason}@online.test`); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', pid);
    expect((await call('POST', `/v1/properties/${pid}/online-payments/${r.id}/reviewed`, as(T.tenantId, desk), { note: 'done' })).statusCode).toBe(403);
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/reviewed`, O, { note: 'Sent back through PayFast' }));
    expect((await ok(call('GET', `/v1/properties/${pid}/inbox`, O))).items.some((x: any) => x.kind === 'ONLINE_PAYMENT_REVIEW' && x.reservationId === b.id)).toBe(false);
    expect((await list(b.id)).items[0].review).toMatchObject({ done: true, note: 'Sent back through PayFast' }); expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toBeNull();
    expect(await waiting(b.id)).toBeUndefined(); expect((await tell(message(r.ref, o))).statusCode).toBe(200); expect(await waiting(b.id)).toBeUndefined();
    await ok(ask(b.id), 201);
  });
  it('a second payment of the same order, and a payment for a cancelled booking', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await tell(message(r.ref)); await tell(message(r.ref, { txn: 'PF-SECOND' })); await tell(message(r.ref, { txn: 'PF-THIRD' }));
    expect((await bill(b.id)).payments).toHaveLength(1);
    expect((await waiting(b.id)).review.items.map((x: any) => [x.reason, x.providerRef])).toEqual([['PAID_TWICE', 'PF-SECOND'], ['PAID_TWICE', 'PF-THIRD']]);
    const c = await booking(); const q = await ok(ask(c.id), 201);
    await adminDb.updateTable('reservation').set({ status: 'CANCELLED' }).where('id', '=', c.id).execute();
    expect((await tell(message(q.ref))).statusCode).toBe(200); expect((await waiting(c.id)).review.reason).toBe('BOOKING_CLOSED');
  });
  it('once a person has looked, the request is finished: later money for it waits for a person, even after they have said what they did', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token));
    await tell(message(r.ref, { txn: 'PF-ODD', amount: '100' }));                                       // does not fit: waits
    await tell(message(r.ref, { txn: 'PF-REAL' }));                                                     // nor does what follows while it waits
    expect((await bill(b.id)).payments).toHaveLength(0);
    await ok(call('POST', `/v1/properties/${pid}/reservations/${b.id}/payments`, { ...O, 'idempotency-key': `hand-${++n}-${Date.now()}` }, { kind: 'DEPOSIT', method: 'WALLET', amount: '10000', reference: 'PF-REAL', paymentAccountId: acct, note: 'Found on PayFast, entered by hand' }), 201);
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/reviewed`, O, { note: 'PF-REAL entered by hand' }));
    expect((await list(b.id)).items[0]).toMatchObject({ status: 'CANCELLED', review: { done: true } });  // the guest is not offered it again
    expect((await ok(call('GET', `/v1/guest/booking/${b.token}`))).onlinePayment).toBeNull();
    expect((await tell(message(r.ref, { txn: 'PF-LATER' }))).statusCode).toBe(200);                     // a new number, the asked amount
    expect((await bill(b.id)).payments.map((x: any) => x.reference)).toEqual(['PF-REAL']);              // nothing more on the bill
    expect((await guarantee(b.id)).depositPaid.amount).toBe('10000.00');
    expect((await waiting(b.id)).review).toMatchObject({ reason: 'PAID_TWICE', done: false });
    expect((await waiting(b.id)).review.items.map((x: any) => x.providerRef)).toContain('PF-LATER');
    // a request already paid keeps its status when its review is closed, and later money still waits
    const c = await booking(); const q = await ok(ask(c.id), 201); await tell(message(q.ref)); await tell(message(q.ref, { txn: 'PF-AGAIN' }));
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${q.id}/reviewed`, O, { note: 'Sent PF-AGAIN back' }));
    expect((await list(c.id)).items[0].status).toBe('PAID');
    await tell(message(q.ref, { txn: 'PF-THIRD' })); expect((await bill(c.id)).payments).toHaveLength(1); expect((await waiting(c.id)).review.done).toBe(false);
  });
  it('a payment begun before the request was cancelled still goes on the bill: the guest has paid', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); await ok(pay(b.token));
    await ok(call('POST', `/v1/properties/${pid}/online-payments/${r.id}/cancel`, O));
    expect((await tell(message(r.ref))).statusCode).toBe(200);
    expect((await list(b.id)).items[0].status).toBe('PAID'); expect((await guarantee(b.id)).atRisk).toBe(false);
  });
});

describe('when the gateway’s message never arrives', () => {
  it('the regular round asks about it, at a slowing pace, and closes requests whose time is up', async () => {
    const start = Date.now(); testClock.set(start);
    const b = await booking(); const r = await ok(ask(b.id, { expiresInHours: 5 }), 201); await ok(pay(b.token));
    const idle = await booking(); const i = await ok(ask(idle.id, { expiresInHours: 5 }), 201);
    const at = async (min: number) => { testClock.set(start + min * 60_000); gw.asked = []; await app.get(OnlinePaymentScheduler).round(); return gw.asked.filter((x) => x === r.ref || x === i.ref); };
    expect(await at(1)).toEqual([]);                                                 // give the message itself a moment
    expect(await at(3)).toEqual([r.ref]); expect(await at(8)).toEqual([]); expect(await at(14)).toEqual([r.ref]);
    expect(await at(280)).toEqual([r.ref]); expect(await at(295)).toEqual([]);       // later on, less often
    expect(await at(301)).toEqual([]); expect((await list(idle.id)).items[0].status).toBe('EXPIRED');
    gw.down = true; expect(await at(400)).toEqual([r.ref]); gw.down = false;        // a gateway that does not answer stops nothing
    gw.status.set(r.ref, { ref: r.ref, state: 'PAID', providerRef: 'PF-LATE', amountMinor: 1000000n, currency: 'PKR', instrument: 'WALLET' });
    expect(await at(500)).toEqual([r.ref]);
    expect((await guarantee(b.id)).atRisk).toBe(false); expect((await bill(b.id)).payments).toMatchObject([{ method: 'WALLET', reference: 'PF-LATE' }]);
    expect(await at(900)).toEqual([]);
  });
  it('the desk can ask at once', async () => {
    const b = await booking(); const r = await ok(ask(b.id), 201); const check = () => call('POST', `/v1/properties/${pid}/online-payments/${r.id}/check`, O);
    expect((await ok(check())).outcome).toBe('UNKNOWN'); expect(gw.asked).toEqual([]);
    await ok(pay(b.token)); gw.down = true; expect((await check()).statusCode).toBe(502); gw.down = false;
    gw.status.set(r.ref, { ref: r.ref, state: 'PENDING' }); expect((await ok(check())).outcome).toBe('PENDING');
    gw.status.set(r.ref, { ref: r.ref, state: 'PAID', providerRef: 'PF-9', amountMinor: 1000000n, currency: 'PKR', instrument: null });
    expect(await ok(check())).toMatchObject({ outcome: 'RECORDED', request: { status: 'PAID' } });
  });
});
