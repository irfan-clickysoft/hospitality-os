import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { stopToken } from '../src/booking-page/email-sender.js';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page, step 8 (docs/booking-page.md): one business can never see or change another's data through the public addresses. Alpha has
// two branches with their page ON, Beta one. Every public address is tried with Alpha's address and Beta's branch codes, price tokens, hold
// tokens, guests and pictures, and every answer given under Alpha's address is searched for anything of Beta's. The hotel's day is 1 November
// 2026, 11:00 in Karachi.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const SHELL = '<!doctype html>\n<html lang="en" dir="ltr">\n  <head>\n    <title>Book a room</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n';
let app: NestFastifyApplication;
let A: Awaited<ReturnType<typeof provision>>, B: Awaited<ReturnType<typeof provision>>;
let a1: Hotel, a2: Hotel, b1: Hotel;
const code: Record<'a1' | 'a2' | 'b1', string> = { a1: '', a2: '', b1: '' };
const at = (business: string, branch: string) => `/v1/public/${business}/${branch}`;
const saved = { html: process.env.BOOK_PAGE_HTML, base: process.env.PUBLIC_BASE_URL };
let ipNo = 0, n = 0;
const visitor = () => `10.9.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; headers: Record<string, unknown>; json: () => any };
/** Every answer given under Alpha's addresses, to be searched for Beta's data at the end. */
const seenUnderAlpha: Array<{ url: string; body: string }> = [];
const call = async (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Res> => {
  const r = await app.inject({ method, url, remoteAddress: visitor(), payload: payload as object | undefined });
  if (/\/(bi-alpha)(\/|$|\?)/.test(url)) seenUnderAlpha.push({ url: `${method} ${url}`, body: r.body });
  return r;
};
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await h.ok(h.call('GET', h.u('booking-page'))); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
const search = (page: string, q = 'arrival=2026-11-10&departure=2026-11-12&adults=2') => ok(call('GET', `${page}/offers?${q}`));
const priceToken = async (page: string, q?: string) => ((await search(page, q)).offers as Array<{ priceToken: string; total: string }>)[0]!;
const hold = async (page: string, q?: string) => { const o = await priceToken(page, q); return { ...(await ok(call('POST', `${page}/holds`, { rooms: [{ priceToken: o.priceToken }] }), 201) as { token: string }), total: o.total }; };
const guest = (who: string) => ({ fullName: `${who} Guest`, phone: `0300 ${String(3000000 + ++n).slice(-7)}`, email: `${who.toLowerCase()}${n}@example.com`, nationality: 'PK', offers: true });
const book = async (page: string, who: string, q?: string) => {
  const h = await hold(page, q); const g = guest(who);
  await ok(call('PATCH', `${page}/holds/${h.token}/guest`, g));
  const r = await ok(call('POST', `${page}/holds/${h.token}/confirm`, { pay: 'AT_HOTEL', total: h.total }));
  const res = await adminDb.selectFrom('reservation').select(['id', 'tenant_id', 'property_id', 'guest_id']).where('confirmation_no', '=', r.confirmationNo).executeTakeFirstOrThrow();
  return { ...res, guest: g, no: r.confirmationNo as string };
};
const counts = async (tenantId: string) => {
  const one = async (t: 'reservation' | 'guest' | 'booking_hold' | 'guest_consent' | 'booking_page_day' | 'inventory_movement') =>
    Number((await adminDb.selectFrom(t).select((e) => e.fn.countAll().as('n')).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow()).n);
  return { reservations: await one('reservation'), guests: await one('guest'), holds: await one('booking_hold'), consent: await one('guest_consent'), days: await one('booking_page_day'), movements: await one('inventory_movement') };
};
/** Rooms held on a night, of both of the hotel's room types: the first offer may be either. */
const held = async (h: Hotel, d: string) => (await h.day('STD', d)).held + (await h.day('DLX', d)).held;

beforeAll(async () => {
  app = await createTestApp();
  A = await provision(app, 'bi-alpha'); B = await provision(app, 'bi-beta');
  a1 = await hotel(app, A); a2 = await hotel(app, A); b1 = await hotel(app, B);
  testClock.set(MORNING);
  for (const [h, k, name] of [[a1, 'a1', 'Alpha Creek'], [a2, 'a2', 'Alpha Ramna'], [b1, 'b1', 'Beta Secret Inn']] as const) {
    await adminDb.updateTable('property').set({ name, city: k === 'b1' ? 'Quetta' : 'Karachi' }).where('id', '=', h.pid).execute();
    code[k] = (await adminDb.selectFrom('property').select('code').where('id', '=', h.pid).executeTakeFirstOrThrow()).code.toLowerCase();
    await setPage(h, { state: 'ON' });
  }
  const dir = mkdtempSync(join(tmpdir(), 'hos-iso-')); writeFileSync(join(dir, 'book.html'), SHELL);
  process.env.BOOK_PAGE_HTML = join(dir, 'book.html'); process.env.PUBLIC_BASE_URL = 'https://stay.example';
});
afterAll(async () => {
  await app.close(); testClock.reset();
  for (const [k, v] of [['BOOK_PAGE_HTML', saved.html], ['PUBLIC_BASE_URL', saved.base]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('pages and searches', () => {
  it("a business's address never opens another business's branch, and answers exactly as for one that does not exist", async () => {
    // the page: as for a branch of its own that is not there (its own name and numbers, nothing of the other business); a search: not found
    const plain = (r: { json: () => Record<string, unknown> }) => { const { correlationId: _id, ...rest } = r.json(); return rest; };
    const none = await call('GET', at('bi-alpha', 'zz-nothing'));
    const theirs = await call('GET', at('bi-alpha', code.b1));
    expect(theirs.statusCode).toBe(404); expect(plain(theirs)).toEqual(plain(none)); expect(theirs.json().code).toBe('NOT_ONLINE');
    const noSearch = await call('GET', `${at('bi-nobody', 'zz-nothing')}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`);
    const search = await call('GET', `${at('bi-alpha', code.b1)}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`);
    expect([search.statusCode, plain(search)]).toEqual([noSearch.statusCode, plain(noSearch)]);
    expect((await call('GET', at('bi-beta', code.a1))).statusCode).toBe(404);
    // the page of all branches names only its own
    const all = await ok(call('GET', '/v1/public-business/bi-alpha'));
    expect((all.branches as Array<{ branch: { code: string } }>).map((b) => b.branch.code).sort()).toEqual([code.a1, code.a2].sort());
    const found = await ok(call('GET', '/v1/public-business/bi-alpha/offers?arrival=2026-11-10&departure=2026-11-12&adults=2'));
    expect((found.branches as Array<{ code: string }>).map((b) => b.code).sort()).toEqual([code.a1, code.a2].sort());
  });

  it("a search answers with the branch's own rooms and prices, and counts only at that branch", async () => {
    const before = await counts(B.tenantId);
    expect((await search(at('bi-alpha', code.a1))).offers.length).toBeGreaterThan(0);          // what it holds is searched for Beta's data at the end
    await ok(call('GET', '/v1/public-business/bi-alpha/offers?arrival=2026-11-13&departure=2026-11-14&adults=1'));
    expect(await counts(B.tenantId)).toEqual(before);
  });
});

describe('holds', () => {
  it("another business's price token, or another branch's, holds nothing", async () => {
    const beta = await priceToken(at('bi-beta', code.b1));
    const r = await call('POST', `${at('bi-alpha', code.a1)}/holds`, { rooms: [{ priceToken: beta.priceToken }] });
    expect([r.statusCode, r.json().code]).toEqual([422, 'QUOTE_INVALID']);
    const ramna = await priceToken(at('bi-alpha', code.a2));                                    // the same business, the other branch
    const s = await call('POST', `${at('bi-alpha', code.a1)}/holds`, { rooms: [{ priceToken: ramna.priceToken }] });
    expect([s.statusCode, s.json().code]).toEqual([422, 'QUOTE_INVALID']);
    expect(await held(b1, '2026-11-10')).toBe(0); expect(await held(a1, '2026-11-10')).toBe(0); expect(await held(a2, '2026-11-10')).toBe(0);
  });

  it("another business's hold token, or another branch's, cannot read, change, give back or book the hold", async () => {
    const theirs = await hold(at('bi-beta', code.b1), 'arrival=2026-11-15&departure=2026-11-16&adults=2');
    const ours = await hold(at('bi-alpha', code.a2), 'arrival=2026-11-15&departure=2026-11-16&adults=2');
    for (const [token, page] of [[theirs.token, at('bi-alpha', code.a1)], [theirs.token, at('bi-alpha', code.b1)], [ours.token, at('bi-alpha', code.a1)], [ours.token, at('bi-beta', code.b1)]] as const) {
      expect((await call('GET', `${page}/holds/${token}`)).statusCode, `GET ${page}`).toBe(404);
      expect((await call('PATCH', `${page}/holds/${token}/guest`, guest('Intruder'))).statusCode, `PATCH ${page}`).toBe(404);
      expect((await call('POST', `${page}/holds/${token}/confirm`, { pay: 'AT_HOTEL', total: theirs.total })).statusCode, `confirm ${page}`).toBe(404);
      expect((await call('DELETE', `${page}/holds/${token}`)).statusCode, `DELETE ${page}`).toBe(404);
    }
    // both holds are untouched: still open, no guest details, their rooms still held
    const rows = await adminDb.selectFrom('booking_hold').select(['tenant_id', 'status', 'guest_name']).where('status', '=', 'ACTIVE').where('tenant_id', 'in', [A.tenantId, B.tenantId]).execute();
    expect(rows.map((x) => [x.tenant_id === A.tenantId ? 'alpha' : 'beta', x.status, x.guest_name]).sort()).toEqual([['alpha', 'ACTIVE', null], ['beta', 'ACTIVE', null]]);
    expect(await held(b1, '2026-11-15')).toBe(1); expect(await held(a2, '2026-11-15')).toBe(1); expect(await held(a1, '2026-11-15')).toBe(0);
    for (const [token, page] of [[theirs.token, at('bi-beta', code.b1)], [ours.token, at('bi-alpha', code.a2)]] as const) expect((await call('DELETE', `${page}/holds/${token}`)).statusCode).toBe(204);
  });
});

describe('bookings and guests', () => {
  it("a booking on one business's page is made in that business only, and its guest is that business's alone", async () => {
    const beforeB = await counts(B.tenantId);
    const r = await book(at('bi-alpha', code.a1), 'Alpha', 'arrival=2026-11-20&departure=2026-11-21&adults=2');
    expect([r.tenant_id, r.property_id]).toEqual([A.tenantId, a1.pid]);
    const g = await adminDb.selectFrom('guest').select('tenant_id').where('id', '=', r.guest_id).executeTakeFirstOrThrow();
    expect(g.tenant_id).toBe(A.tenantId);
    expect(await adminDb.selectFrom('guest_consent').select('tenant_id').where('guest_id', '=', r.guest_id).execute()).toEqual([{ tenant_id: A.tenantId }, { tenant_id: A.tenantId }, { tenant_id: A.tenantId }]);
    const after = await counts(B.tenantId);
    expect(after).toEqual(beforeB);
  });

  it("the same person booking at two businesses gets a guest record in each; the link that stops offers in one leaves the other's alone", async () => {
    const same = { fullName: 'Same Person', phone: '0300 9998887', email: 'same@example.com', nationality: 'PK', offers: true };
    const made = [] as Array<{ tenant: string; guest: string }>;
    for (const [page, tenant] of [[at('bi-alpha', code.a1), A.tenantId], [at('bi-beta', code.b1), B.tenantId]] as const) {
      const h = await hold(page, 'arrival=2026-11-22&departure=2026-11-23&adults=2');
      await ok(call('PATCH', `${page}/holds/${h.token}/guest`, same));
      const c = await ok(call('POST', `${page}/holds/${h.token}/confirm`, { pay: 'AT_HOTEL', total: h.total }));
      made.push({ tenant, guest: (await adminDb.selectFrom('reservation').select('guest_id').where('confirmation_no', '=', c.confirmationNo).where('tenant_id', '=', tenant).executeTakeFirstOrThrow()).guest_id });
    }
    expect(made[0]!.guest).not.toBe(made[1]!.guest);
    const marketing = (g: string) => adminDb.selectFrom('guest_consent').select('granted').where('guest_id', '=', g).where('purpose', '=', 'MARKETING').execute();
    await ok(call('POST', '/v1/public-offers/stop', { token: stopToken(A.tenantId, made[0]!.guest) }));
    expect((await marketing(made[0]!.guest)).every((c) => !c.granted)).toBe(true);
    expect((await marketing(made[1]!.guest)).every((c) => c.granted)).toBe(true);
    // a token naming one business with the other's guest, signed as the server signs, still changes nothing: the guest is not in that business
    await call('POST', '/v1/public-offers/stop', { token: stopToken(A.tenantId, made[1]!.guest) });
    expect((await marketing(made[1]!.guest)).every((c) => c.granted)).toBe(true);
  });
});

describe('the page the server writes, and pictures', () => {
  it("an address naming another business's branch is a 404 kept out of search engines, with nothing of that branch in it", async () => {
    for (const url of [`/book/bi-alpha/${code.b1}`, `/book/bi-beta/${code.a1}`]) {
      const r = await call('GET', url);
      expect(r.statusCode, url).toBe(404);
      expect(r.body).toContain('noindex');
      expect(r.body).not.toMatch(/Beta Secret Inn|Alpha Creek|Quetta/);
    }
    const all = await call('GET', '/book/bi-alpha');
    expect(all.statusCode).toBe(200); expect(all.body).toContain('Alpha Creek'); expect(all.body).not.toContain('Beta Secret Inn');
  });

  it("a picture of one business cannot be fetched under another's address", async () => {
    const file = `${'b'.repeat(31)}1.jpg`;
    await adminDb.insertInto('property_media').values({ tenant_id: B.tenantId, property_id: b1.pid, kind: 'IMAGE', file_name: file, content_type: 'image/jpeg', size_bytes: '1000', sort_order: 1, uploaded_by: B.ownerUserId } as never).execute();
    const html = (await call('GET', `/book/bi-beta/${code.b1}`)).body;
    expect(html).toContain(`/v1/media/${B.tenantId}/${file}`);                                   // Beta's page names it under Beta
    expect((await call('GET', `/v1/media/${A.tenantId}/${file}`)).statusCode).toBe(404);        // under Alpha's id there is nothing
    expect((await call('GET', `/book/bi-alpha/${code.a1}`)).body).not.toContain(file);
  });
});

describe('every answer under Alpha', () => {
  it("holds nothing of Beta's: no id, name, code, room type, guest or token", async () => {
    const beta = [B.tenantId, b1.pid, ...Object.values(b1.rt), 'Beta Secret Inn', 'Quetta', 'bi-beta'];
    const ourOwnCodeIsNotBetas = !code.a1.includes(code.b1) && !code.a2.includes(code.b1);
    expect(seenUnderAlpha.length).toBeGreaterThan(20);
    for (const { url, body } of seenUnderAlpha) {
      for (const x of beta) expect(body.includes(x), `${url} answered with Beta's ${x}`).toBe(false);
      if (ourOwnCodeIsNotBetas && !url.includes(code.b1)) expect(body.toLowerCase().includes(code.b1), `${url} answered with Beta's branch code`).toBe(false);
    }
  });
});
