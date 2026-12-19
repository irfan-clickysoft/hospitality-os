import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `gs-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gsign'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GS${++n}`, name: `Guest sign ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof sunset>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@gsign.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W, body: Record<string, unknown> = {}, h = O) => call('POST', u(w, 'night-audit/runs'), h, body);
const folioOf = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
import { MailService } from '../src/mail/mail.service.js';
const mails: Array<{ to: string; subject: string; text: string }> = [];
beforeAll(() => { process.env.MAIL_FROM = 'guestcare@hotel.test'; app.get(MailService).transport = { send: async (m) => { mails.push(m); return { id: `guest-app-${mails.length}-${Date.now()}` }; } }; });
const G = '/v1/guest-app';
const codeIn = (to: string) => mails.filter((m) => m.to === to).slice(-1)[0]?.text.match(/\b(\d{6})\b/)?.[1];
const cookieOf = (r: any) => String(r.headers['set-cookie'] ?? '').split(';')[0]!;
async function bookFor(w: W, email: string, name: string, o: { arrival?: string; departure?: string; duplicate?: boolean } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: name, phone: `0300${String(6000000 + ++n).slice(-7)}`, email, nationality: 'PK', ...(o.duplicate ? { allowDuplicate: true } : {}) }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  return { id: r.id as string, confirmationNo: r.confirmationNo as string };
}

describe('guest sign-in for the guest app', () => {
  it('a code by email signs the guest in; they see their own stays at every branch and open one; others’ stays stay hidden', async () => {
    const w1 = await sunset(), w2 = await sunset();
    const a1 = await bookFor(w1, 'Ali.Raza@example.com', 'Ali Raza'), a2 = await bookFor(w2, 'ali.raza@example.com', 'Ali Raza', { arrival: '2026-12-01', departure: '2026-12-03', duplicate: true });   // a second profile with the same email, at another branch
    const other = await bookFor(w1, 'someone@example.com', 'Someone Else');

    expect(await ok(call('GET', `${G}/b/gsign`, {}))).toMatchObject({ business: 'gsign', channels: ['EMAIL'] });
    await code(call('GET', `${G}/b/no-such-hotel`, {}), 404, 'NOT_FOUND');
    await code(call('GET', `${G}/me`, {}), 401, 'GUEST_SIGNED_OUT');

    // the same answer for an address with no stays, and nothing is sent to it
    const none = await ok(call('POST', `${G}/b/gsign/code`, {}, { email: 'nobody@example.com' }));
    const mine = await ok(call('POST', `${G}/b/gsign/code`, {}, { email: 'ALI.RAZA@example.com' }));
    expect(Object.keys(none)).toEqual(Object.keys(mine)); expect(mine).toEqual({ sentTo: 'a******@example.com', minutes: 10 });
    expect(mails.filter((m) => m.to === 'nobody@example.com')).toHaveLength(0);
    const c = codeIn('ali.raza@example.com')!; expect(c).toMatch(/^\d{6}$/);
    expect(mails.slice(-1)[0]!.subject).toBe(`${c} is your gsign sign-in code`);
    await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'nobody@example.com', code: '123456' }), 422, 'CODE_INVALID');
    const stored = await adminDb.selectFrom('guest_login_code').select(['code_hash']).where('address', '=', 'ali.raza@example.com').execute();
    expect(JSON.stringify(stored)).not.toContain(c);                                                        // kept only as a keyed hash

    const wrong = c === '000000' ? '111111' : '000000';
    await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'ali.raza@example.com', code: wrong }), 422, 'CODE_INVALID');
    const v = await call('POST', `${G}/b/gsign/verify`, {}, { email: 'ali.raza@example.com', code: c });
    expect(v.statusCode, v.body).toBe(200);
    expect(String(v.headers['set-cookie'])).toMatch(/HttpOnly; SameSite=Strict/);
    const ck = { cookie: cookieOf(v) };
    await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'ali.raza@example.com', code: c }), 422, 'CODE_INVALID');   // a code works once

    const me = await ok(call('GET', `${G}/me`, ck));
    expect(me).toMatchObject({ business: 'gsign', name: 'Ali Raza', address: 'a******@example.com' });
    expect(me.stays.map((s: any) => s.confirmationNo).sort()).toEqual([a1.confirmationNo, a2.confirmationNo].sort());   // both branches, not someone else's
    expect(me.stays[0]).toMatchObject({ arrival: '2026-12-01', departure: '2026-12-03', rooms: 1, guests: 2, status: 'CONFIRMED' });
    const link = await ok(call('POST', `${G}/stays/${a1.id}/link`, ck));
    expect((await ok(call('GET', `/v1/guest/booking/${link.token}`, {}))).booking.confirmationNo).toBe(a1.confirmationNo);
    await code(call('POST', `${G}/stays/${other.id}/link`, ck), 404, 'NOT_FOUND');

    // signing out ends the session
    const out = await call('POST', `${G}/sign-out`, ck); expect(out.statusCode).toBe(200); expect(String(out.headers['set-cookie'])).toMatch(/Max-Age=0/);
    await code(call('GET', `${G}/me`, ck), 401, 'GUEST_SIGNED_OUT');
    await code(call('GET', `${G}/me`, { cookie: 'hos_guest=not-a-token' }), 401, 'GUEST_SIGNED_OUT');
  });

  it('five wrong tries burn a code, codes run out, and an address cannot be flooded with codes', async () => {
    const w = await sunset(); await bookFor(w, 'flood@example.com', 'Flood Test');
    at('2026-11-05', '10:00');
    await ok(call('POST', `${G}/b/gsign/code`, {}, { email: 'flood@example.com' }));
    const c = codeIn('flood@example.com')!; const wrong = c === '000000' ? '111111' : '000000';
    for (let k = 0; k < 5; k++) await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'flood@example.com', code: wrong }), 422, 'CODE_INVALID');
    await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'flood@example.com', code: c }), 422, 'CODE_LOCKED');
    await ok(call('POST', `${G}/b/gsign/code`, {}, { email: 'flood@example.com' }));
    const c2 = codeIn('flood@example.com')!;
    at('2026-11-05', '10:11');                                                                                // ten minutes later
    await code(call('POST', `${G}/b/gsign/verify`, {}, { email: 'flood@example.com', code: c2 }), 422, 'CODE_EXPIRED');
    at('2026-11-05', '10:12');
    await ok(call('POST', `${G}/b/gsign/code`, {}, { email: 'flood@example.com' }));
    await code(call('POST', `${G}/b/gsign/code`, {}, { email: 'flood@example.com' }), 429, 'RATE_LIMITED');     // three in fifteen minutes
    await code(call('POST', `${G}/b/gsign/code`, {}, { email: 'not an email' }), 400, 'VALIDATION_FAILED');
  });

  it('the booking page links to the guest app, and sign-in says so plainly when email is off', async () => {
    const w = await sunset(); const b = await bookFor(w, 'link@example.com', 'Link Test');
    const token = (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token;
    expect((await ok(call('GET', `/v1/guest/booking/${token}`, {}))).account).toEqual({ code: 'gsign', business: 'gsign' });
    const from = process.env.MAIL_FROM; delete process.env.MAIL_FROM;
    try {
      expect((await ok(call('GET', `${G}/b/gsign`, {}))).channels).toEqual([]);
      await code(call('POST', `${G}/b/gsign/code`, {}, { email: 'link@example.com' }), 503, 'SIGN_IN_UNAVAILABLE');
    } finally { process.env.MAIL_FROM = from; }
  });
});
