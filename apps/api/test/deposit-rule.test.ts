import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { withTenant } from '@hos/db';
import { MailService } from '../src/mail/mail.service.js';
import { PAYMENT_PROVIDERS, type PaymentProviders } from '../src/online-payments/provider.js';
import { OnlinePaymentScheduler } from '../src/online-payments/scheduler.js';
import { FakeGateway, KEY, message } from './fake-gateway.js';
import { addUser, adminDb, appDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, OPEN, type Hotel } from './hotel.js';

const MIN = 60_000, HOUR = 60 * MIN;
let app: NestFastifyApplication, gw: FakeGateway, T: Awaited<ReturnType<typeof provision>>, h: Hotel, start = 0, n = 0;
let mails: Array<{ to: string; subject: string; text: string }> = [], mailBroken = false;
const env = { MAIL_FROM: process.env.MAIL_FROM, PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL };
const RULE = { active: true, sources: ['PHONE', 'WHATSAPP'], email: true, remindHours: 6 };
const save = (r: object = {}, who = h.O) => h.call('PUT', h.u('online-payments/rule'), { ...RULE, ...r }, who);
/** The background job, so many minutes after the start of the test. */
const at = async (min: number) => { testClock.set(start + min * MIN); await app.get(OnlinePaymentScheduler).round(); };
const guest = async (email?: string) => (await h.ok(h.call('POST', '/v1/guests', { fullName: `Guest ${++n}`, phone: `0301${String(1000000 + n)}`, nationality: 'PK', ...(email ? { email } : {}) }))).id as string;
const online = (id: string) => h.ok(h.call('GET', h.u(`reservations/${id}/online-payments`)));
const last = async (id: string) => (await online(id)).items[0];
const inbox = async (who = h.O) => ((await h.ok(h.call('GET', h.u('inbox'), undefined, who))).items as any[]).filter((i) => i.kind.startsWith('DEPOSIT_TO_')).map((i) => [i.kind, i.reservationId]);
const book = async (o: { email?: string; source?: string; arrival?: string; departure?: string; body?: Record<string, unknown> } = {}) => h.book({ guestId: await guest(o.email), arrival: o.arrival, departure: o.departure, body: { ...(o.source ? { source: o.source } : {}), ...(o.source?.startsWith('OTA') ? { externalRef: `REF-${++n}` } : {}), ...o.body } });
const pay = (id: string, body: object) => h.call('POST', h.u(`reservations/${id}/payments`), body, { ...h.O, 'idempotency-key': `rule-${++n}-${Date.now()}` });

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = 'https://stay.test'; process.env.MAIL_FROM = 'desk@hotel.test';
  app = await createTestApp(); T = await provision(app, 'rule'); h = await hotel(app, T, { std: 40, depositNights: 1 });
  app.get(MailService).transport = { send: async (m) => { if (mailBroken || m.to.startsWith('bounce')) throw new Error('Mailbox does not exist'); mails.push(m); return { id: `m-${++n}-${Date.now()}` }; } };
  const acct = (await h.ok(h.call('POST', '/v1/payment-accounts', { kind: 'GATEWAY', name: 'PayFast', propertyId: h.pid }, h.OM))).id;
  await h.ok(h.call('PUT', `/v1/payment-accounts/${acct}/gateway`, { environment: 'SANDBOX', merchantId: 'M-1', securedKey: KEY }, h.OM));
  await h.openCash();
});
beforeEach(async () => {
  gw = new FakeGateway(); app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = gw; mails = []; mailBroken = false; process.env.MAIL_FROM = 'desk@hotel.test';
  // earlier tests' bookings are out of the way, and the branch starts without a rule
  await adminDb.updateTable('reservation').set({ at_risk: false }).where('property_id', '=', h.pid).execute();
  await adminDb.updateTable('online_payment_request').set({ status: 'CANCELLED', waiting_for: null }).where('property_id', '=', h.pid).where('status', '=', 'OPEN').execute();
  await adminDb.deleteFrom('online_deposit_rule').where('property_id', '=', h.pid).execute();
  start = Date.now(); testClock.set(start);
});
afterAll(async () => { testClock.reset(); for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } await app.close(); });

