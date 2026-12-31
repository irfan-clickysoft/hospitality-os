import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page, step 7 (docs/booking-page.md): the page of all a business's branches, with one search across them (CHM-BE-007), and the
// page's own HTML, written by the server with what a shared link shows. Creek and Ramna have their page ON; Hidden is in TEST. The hotel's day
// is 1 November 2026, 11:00 in Karachi.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const SHELL = '<!doctype html>\n<html lang="en" dir="ltr">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Book a room</title>\n  </head>\n  <body><div id="root"></div><script type="module" src="/assets/book-abc123.js"></script></body>\n</html>\n';
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let creek: Hotel, ramna: Hotel, hidden: Hotel;
const code: Record<string, string> = {};
let business = '';
const saved = { html: process.env.BOOK_PAGE_HTML, base: process.env.PUBLIC_BASE_URL };
let n = 0;

type Res = Awaited<ReturnType<NestFastifyApplication['inject']>>;
const get = (url: string): Promise<Res> => app.inject({ method: 'GET', url, remoteAddress: '10.7.0.1' });
const json = async (url: string, status = 200) => { const r = await get(url); expect(r.statusCode, r.body).toBe(status); return r.json(); };
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await h.ok(h.call('GET', h.u('booking-page'))); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
const meta = (html: string, prop: string) => new RegExp(`<meta (?:property|name)="${prop.replace(/[.:]/g, '\\$&')}" content="([^"]*)" />`).exec(html)?.[1] ?? null;
const link = (html: string, rel: string, extra = '') => new RegExp(`<link rel="${rel}"${extra} href="([^"]*)" />`).exec(html)?.[1] ?? null;
const picture = (h: Hotel, size: number, type: 'jpg' | 'png' | 'webp', sort: number) => {
  const file = `${(++n).toString(16).padStart(32, 'a')}.${type}`;
  return adminDb.insertInto('property_media').values({ tenant_id: T.tenantId, property_id: h.pid, kind: 'IMAGE', file_name: file, content_type: type === 'jpg' ? 'image/jpeg' : `image/${type}`, size_bytes: String(size), sort_order: sort, uploaded_by: T.ownerUserId } as never)
    .execute().then(() => file);
};

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bb-sunset');
  creek = await hotel(app, T); ramna = await hotel(app, T); hidden = await hotel(app, T);
  testClock.set(MORNING);
  for (const [h, k, name, city] of [[creek, 'creek', 'Sunset Creek', 'Karachi'], [ramna, 'ramna', 'Sunset Ramna', 'Islamabad'], [hidden, 'hidden', 'Sunset Hidden', 'Lahore']] as const) {
    await adminDb.updateTable('property').set({ name, city }).where('id', '=', h.pid).execute();
    code[k] = (await adminDb.selectFrom('property').select('code').where('id', '=', h.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  }
  business = (await adminDb.selectFrom('tenant').select('name').where('id', '=', T.tenantId).executeTakeFirstOrThrow()).name;
  await setPage(creek, { state: 'ON' }); await setPage(ramna, { state: 'ON' }); await setPage(hidden, { state: 'TEST' });
  const dir = mkdtempSync(join(tmpdir(), 'hos-book-')); writeFileSync(join(dir, 'book.html'), SHELL);
  process.env.BOOK_PAGE_HTML = join(dir, 'book.html'); process.env.PUBLIC_BASE_URL = 'https://stay.example';
});
afterAll(async () => {
  await app.close(); testClock.reset();
  for (const [k, v] of [['BOOK_PAGE_HTML', saved.html], ['PUBLIC_BASE_URL', saved.base]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('the page of all branches', () => {
  it('shows every branch whose page is on, each as its own page shows it; a branch in test is not there', async () => {
    const p = await json('/v1/public-business/bb-sunset');
    expect(p.business).toEqual({ name: business, address: 'bb-sunset' });
    expect((p.branches as Array<{ branch: { code: string; name: string } }>).map((b) => [b.branch.code, b.branch.name])).toEqual([[code.creek, 'Sunset Creek'], [code.ramna, 'Sunset Ramna']]);
    expect(p.branches[0]).toEqual(await json(`/v1/public/bb-sunset/${code.creek}`));
    expect((await get('/v1/public-business/bb-sunset')).headers['x-robots-tag']).toBe('noindex');
    expect((await json('/v1/public-business/nobody-here', 404)).code).toBe('NOT_FOUND');
  });

  it('one search finds rooms at each branch, counted at each; a room chosen from it is held at its branch', async () => {
    const before = await adminDb.selectFrom('booking_page_day').select(['property_id', 'searches']).where('tenant_id', '=', T.tenantId).execute();
    const r = await json('/v1/public-business/bb-sunset/offers?arrival=2026-11-10&departure=2026-11-12&adults=2');
    expect(r).toMatchObject({ arrival: '2026-11-10', departure: '2026-11-12', nights: 2, adults: 2 });
    expect(r.branches.map((b: { code: string; problem: unknown }) => [b.code, b.problem])).toEqual([[code.creek, null], [code.ramna, null]]);
    for (const b of r.branches) expect(b.found.offers.length).toBeGreaterThan(0);
    const after = await adminDb.selectFrom('booking_page_day').select(['property_id', 'searches']).where('tenant_id', '=', T.tenantId).execute();
    const count = (rows: typeof before, h: Hotel) => rows.filter((x) => x.property_id === h.pid).reduce((a, x) => a + x.searches, 0);
    expect([count(after, creek) - count(before, creek), count(after, ramna) - count(before, ramna), count(after, hidden) - count(before, hidden)]).toEqual([1, 1, 0]);
    const token = r.branches[1].found.offers[0].priceToken as string;
    const h = await app.inject({ method: 'POST', url: `/v1/public/bb-sunset/${code.ramna}/holds`, remoteAddress: '10.7.0.2', payload: { rooms: [{ priceToken: token }] } });
    expect(h.statusCode, h.body).toBe(201);
    await app.inject({ method: 'DELETE', url: `/v1/public/bb-sunset/${code.ramna}/holds/${h.json().token}`, remoteAddress: '10.7.0.2' });
    expect((await json('/v1/public-business/bb-sunset/offers?arrival=2026-11-12&departure=2026-11-12&adults=2', 400)).code).toBe('VALIDATION_FAILED');
  });

  it('a branch that cannot take the search says why beside its name, and the others still answer', async () => {
    // late at night in Karachi it is already the next morning on Kiritimati, so Ramna's year ahead reaches one day further than Creek's
    testClock.set(zonedToUtcMs('2026-11-01', '23:30', 'Asia/Karachi'));
    await adminDb.updateTable('property').set({ timezone: 'Pacific/Kiritimati' }).where('id', '=', ramna.pid).execute();
    try {
      const r = await json('/v1/public-business/bb-sunset/offers?arrival=2027-11-02&departure=2027-11-03&adults=2');
      const [c, m] = r.branches as Array<{ code: string; found: unknown; problem: { code: string; message: string } | null }>;
      expect(c).toMatchObject({ code: code.creek, found: null, problem: { code: 'VALIDATION_FAILED', message: 'Bookings open a year ahead. Choose an earlier date.' } });
      expect(m).toMatchObject({ code: code.ramna, problem: null }); expect(m!.found).not.toBeNull();
    } finally {
      await adminDb.updateTable('property').set({ timezone: 'Asia/Karachi' }).where('id', '=', ramna.pid).execute();
      testClock.set(MORNING);
    }
  });
});

describe('the page’s own HTML, as a shared link shows it', () => {
  it('a branch’s page: its name, its words with what booking here adds, its best picture and its facts; search engines may list it', async () => {
    await setPage(creek, { welcome: 'Sea view & "quiet" <rooms>, ten minutes from the airport.', directBenefit: 'Free late check-out until 2 pm' });
    await picture(creek, 2_000_000, 'jpg', 0);                  // too large for WhatsApp
    await picture(creek, 90_000, 'webp', 1);                    // small, but not JPEG or PNG
    const png = await picture(creek, 200_000, 'png', 2);         // the one chosen
    const r = await get(`/book/bb-sunset/${code.creek}`);
    expect(r.statusCode).toBe(200); expect(r.headers['content-type']).toContain('text/html'); expect(r.headers['x-robots-tag']).toBeUndefined();
    const html = r.body;
    expect(html).toContain('<title>Sunset Creek · Book direct</title>');
    expect(html).toContain('<script type="module" src="/assets/book-abc123.js"></script>');
    expect(meta(html, 'og:title')).toBe('Sunset Creek');
    expect(meta(html, 'og:site_name')).toBe(business);
    expect(meta(html, 'og:description')).toBe('Sea view &amp; &quot;quiet&quot; &lt;rooms&gt;, ten minutes from the airport. Booking here: Free late check-out until 2 pm.');
    expect(meta(html, 'description')).toBe(meta(html, 'og:description'));
    expect(meta(html, 'og:image')).toBe(`https://stay.example/v1/media/${T.tenantId}/${png}`);
    expect(meta(html, 'twitter:card')).toBe('summary_large_image');
    expect(link(html, 'canonical')).toBe(`https://stay.example/book/bb-sunset/${code.creek}`);
    expect(link(html, 'alternate', ' hreflang="ur"')).toBe(`https://stay.example/book/bb-sunset/${code.creek}?lang=ur`);
    expect(meta(html, 'robots')).toBeNull();
    const ld = /<script type="application\/ld\+json">(.*?)<\/script>/s.exec(html)![1]!;
    expect(ld).not.toContain('<');                              // nothing in the facts can close their tag
    expect(JSON.parse(ld)).toMatchObject({ '@type': 'Hotel', name: 'Sunset Creek', url: `https://stay.example/book/bb-sunset/${code.creek}`, image: [meta(html, 'og:image')],
      address: { '@type': 'PostalAddress', addressLocality: 'Karachi' }, brand: { name: business }, description: 'Sea view & "quiet" <rooms>, ten minutes from the airport.' });
  });

  it('a slash at the end, or capital letters, is the same page; the address it gives is the plain one', async () => {
    for (const url of [`/book/bb-sunset/${code.creek}/`, `/book/BB-Sunset/${code.creek.toUpperCase()}`]) {
      const r = await get(url);
      expect([url, r.statusCode, meta(r.body, 'og:title'), link(r.body, 'canonical')]).toEqual([url, 200, 'Sunset Creek', `https://stay.example/book/bb-sunset/${code.creek}`]);
    }
  });

  it('in Urdu it opens right to left, with Urdu words where the branch has none of its own', async () => {
    const html = (await get(`/book/bb-sunset/${code.ramna}?lang=ur`)).body;
    expect(html).toContain('<html lang="ur" dir="rtl">');
    expect(html).toContain('<title>Sunset Ramna · براہِ راست بُک کریں</title>');
    expect(meta(html, 'og:locale')).toBe('ur_PK');
    expect(meta(html, 'og:description')).toBe('Sunset Ramna، Islamabad: کمرے اور ٹیکس سمیت ان کی قیمتیں دیکھیں، اور براہِ راست بُک کریں۔');
    expect(link(html, 'canonical')).toBe(`https://stay.example/book/bb-sunset/${code.ramna}?lang=ur`);
  });

  it('with no small picture, the first; with none, no picture at all', async () => {
    let html = (await get(`/book/bb-sunset/${code.ramna}`)).body;
    expect(meta(html, 'og:image')).toBeNull(); expect(meta(html, 'twitter:card')).toBe('summary');
    expect(meta(html, 'og:description')).toBe('Sunset Ramna, Islamabad: see the rooms and their prices with tax, and book direct.');
    const file = `${(++n).toString(16).padStart(32, 'b')}.jpg`;
    await adminDb.insertInto('room_type_media').values({ tenant_id: T.tenantId, property_id: ramna.pid, room_type_id: ramna.rt.DLX!, kind: 'IMAGE', file_name: file, content_type: 'image/jpeg', size_bytes: '3000000', uploaded_by: T.ownerUserId } as never).execute();
    html = (await get(`/book/bb-sunset/${code.ramna}`)).body;
    expect(meta(html, 'og:image')).toBe(`https://stay.example/v1/media/${T.tenantId}/${file}`);
  });

  it('the page of all branches: the business, its open branches by name and city, and a picture', async () => {
    const r = await get('/book/bb-sunset');
    expect(r.statusCode).toBe(200);
    expect(r.body).toContain(`<title>${business} · Book direct</title>`);
    expect(meta(r.body, 'og:description')).toBe(`Book direct with ${business}: Sunset Creek (Karachi), Sunset Ramna (Islamabad).`);
    expect(link(r.body, 'canonical')).toBe('https://stay.example/book/bb-sunset');
    expect(meta(r.body, 'og:image')).toContain('/v1/media/');
    expect(r.body).not.toContain('application/ld+json');
  });

  it('an address with no page, a branch in test, and the link that stops offers are left out of search engines', async () => {
    for (const url of [`/book/bb-sunset/${code.hidden}`, '/book/nobody-here', '/book/nobody-here/creek', '/book/bb-sunset/a.b', '/book/', `/book/bb-sunset/${code.creek}/more`]) {
      const r = await get(url);
      expect([url, r.statusCode, r.headers['x-robots-tag']]).toEqual([url, 404, 'noindex']);
      expect(r.body).toContain('<meta name="robots" content="noindex" />'); expect(r.body).not.toContain('og:');
      expect(r.body).toContain('<title>Book a room</title>');      // the page itself still says there is no page here
    }
    const stop = await get('/book/stop-offers?t=abc');
    expect([stop.statusCode, stop.headers['x-robots-tag']]).toEqual([200, 'noindex']);
  });

  it('with no public address set, gives full addresses from the request', async () => {
    const was = process.env.PUBLIC_BASE_URL; delete process.env.PUBLIC_BASE_URL;
    try {
      const html = (await app.inject({ method: 'GET', url: `/book/bb-sunset/${code.creek}`, headers: { host: 'book.example:8443' }, remoteAddress: '10.7.0.1' })).body;
      expect(link(html, 'canonical')).toBe(`http://book.example:8443/book/bb-sunset/${code.creek}`);
      expect(meta(html, 'og:image')).toMatch(new RegExp(`^http://book\\.example:8443/v1/media/${T.tenantId}/`));
    } finally { process.env.PUBLIC_BASE_URL = was; }
  });

  it('says so plainly when the page is not built on this server', async () => {
    const was = process.env.BOOK_PAGE_HTML; process.env.BOOK_PAGE_HTML = '/nonexistent/book.html';
    try { const r = await get(`/book/bb-sunset/${code.creek}`); expect(r.statusCode).toBe(503); expect(r.body).toContain('call the hotel'); }
    finally { process.env.BOOK_PAGE_HTML = was; }
  });

  it('once no branch is open, the page of all branches takes no bookings: it names the hotel, and how to call each branch that has a number', async () => {
    await setPage(creek, { state: 'PAUSED' }); await setPage(ramna, { state: 'OFF' });
    await adminDb.updateTable('property').set({ phone: '+92 300 1234567', landline: '021 3456 7890' }).where('id', '=', creek.pid).execute();
    await adminDb.updateTable('property').set({ guest_info: JSON.stringify({ whatsapp: '+92 333 7654321', wifi: [{ label: 'Rooms', network: 'Hidden', password: 'wifi-SECRET' }] }) as never }).where('id', '=', hidden.pid).execute();
    const r = await json('/v1/public-business/bb-sunset', 404);
    expect(r).toMatchObject({ code: 'NOT_ONLINE', hotel: { business, elsewhere: false, branches: [
      { name: 'Sunset Creek', city: 'Karachi', phone: '+92 300 1234567', landline: '021 3456 7890', whatsapp: null },
      { name: 'Sunset Hidden', city: 'Lahore', phone: null, landline: null, whatsapp: '+92 333 7654321' },
    ] } });
    expect(JSON.stringify(r)).not.toMatch(/Ramna|SECRET|PAUSED|TEST/);       // a branch with no number is not named; nothing for staff or booked guests
    expect((await json('/v1/public-business/bb-sunset/offers?arrival=2026-11-10&departure=2026-11-12&adults=2', 404)).code).toBe('NOT_FOUND');
    expect((await json('/v1/public-business/nobody-here', 404)).code).toBe('NOT_FOUND');
    const page = await get('/book/bb-sunset'); expect(page.statusCode).toBe(404); expect(page.headers['x-robots-tag']).toBe('noindex');
  });
});
