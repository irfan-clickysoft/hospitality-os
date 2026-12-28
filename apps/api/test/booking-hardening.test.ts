import { createHash, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { BOOKINGS_PER_VISITOR_PER_DAY, HOLDS_PER_VISITOR_PER_DAY, OFFERS_WORDS_UR } from '../src/booking-page/holds.js';
import { writeInto } from '../src/booking-page/page-html.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page, step 8 (docs/booking-page.md; the threat model is docs/booking-page-security.md): what keeps one visitor from filling the
// hotel or holding the web's share all day, what is kept of their address and for how long, and the address the server records for each
// visitor. The hotel's day is 1 November 2026, 11:00 in Karachi.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const DAY = 86_400_000;
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let page = '';
let n = 0;
type Res = { statusCode: number; body: string; headers: Record<string, unknown>; json: () => any };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, ip: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
  app.inject({ method, url, remoteAddress: ip, payload: payload as object | undefined, headers });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.body ? x.json() : null; };
const statusOf = async (token: string) => (await adminDb.selectFrom('booking_hold').select('status').where('token_hash', '=', createHash('sha256').update(token).digest('hex')).executeTakeFirstOrThrow()).status;
const offer = async (ip: string) => ((await ok(call('GET', `${page}/offers?arrival=2026-11-10&departure=2026-11-12&adults=${1 + (++n % 2)}`, ip))).offers as Array<{ priceToken: string; total: string }>)[0]!;
const hold = async (ip: string) => { const o = await offer(ip); const r = await call('POST', `${page}/holds`, ip, { rooms: [{ priceToken: o.priceToken }] }); return { r, total: o.total }; };
const guest = (o: Record<string, unknown> = {}) => ({ fullName: 'Sana Iqbal', phone: `0300 ${String(4000000 + ++n).slice(-7)}`, email: `sana${n}@example.com`, nationality: 'PK', ...o });
const lastHold = () => adminDb.selectFrom('booking_hold').selectAll().where('tenant_id', '=', T.tenantId).orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirstOrThrow();
/** Holds this visitor made earlier today, as rows: as many as the test needs, without waiting out the 10-minute limits. */
const earlier = async (like: { property_id: string; visitor: string | null; currency: string; reservation_id?: string | null }, count: number, status: 'RELEASED' | 'CONVERTED') =>
  adminDb.insertInto('booking_hold').values(Array.from({ length: count }, () => ({ tenant_id: T.tenantId, property_id: like.property_id, token_hash: randomBytes(32).toString('hex'),
    expires_at: new Date(MORNING), visitor: like.visitor, currency: like.currency, status, ended_at: new Date(MORNING), created_at: new Date(MORNING - 60_000),
    reservation_id: status === 'CONVERTED' ? like.reservation_id ?? null : null }))).execute();

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bk8-sunset');
  H = await hotel(app, T, { std: 20, dlx: 20 });
  const code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bk8-sunset/${code}`;
  testClock.set(MORNING);
  const s = await H.ok(H.call('GET', H.u('booking-page'))); await H.ok(H.call('PUT', H.u('booking-page'), { state: 'ON', version: s.version }));
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('one visitor in one day', () => {
  it(`may hold rooms ${HOLDS_PER_VISITOR_PER_DAY} times at one business; then is told to call, while others go on; the next day they may again`, async () => {
    const ip = '198.51.100.21';
    const first = await hold(ip); expect(first.r.statusCode, first.r.body).toBe(201);
    await ok(call('DELETE', `${page}/holds/${first.r.json().token}`, ip), 204);
    await earlier(await lastHold(), HOLDS_PER_VISITOR_PER_DAY - 1, 'RELEASED');
    const refused = await hold(ip);
    expect([refused.r.statusCode, refused.r.json().code]).toEqual([429, 'HOLDS_TODAY']);
    expect(refused.r.json().detail).toMatch(/Call us/);
    const someoneElse = await hold('198.51.100.22'); expect(someoneElse.r.statusCode).toBe(201);
    await ok(call('DELETE', `${page}/holds/${someoneElse.r.json().token}`, '198.51.100.22'), 204);
    testClock.set(MORNING + DAY + 60_000);
    const tomorrow = await hold(ip); expect(tomorrow.r.statusCode, tomorrow.r.body).toBe(201);
    await ok(call('DELETE', `${page}/holds/${tomorrow.r.json().token}`, ip), 204);
    testClock.set(MORNING);
  });

  it(`may book ${BOOKINGS_PER_VISITOR_PER_DAY} times at one business; the next booking is refused before anything is booked`, async () => {
    const ip = '2001:db8:77:1::10';
    const first = await hold(ip); const t = first.r.json().token as string;
    await ok(call('PATCH', `${page}/holds/${t}/guest`, ip, guest()));
    const made = await ok(call('POST', `${page}/holds/${t}/confirm`, ip, { pay: 'AT_HOTEL', total: first.total }));
    const row = await adminDb.selectFrom('booking_hold').selectAll().where('reservation_id', '=', made.id ?? (await adminDb.selectFrom('reservation').select('id').where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', made.confirmationNo).executeTakeFirstOrThrow()).id).executeTakeFirstOrThrow();
    await earlier(row, BOOKINGS_PER_VISITOR_PER_DAY - 1, 'CONVERTED');
    const before = await adminDb.selectFrom('reservation').select(({ fn }) => fn.countAll<string>().as('n')).where('property_id', '=', H.pid).executeTakeFirstOrThrow();
    const next = await hold('2001:db8:77:1::99');                          // another address of the same IPv6 home: the same visitor
    expect(next.r.statusCode, next.r.body).toBe(201);
    const t2 = next.r.json().token as string;
    await ok(call('PATCH', `${page}/holds/${t2}/guest`, ip, guest()));
    const r = await call('POST', `${page}/holds/${t2}/confirm`, ip, { pay: 'AT_HOTEL', total: next.total });
    expect([r.statusCode, r.json().code]).toEqual([429, 'BOOKINGS_TODAY']);
    expect(await adminDb.selectFrom('reservation').select(({ fn }) => fn.countAll<string>().as('n')).where('property_id', '=', H.pid).executeTakeFirstOrThrow()).toEqual(before);
    expect(await statusOf(t2)).toBe('ACTIVE');
    await ok(call('DELETE', `${page}/holds/${t2}`, ip), 204);
    expect((await H.check()).issues).toEqual([]);
  });

  it("forgets the visitor's address a day after their hold ends, and keeps it while the hold is open", async () => {
    const open = await hold('198.51.100.40'); expect(open.r.statusCode).toBe(201);
    const ended = await adminDb.selectFrom('booking_hold').select(({ fn }) => fn.countAll<string>().as('n')).where('tenant_id', '=', T.tenantId).where('status', '<>', 'ACTIVE').where('visitor', 'is not', null).executeTakeFirstOrThrow();
    expect(Number(ended.n)).toBeGreaterThan(0);
    testClock.set(MORNING + DAY + 120_000);
    await app.get(PlatformJobs).expireWebHolds();                          // the open hold's time is up too: it ends now, and keeps its visitor a day
    const rows = await adminDb.selectFrom('booking_hold').select(['status', 'visitor', 'ended_at']).where('tenant_id', '=', T.tenantId).execute();
    for (const x of rows) expect(x.visitor === null, `${x.status} ended ${x.ended_at?.toISOString()}`).toBe(x.ended_at!.getTime() < MORNING + 120_000);
    expect(rows.some((x) => x.visitor !== null)).toBe(true);
    testClock.set(MORNING);
  });
});

describe('what is kept with a booking', () => {
  it("keeps the words of the offers box in the language the guest read them in", async () => {
    testClock.set(MORNING + 2 * DAY);
    const ip = '198.51.100.50';
    const h = await hold(ip); const t = h.r.json().token as string;
    await ok(call('PATCH', `${page}/holds/${t}/guest`, ip, guest({ offers: true })));
    await ok(call('POST', `${page}/holds/${t}/confirm`, ip, { pay: 'AT_HOTEL', total: h.total, language: 'ur' }));
    const words = await adminDb.selectFrom('guest_consent').select('words').where('tenant_id', '=', T.tenantId).where('source', '=', 'BOOKING_PAGE').orderBy('recorded_at', 'desc').limit(3).execute();
    expect(words.map((w) => w.words)).toEqual([OFFERS_WORDS_UR, OFFERS_WORDS_UR, OFFERS_WORDS_UR]);
    testClock.set(MORNING);
  });
});

describe("each visitor's address", () => {
  it('is what the server records: from the web server in front when it passes it on, never from a visitor who writes it', async () => {
    const r = await call('GET', '/v1/health/address', '203.0.113.9');
    expect(r.json()).toEqual({ address: '203.0.113.9' }); expect(r.headers['cache-control']).toBe('no-store');
    expect((await call('GET', '/v1/health/address', '172.18.0.4', undefined, { 'x-forwarded-for': '198.51.100.7' })).json()).toEqual({ address: '198.51.100.7' });
    expect((await call('GET', '/v1/health/address', '203.0.113.9', undefined, { 'x-forwarded-for': '198.51.100.7' })).json()).toEqual({ address: '203.0.113.9' });
  });
});

describe('the page the server writes', () => {
  it("writes a hotel's name in as it is, even one holding $` or $' or $&", () => {
    const shell = '<!doctype html>\n<html lang="en" dir="ltr">\n  <head>\n    <title>Book a room</title>\n    <script type="module" src="/a.js"></script>\n  </head>\n  <body></body>\n</html>\n';
    for (const name of ['Hotel $` X', "Hotel $' X", 'Hotel $& X', 'Hotel $$ X']) {
      const out = writeInto(shell, name, 'en', `<meta property="og:title" content="${name.replace(/'/g, '&#39;')}">`);
      expect(out.match(/<head>/g)).toHaveLength(1); expect(out.match(/<script/g)).toHaveLength(1);
      expect(out).toContain(`<title>${name.replace(/&/g, '&amp;').replace(/'/g, '&#39;')}</title>`);
    }
  });
});