describe('the branch’s rule', () => {
  it('is off until a manager switches it on, and cannot be switched on where online payment does not work', async () => {
    expect(await h.ok(h.call('GET', h.u('online-payments/rule')))).toEqual({ available: true, why: null, via: 'PayFast', canEmail: true, rule: null });
    const b = await book({ email: 'ali@guest.test' }); await at(30); expect((await online(b.id)).items).toEqual([]); expect(mails).toEqual([]);
    gw.ready = false; expect(await h.refused(save(), 409, 'ONLINE_PAYMENT_UNAVAILABLE')).toMatchObject({ why: 'NOT_BUILT' });
    expect(await h.ok(h.call('GET', h.u('online-payments/rule')))).toMatchObject({ available: false, why: 'NOT_BUILT', rule: null });
    gw.ready = true; expect((await h.ok(save())).rule).toEqual({ active: true, sources: ['PHONE', 'WHATSAPP'], email: true, remindHours: 6 });
    gw.ready = false; expect((await h.ok(save({ active: false }))).rule.active).toBe(false);                       // switching it off always works
  });
  it('needs the right to manage the branch, a source that makes sense, and somebody who has read the terms of a booking site', async () => {
    const desk = await addUser(T.tenantId, 'desk@rule.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', h.pid);
    expect((await save({}, as(T.tenantId, desk))).statusCode).toBe(403);
    for (const bad of [{ sources: [] }, { sources: ['WALK_IN'] }, { sources: ['CORPORATE'] }, { remindHours: 0 }, { remindHours: 100 }]) expect((await save(bad)).statusCode, JSON.stringify(bad)).toBe(400);
    await h.refused(save({ sources: ['PHONE', 'OTA_BOOKING_COM'] }), 422, 'OTA_TERMS_UNREAD');
    await h.ok(save({ sources: ['PHONE', 'OTA_BOOKING_COM'], otaTermsRead: true })); await h.ok(save({ sources: ['PHONE', 'OTA_BOOKING_COM'], remindHours: null }));      // said once is enough
    await h.refused(save({ sources: ['PHONE', 'OTA_BOOKING_COM', 'OTA_AGODA'] }), 422, 'OTA_TERMS_UNREAD');
    await h.ok(save({ active: false, sources: ['PHONE', 'OTA_BOOKING_COM'] })); await h.refused(save({ sources: ['PHONE', 'OTA_BOOKING_COM'] }), 422, 'OTA_TERMS_UNREAD');
    const trail = await adminDb.selectFrom('audit_log').select(['actor_id', 'after']).where('tenant_id', '=', T.tenantId).where('action', '=', 'online_deposit_rule.save').execute();
    expect(trail.some((x) => x.actor_id === T.ownerUserId && (x.after as any).otaTermsRead === true)).toBe(true);
  });
});

