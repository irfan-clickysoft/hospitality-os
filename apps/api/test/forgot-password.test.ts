import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, createTestApp, provision } from './harness.js';
import { MailService } from '../src/mail/mail.service.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
const SLUG = 'forgotpw';
const PW = 'Correct-Horse-Battery-9';
const mails: Array<{ to: string; subject: string; text: string }> = [];
const J = { 'content-type': 'application/json' };
const call = (url: string, body: unknown, headers: Record<string, string> = J) => app.inject({ method: 'POST', url, headers, payload: body as object });
let from = 0;
// each request comes from its own address, so only the limit under test is met: ten an address, three an account
const forgot = (email: string, tenant = SLUG, remoteAddress = `10.9.0.${++from}`) => app.inject({ method: 'POST', url: '/v1/auth/forgot-password', headers: J, payload: { tenant, email }, remoteAddress });
const settle = async (n: number) => { for (let i = 0; i < 100 && mails.length < n; i++) await new Promise((r) => setTimeout(r, 30)); await new Promise((r) => setTimeout(r, 150)); };
const tokenIn = (text: string) => decodeURIComponent(/\?invite=([^&\s]+)&tenant=forgotpw/.exec(text)![1]!);
let n = 0;
/** An active person with a password, set through a manager's link. */
async function person() {
  const email = `p${++n}@forgot.test`;
  const c = (await app.inject({ method: 'POST', url: '/v1/users', headers: as(T.tenantId, T.ownerUserId, { mfa: true }), payload: { email, fullName: 'Sana Malik' } })).json();
  expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token: c.invite.token, password: PW })).statusCode).toBe(204);
  return { id: c.id as string, email };
}

beforeAll(async () => {
  process.env.MAIL_FROM = 'guestcare@hotel.test'; process.env.PUBLIC_BASE_URL = 'https://stay.hotel.test/';
  app = await createTestApp(); T = await provision(app, SLUG);
  app.get(MailService).transport = { send: async (m) => { mails.push(m); return { id: `forgot-${mails.length}-${Date.now()}` }; } };
});
afterAll(async () => { delete process.env.PUBLIC_BASE_URL; await app.close(); });

describe('forgot password on the sign-in page', () => {
  it('emails a one-time link that sets a new password; the record of the email does not hold the link', async () => {
    const p = await person();
    expect((await forgot(p.email.toUpperCase(), 'ForgotPW')).statusCode).toBe(204);
    await settle(1);
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ to: p.email });
    expect(mails[0]!.text).toContain('https://stay.hotel.test/?invite=');
    const token = tokenIn(mails[0]!.text);
    const kept = await adminDb.selectFrom('email_message').select(['purpose', 'body']).where('tenant_id', '=', T.tenantId).where('to_address', '=', p.email).executeTakeFirstOrThrow();
    expect(kept.purpose).toBe('PASSWORD_RESET');
    expect(kept.body).not.toContain(token.slice(40));
    // asking changed nothing: the old password still signs in
    expect((await call('/v1/auth/login', { tenant: SLUG, email: p.email, password: PW })).statusCode).toBe(200);
    expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token, password: `${PW}-new` })).statusCode).toBe(204);
    expect((await call('/v1/auth/login', { tenant: SLUG, email: p.email, password: PW })).statusCode).toBe(401);
    expect((await call('/v1/auth/login', { tenant: SLUG, email: p.email, password: `${PW}-new` })).statusCode).toBe(200);
    expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token, password: `${PW}-again` })).statusCode).toBe(400);
    const audit = await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('resource_id', '=', p.id).where('action', 'like', 'auth.password_reset%').execute();
    expect(audit.map((a) => a.action).sort()).toEqual(['auth.password_reset', 'auth.password_reset_requested']);
  });

  it('answers the same for an unknown address, an unknown business, an invited person and a disabled one, and sends them nothing', async () => {
    const before = mails.length;
    const invited = (await app.inject({ method: 'POST', url: '/v1/users', headers: as(T.tenantId, T.ownerUserId, { mfa: true }), payload: { email: 'invited@forgot.test', fullName: 'Not Yet' } })).json();
    const off = await person();
    await adminDb.updateTable('staff_user').set({ status: 'DISABLED' }).where('id', '=', off.id).execute();
    for (const r of [forgot('nobody@forgot.test'), forgot('nobody@forgot.test', 'no-such-business'), forgot(invited.email), forgot(off.email)]) { const x = await r; expect(x.statusCode).toBe(204); expect(x.body).toBe(''); }
    await settle(before + 1);
    expect(mails).toHaveLength(before);
  });

  it('using one link closes every other link still open for the person', async () => {
    const p = await person(); const before = mails.length;
    await forgot(p.email); await settle(before + 1); await forgot(p.email); await settle(before + 2);
    const [a, b] = mails.slice(before).map((m) => tokenIn(m.text));
    expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token: b, password: `${PW}-b` })).statusCode).toBe(204);
    expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token: a, password: `${PW}-a` })).statusCode).toBe(400);
  });

  it('the link stops working after an hour', async () => {
    const p = await person(); const before = mails.length;
    await forgot(p.email); await settle(before + 1);
    await adminDb.updateTable('user_token').set({ expires_at: new Date(Date.now() - 1000) }).where('user_id', '=', p.id).where('used_at', 'is', null).execute();
    expect((await call('/v1/auth/accept-invite', { tenant: SLUG, token: tokenIn(mails[before]!.text), password: `${PW}-late` })).statusCode).toBe(400);
  });

  it('takes JSON only, limits repeats for one address, and says so plainly when email is off', async () => {
    expect((await call('/v1/auth/forgot-password', 'tenant=forgotpw&email=a@forgot.test', { 'content-type': 'application/x-www-form-urlencoded' })).statusCode).toBe(415);
    expect((await forgot('not-an-email')).statusCode).toBe(400);
    for (let i = 0; i < 3; i++) expect((await forgot('often@forgot.test')).statusCode).toBe(204);
    expect((await forgot('often@forgot.test')).json().code).toBe('RATE_LIMITED');
    for (let i = 0; i < 10; i++) expect((await forgot(`ip${i}@forgot.test`, SLUG, '10.8.0.1')).statusCode).toBe(204);
    expect((await forgot('ip10@forgot.test', SLUG, '10.8.0.1')).statusCode).toBe(429);
    const was = process.env.PUBLIC_BASE_URL; delete process.env.PUBLIC_BASE_URL;
    try { const r = await forgot('someone@forgot.test'); expect(r.statusCode).toBe(503); expect(r.json().code).toBe('RESET_EMAIL_OFF'); } finally { process.env.PUBLIC_BASE_URL = was; }
  });
});
