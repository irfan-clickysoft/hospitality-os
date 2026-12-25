import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { MailService } from '../src/mail/mail.service.js';
import { PAYMENT_PROVIDERS, type PaymentProviders } from '../src/online-payments/provider.js';
import { RevenueProtectScheduler } from '../src/revenue-protect/followup.service.js';
import { FakeGateway, KEY } from './fake-gateway.js';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

/**
 * Revenue Protect's follow-up reminders that go by email by themselves: only to a guest with an address whose payment link is still open,
 * never closer to the last message than the branch's gap, never twice; everything else waits for the desk.
 */
const MIN = 60_000;
const T0 = Date.parse('2026-11-01T05:00:00Z');
const env = { PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL, MAIL_FROM: process.env.MAIL_FROM };
let app: NestFastifyApplication, h: Hotel, n = 0;
let mails: Array<{ to: string; subject: string; text: string }> = [];

const rp = (tail: string) => h.u(`revenue-protect/${tail}`);
const guest = async (email?: string) => (await h.ok(h.call('POST', '/v1/guests', { fullName: `Mail Guest ${++n}`, phone: `0302${String(1000000 + n)}`, nationality: 'PK', ...(email ? { email } : {}) }))).id as string;
/** A booking whose guest has been sent the payment link at the given time. */
const linked = async (email: string | undefined, toldAt: number) => {
  testClock.set(T0); const b = await h.book({ guestId: await guest(email) });
  const q = await h.ok(h.call('POST', h.u(`reservations/${b.id}/online-payments`), {}));
  testClock.set(toldAt); await h.ok(h.call('POST', h.u(`online-payments/${q.id}/told`), { how: 'WHATSAPP' }));
  return b;
};
const tasks = async (id: string) => ((await h.ok(h.call('GET', rp(`bookings/${id}`)))).tasks as Array<{ stepKey: string; status: string; doneHow: string | null }>).map((t) => `${t.stepKey}:${t.status}${t.doneHow ? `:${t.doneHow}` : ''}`);
const round = async (at: number) => { testClock.set(at); return app.get(RevenueProtectScheduler).round(); };

beforeAll(async () => {
  process.env.PUBLIC_BASE_URL = 'https://stay.test'; process.env.MAIL_FROM = 'desk@hotel.test';
  app = await createTestApp(); const T = await provision(app, 'rvp-mail');
  testClock.set(T0);
  h = await hotel(app, T, { std: 20, depositNights: 1 });
  app.get(MailService).transport = { send: async (m) => { mails.push(m); return { id: `m-${++n}` }; } };
  app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = new FakeGateway();
  const acct = (await h.ok(h.call('POST', '/v1/payment-accounts', { kind: 'GATEWAY', name: 'PayFast', propertyId: h.pid }, h.OM))).id;
  await h.ok(h.call('PUT', `/v1/payment-accounts/${acct}/gateway`, { environment: 'SANDBOX', merchantId: 'M-1', securedKey: KEY }, h.OM));
});
afterAll(async () => { testClock.reset(); for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } await app.close(); });

describe('follow-up reminders by email', () => {
  it('go by themselves only to a guest with an address and an open link, outside the gap, once; the rest wait for the desk', async () => {
    // steps count from when the guest was sent the link: told at 10:05, the first reminder is due at 11:05
    const ali = await linked('ali@guest.test', T0 + 5 * MIN);
    const none = await linked(undefined, T0 + 5 * MIN);                 // no email address
    const gone = await linked('omar@guest.test', T0 + 5 * MIN);         // the link is withdrawn below
    const req = (await adminDb.selectFrom('online_payment_request').select('id').where('reservation_id', '=', gone.id).executeTakeFirstOrThrow()).id;
    testClock.set(T0 + 30 * MIN); await h.ok(h.call('POST', h.u(`online-payments/${req}/cancel`)));
    testClock.set(T0 + 30 * MIN);
    await h.ok(h.call('PUT', rp('settings'), { followUp: { active: true, autoEmail: true, minGapMinutes: 90, highValueMinor: '10000000', extendedStayNights: 7, peak: [], workflows: {} } }, h.OM));

    expect(await round(T0 + 64 * MIN)).toMatchObject({ planned: 0, emailed: 0 });   // not due yet
    expect(await round(T0 + 66 * MIN)).toMatchObject({ planned: 3, emailed: 0 });   // due, but the guests were written to 61 minutes ago: the gap is 90
    expect(await tasks(ali.id)).toEqual(['remind-1:OPEN']);
    expect(mails).toEqual([]);

    expect((await round(T0 + 96 * MIN)).emailed).toBe(1);             // the gap has passed: only Ali, who has an address and an open link
    expect(mails.map((m) => m.to)).toEqual(['ali@guest.test']);
    expect(mails[0]!.text).toContain('https://stay.test/');
    expect(await tasks(ali.id)).toEqual(['remind-1:DONE:EMAIL']);
    expect(await tasks(none.id)).toEqual(['remind-1:OPEN']);            // no address: for the desk
    expect(await tasks(gone.id)).toEqual(['remind-1:OPEN']);            // no open link: for the desk, never chased by email

    expect((await round(T0 + 100 * MIN)).emailed).toBe(0);            // never twice
    expect(mails).toHaveLength(1);
  });
});