describe('asking by itself', () => {
  it('asks once, some minutes after the booking, for what it needs until its own deadline; a guest without an email waits for the desk', async () => {
    await h.ok(save()); const b = await book(); expect((await online(b.id))).toMatchObject({ soon: true, canAsk: true, items: [] });
    await at(5); expect((await online(b.id)).items).toEqual([]);
    await at(11); const q = await last(b.id); const deadline = (await h.ok(h.call('GET', h.u(`reservations/${b.id}`)))).guarantee.deadline;
    expect(q).toMatchObject({ status: 'OPEN', automatic: true, askedBy: null, amount: { amount: '10000.00' }, expiresAt: deadline, waitingFor: 'SEND', toldAt: null }); expect((await online(b.id)).soon).toBe(false);
    expect(new Date(q.expiresAt).getTime() - new Date(q.remindAt).getTime()).toBe(6 * HOUR);
    expect(await inbox()).toEqual([['DEPOSIT_TO_SEND', b.id]]);
    await at(16); await at(21); expect((await online(b.id)).items).toHaveLength(1); expect(mails).toEqual([]);
    const trail = await adminDb.selectFrom('audit_log').select(['actor_type', 'after']).where('resource_id', '=', b.id).where('action', '=', 'online_payment.request').executeTakeFirstOrThrow();
    expect(trail).toMatchObject({ actor_type: 'SYSTEM', after: { automatic: true } });
    // the desk sends it on WhatsApp: the inbox is clear, and saying so twice changes nothing
    const told = (reminder = false) => h.call('POST', h.u(`online-payments/${q.id}/told`), { how: 'WHATSAPP', reminder });
    await h.ok(told()); await h.ok(told()); expect(await inbox()).toEqual([]);
    expect(await last(b.id)).toMatchObject({ toldHow: 'WHATSAPP', toldBy: expect.any(String), remindedAt: null, waitingFor: null });
  });
  it('writes to a guest who has an email address, once, with the link that leads to their payment', async () => {
    await h.ok(save()); const b = await book({ email: 'Sana@Guest.test' }); await at(11);
    expect(mails).toHaveLength(1); expect(mails[0]).toMatchObject({ to: 'sana@guest.test', subject: expect.stringContaining(b.no) });
    const { token } = await h.ok(h.call('GET', h.u(`reservations/${b.id}/guest-link`)));
    expect(mails[0]!.text).toContain('PKR 10,000'); expect(mails[0]!.text).toContain(`https://stay.test/#/b/${token}`); expect(mails[0]!.text).not.toContain('{{');
    expect(await last(b.id)).toMatchObject({ toldHow: 'EMAIL', toldBy: null, waitingFor: null }); expect(await inbox()).toEqual([]);
    await at(16); expect(mails).toHaveLength(1);
    // and it is paid like any other: the deposit is on the bill and the booking is guaranteed
    await h.ok(app.inject({ method: 'POST', url: `/v1/guest/booking/${token}/online-payment` })); const { ref } = await last(b.id);
    expect((await app.inject({ method: 'POST', url: '/v1/hooks/payfast', payload: message(ref) })).statusCode).toBe(200);
    expect((await h.ok(h.call('GET', h.u(`reservations/${b.id}`)))).guarantee).toMatchObject({ atRisk: false, type: 'DEPOSIT' });
    await at(20 * 60); expect(mails).toHaveLength(1);                                                              // nobody is reminded of what they paid
  });
  it('a mail that fails, or no mail at all, or a branch that wants to see each message first: a person takes over, and the mail is not tried again', async () => {
    await h.ok(save()); const bounced = await book({ email: 'bounce@guest.test' }), typo = await book({ email: 'ok@guest.test' });
    await adminDb.updateTable('guest').set({ email: 'not an address' }).where('email', '=', 'ok@guest.test').execute();
    await at(11); expect((await inbox()).map((x) => x[1]).sort()).toEqual([bounced.id, typo.id].sort());
    const tries = () => adminDb.selectFrom('email_message').select('status').where('ref_id', 'in', [bounced.id, typo.id]).execute();
    expect(await tries()).toEqual([{ status: 'FAILED' }]); await at(16); expect(await tries()).toHaveLength(1);
    delete process.env.MAIL_FROM; const off = await book({ email: 'c@guest.test' }); await at(40); expect(await inbox()).toContainEqual(['DEPOSIT_TO_SEND', off.id]);
    process.env.MAIL_FROM = 'desk@hotel.test'; await h.ok(save({ email: false })); const mine = await book({ email: 'd@guest.test' }); await at(80); expect(await inbox()).toContainEqual(['DEPOSIT_TO_SEND', mine.id]);
    expect(mails).toEqual([]);
  });
  it('an email that comes back later: the guest does not know after all, so a person tells them', async () => {
    await h.ok(save()); const b = await book({ email: 'typo@guest.test' }); await at(11); expect(await inbox()).toEqual([]);
    await adminDb.updateTable('email_message').set({ status: 'BOUNCED' }).where('ref_id', '=', b.id).execute(); await at(16);
    expect(await inbox()).toEqual([['DEPOSIT_TO_SEND', b.id]]); await at(21); expect(mails).toHaveLength(1);
    await h.ok(h.call('POST', h.u(`online-payments/${(await last(b.id)).id}/told`), { how: 'WHATSAPP' })); await at(26); expect(await inbox()).toEqual([]); expect((await last(b.id)).toldHow).toBe('WHATSAPP');
    // the desk writes to the right address instead: the old bounce does not bring it back
    const c = await book({ email: 'typo2@guest.test' }); await at(40); await adminDb.updateTable('email_message').set({ status: 'BOUNCED' }).where('ref_id', '=', c.id).execute(); await at(45); expect(await inbox()).toEqual([['DEPOSIT_TO_SEND', c.id]]);
    await h.ok(h.call('POST', h.u('email/guest'), { reservationId: c.id, to: 'right@guest.test', subject: 'Your deposit', text: 'Please pay your deposit online' })); await h.ok(h.call('POST', h.u(`online-payments/${(await last(c.id)).id}/told`), { how: 'EMAIL' }));
    await at(50); expect(await inbox()).toEqual([]); expect(await last(c.id)).toMatchObject({ toldHow: 'EMAIL', toldBy: expect.any(String) });
  });
  it('leaves alone: bookings from before, from other sources, with a payment, of a group, arriving today, or whose request a person withdrew', async () => {
    const before = await book(); await h.ok(save({ sources: ['PHONE'] }));
    const web = await book({ source: 'WEBSITE' }), ota = await book({ source: 'OTA_BOOKING_COM' }), today = await book({ arrival: OPEN, departure: '2026-11-02' }), partly = await book(), transfer = await book(), withdrawn = await book(), group = await book(), yes = await book();
    await h.ok(pay(partly.id, { kind: 'DEPOSIT', method: 'CASH', amount: '2000' }));
    await h.ok(pay(transfer.id, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '10000', reference: 'TRX-1', counterparty: 'HBL' }));          // waits for finance to see it at the bank
    const w = await h.ok(h.call('POST', h.u(`reservations/${withdrawn.id}/online-payments`), {})); await h.ok(h.call('POST', h.u(`online-payments/${w.id}/cancel`)));
    const g = await adminDb.insertInto('reservation_group').values({ tenant_id: T.tenantId, property_id: h.pid, seq: 1, name: 'Wedding', contact_name: 'Omar', cutoff_date: '2026-11-04' } as never).returning('id').executeTakeFirstOrThrow();
    await adminDb.updateTable('reservation').set({ group_id: g.id }).where('id', '=', group.id).execute();
    await at(30); const asked = async (b: { id: string }) => (await online(b.id)).items.filter((x: any) => x.automatic).length;
    for (const [name, b] of Object.entries({ before, web, ota, today, partly, transfer, withdrawn, group })) expect([name, await asked(b)]).toEqual([name, 0]);
    expect(await asked(yes)).toBe(1); expect((await online(web.id)).soon).toBe(false);
    // ticking another source later does not reach back either; the first one keeps going
    testClock.reset(); await h.ok(save({ sources: ['PHONE', 'WEBSITE'] })); const web2 = await book({ source: 'WEBSITE' }), phone2 = await book(); start = Date.now(); await at(11);
    expect([await asked(web), await asked(web2), await asked(phone2)]).toEqual([0, 1, 1]);
  });
  it('does not ask an OTA’s guest until the branch has saved its terms with that OTA in Revenue Protect, even where a manager confirmed reading them', async () => {
    await h.ok(save({ sources: ['PHONE', 'OTA_BOOKING_COM'], otaTermsRead: true }));
    const ota = await book({ source: 'OTA_BOOKING_COM' }), phone = await book();
    await at(30); const asked = async (b: { id: string }) => (await online(b.id)).items.filter((x: any) => x.automatic).length;
    expect([await asked(ota), await asked(phone)]).toEqual([0, 1]);
    expect((await online(ota.id)).soon).toBe(false);
  });
  it('stops when it is switched off or online payment stops working, and does nothing for a business that is suspended', async () => {
    await h.ok(save()); const b = await book({ email: 'e@guest.test' });
    gw.ready = false; await at(11); expect((await online(b.id)).items).toEqual([]); gw.ready = true;
    await adminDb.updateTable('tenant').set({ status: 'SUSPENDED' } as never).where('id', '=', T.tenantId).execute(); await at(16);
    await adminDb.updateTable('tenant').set({ status: 'ACTIVE' } as never).where('id', '=', T.tenantId).execute(); expect((await online(b.id)).items).toEqual([]);
    await h.ok(save({ active: false })); await at(21); expect((await online(b.id)).items).toEqual([]); expect(mails).toEqual([]);
  });
  it('two servers at the same moment ask and write once', async () => {
    await h.ok(save()); const b = await book({ email: 'f@guest.test' }); testClock.set(start + 11 * MIN);
    const other = await createTestApp(); other.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = gw; other.get(MailService).transport = app.get(MailService).transport;
    try { await Promise.all([app, other, app, other].map((a) => a.get(OnlinePaymentScheduler).round())); } finally { await other.close(); }
    expect((await online(b.id)).items).toHaveLength(1); expect(mails).toHaveLength(1);
  });
});

describe('the request follows the booking', () => {
  it('is closed when the deposit is taken at the desk or the booking is cancelled, whoever asked', async () => {
    await h.ok(save()); const paid = await book(), gone = await book(), byHand = await book(); await at(11);
    await adminDb.updateTable('online_payment_request').set({ automatic: false, waiting_for: null }).where('reservation_id', '=', byHand.id).execute();
    await h.ok(pay(paid.id, { kind: 'DEPOSIT', method: 'CASH', amount: '10000' })); for (const x of [gone, byHand]) await h.ok(h.call('POST', h.u(`reservations/${x.id}/cancel`), { reason: 'Changed plans' }));
    expect(await inbox()).toEqual([]);                                                                             // at once, before the job comes round
    await at(16); for (const x of [paid, gone, byHand]) expect((await online(x.id)).items.map((q: any) => q.status)).toEqual(['CANCELLED']);
  });
  it('asks again for the new amount, by the same deadline, when the booking needs another one; what a person asked for is theirs', async () => {
    await h.ok(save()); const b = await book({ email: 'g@guest.test' }), mine = await book(); await h.ok(h.call('POST', h.u(`reservations/${mine.id}/online-payments`), { amount: '5000' })); await at(11);
    const first = await last(b.id); await adminDb.updateTable('reservation').set({ deposit_required_minor: '1200000' }).where('id', 'in', [b.id, mine.id]).execute(); await at(16);
    const items = (await online(b.id)).items; expect(items.map((q: any) => [q.status, q.amount.amount])).toEqual([['OPEN', '12000.00'], ['CANCELLED', '10000.00']]); expect(items[0].expiresAt).toBe(first.expiresAt);
    expect(mails.map((m) => /PKR ([\d,]+)/.exec(m.text)![1])).toEqual(['10,000', '12,000']); await at(21); expect(mails).toHaveLength(2);
    expect((await online(mine.id)).items.map((q: any) => [q.status, q.amount.amount])).toEqual([['OPEN', '5000.00']]);
  });
  it('is not changed under the hands of a guest who is paying', async () => {
    await h.ok(save()); const b = await book({ email: 'h@guest.test' }); await at(11); const { token } = await h.ok(h.call('GET', h.u(`reservations/${b.id}/guest-link`)));
    await h.ok(app.inject({ method: 'POST', url: `/v1/guest/booking/${token}/online-payment` })); await h.ok(pay(b.id, { kind: 'DEPOSIT', method: 'CASH', amount: '4000' }));
    await at(20); expect(await last(b.id)).toMatchObject({ status: 'OPEN', amount: { amount: '10000.00' } });
    await at(80); expect((await online(b.id)).items.map((q: any) => [q.status, q.amount.amount])).toEqual([['OPEN', '6000.00'], ['CANCELLED', '10000.00']]);      // they never finished
  });
});

describe('the reminder', () => {
  const left = (hours: number) => (24 - hours) * 60;                                                            // the test hotel's deadline is 24 hours after booking
  it('goes out once, at the chosen time, the way the guest was reached', async () => {
    await h.ok(save()); const mail = await book({ email: 'i@guest.test' }), wa = await book(); await at(11);
    await h.ok(h.call('POST', h.u(`online-payments/${(await last(wa.id)).id}/told`), { how: 'WHATSAPP' }));
    await at(left(6.2)); expect(mails).toHaveLength(1); expect(await inbox()).toEqual([]);
    await at(left(5.9)); expect(mails).toHaveLength(2); expect(mails[1]).toMatchObject({ to: 'i@guest.test', subject: expect.stringContaining('Reminder') }); expect(mails[1]!.text).toContain('has not reached us yet');
    expect(await last(mail.id)).toMatchObject({ remindedHow: 'EMAIL', waitingFor: null }); expect(await inbox()).toEqual([['DEPOSIT_TO_REMIND', wa.id]]);
    await h.ok(h.call('POST', h.u(`online-payments/${(await last(wa.id)).id}/told`), { how: 'WHATSAPP', reminder: true })); expect(await inbox()).toEqual([]);
    await at(left(3)); await at(left(1)); expect(mails).toHaveLength(2); expect(await inbox()).toEqual([]);
    await at(left(-1)); expect((await last(mail.id)).status).toBe('EXPIRED');
  });
  it('not to a guest who was never told, is paying now, has sent a bank transfer, or has too little time left; and not where the branch wants none', async () => {
    await h.ok(save()); const untold = await book(), paying = await book({ email: 'j@guest.test' }), transfer = await book({ email: 'k@guest.test' }); await at(11); expect(mails).toHaveLength(2);
    testClock.set(start + left(6.1) * MIN); const { token } = await h.ok(h.call('GET', h.u(`reservations/${paying.id}/guest-link`))); await h.ok(app.inject({ method: 'POST', url: `/v1/guest/booking/${token}/online-payment` }));
    await h.ok(pay(transfer.id, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '10000', reference: 'TRX-2', counterparty: 'HBL' }));
    await at(left(5.9)); expect(mails).toHaveLength(2); expect(await inbox()).toEqual([['DEPOSIT_TO_SEND', untold.id]]);
    await h.ok(save({ remindHours: null })); await at(left(3)); expect(mails).toHaveLength(2);
    await h.ok(save()); await at(left(0.3)); expect(mails).toHaveLength(2);
  });
  it('a failed reminder waits for a person and is not mailed again', async () => {
    await h.ok(save()); const b = await book({ email: 'l@guest.test' }); await at(11); mailBroken = true; await at(left(5)); mailBroken = false;
    expect(await inbox()).toEqual([['DEPOSIT_TO_REMIND', b.id]]); await at(left(4)); expect(mails).toHaveLength(1); expect(await inbox()).toHaveLength(1);
  });
});

it('no business sees another’s rule', async () => {
  await h.ok(save()); const O = await provision(app, 'rule-other');
  expect((await h.call('GET', h.u('online-payments/rule'), undefined, as(O.tenantId, O.ownerUserId))).statusCode).toBeGreaterThanOrEqual(403);
  expect(await withTenant(appDb, O.tenantId, (trx) => trx.selectFrom('online_deposit_rule').selectAll().execute())).toEqual([]);
  expect(await withTenant(appDb, T.tenantId, (trx) => trx.selectFrom('online_deposit_rule').select('property_id').execute())).toEqual([{ property_id: h.pid }]);
});
