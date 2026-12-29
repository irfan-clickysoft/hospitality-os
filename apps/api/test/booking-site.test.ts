import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { BookingEmails } from '../src/booking-page/email-sender.js';
import { MailService } from '../src/mail/mail.service.js';
import { OutboxRelay } from '../src/outbox/outbox.relay.js';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page's own address (the owner's decision of 28 December 2026; docs/booking-page.md, "The page's own address"). The staff app is at
// https://stay.example (ALLOWED_ORIGINS is https://pms.test in every test: the staff's own origin); the page moves to https://book.example.
// The hotel's day is 1 November 2026, 11:00 in Karachi.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const SHELL = '<!doctype html>\n<html lang="en" dir="ltr">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Book a room</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n';
const KEYS = ['BOOK_PAGE_HTML', 'PUBLIC_BASE_URL', 'BOOK_ADDRESS', 'BOOK_BASE_URL', 'BOOK_HOME', 'MAIL_FROM'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let code = '', page = '';
let ipNo = 0, n = 0;
const sent: Array<{ to: string; text: string }> = [];
const visitor = () => `10.11.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = Awaited<ReturnType<NestFastifyApplication['inject']>>;
const at = (host: string, url: string, headers: Record<string, string> = {}): Promise<Res> => app.inject({ method: 'GET', url, remoteAddress: visitor(), headers: { host, ...headers } });
const send = (method: 'POST' | 'PATCH' | 'PUT', url: string, payload: unknown, headers: Record<string, string>): Promise<Res> => app.inject({ method, url, remoteAddress: visitor(), payload: payload as object, headers });
const setPage = async (change: Record<string, unknown>) => { const s = await H.ok(H.call('GET', H.u('booking-page'))); return H.ok(H.call('PUT', H.u('booking-page'), { ...change, version: s.version })); };
const link = (html: string, rel: string) => new RegExp(`<link rel="${rel}" href="([^"]*)" />`).exec(html)?.[1] ?? null;

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bs-sunset');
  H = await hotel(app, T, { std: 6, depositNights: 1 });
  code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/book/bs-sunset/${code}`;
  testClock.set(MORNING);
  await setPage({ state: 'ON' });
  const dir = mkdtempSync(join(tmpdir(), 'hos-book-')); writeFileSync(join(dir, 'book.html'), SHELL);
  process.env.BOOK_PAGE_HTML = join(dir, 'book.html'); process.env.PUBLIC_BASE_URL = 'https://stay.example';
  delete process.env.BOOK_ADDRESS; delete process.env.BOOK_BASE_URL; delete process.env.BOOK_HOME;
  process.env.MAIL_FROM = 'bookings@hotel.test';
  app.get(MailService).transport = { send: async (m) => { sent.push(m); return { id: `bs-${Date.now()}-${sent.length}` }; } };
});
afterAll(async () => {
  await app.close(); testClock.reset();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('with no address of its own', () => {
  it('stays at the system\'s own address, as before', async () => {
    expect(await H.ok(H.call('GET', H.u('booking-page')))).toMatchObject({ site: null, address: page });
    const r = await at('stay.example', page); expect(r.statusCode).toBe(200);
    expect(link(r.body, 'canonical')).toBe(`https://stay.example${page}`);
  });
});

describe('with an address of its own', () => {
  beforeAll(() => { process.env.BOOK_ADDRESS = 'book.example'; });

  it('gives the manager the new address for the QR card, the website button and the page of all branches', async () => {
    expect(await H.ok(H.call('GET', H.u('booking-page')))).toMatchObject({ site: 'https://book.example', address: page, all: { address: '/book/bs-sunset' } });
  });

  it('serves the page there, with that address in what a shared link shows', async () => {
    const r = await at('book.example', page); expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('text/html');
    expect(link(r.body, 'canonical')).toBe(`https://book.example${page}`);
    expect((await at('book.example', '/book/bs-sunset')).statusCode).toBe(200);
  });

  it('sends a link to the old address there, with what it carried; a manager\'s preview stays in the staff app', async () => {
    for (const url of [`${page}?arrival=2026-11-10&departure=2026-11-12&adults=2&lang=ur`, '/book/bs-sunset', '/book/stop-offers?t=abc.def', '/book/no-such-place']) {
      const r = await at('stay.example', url);
      expect(r.statusCode, url).toBe(308);
      expect(r.headers.location).toBe(`https://book.example${url}`);
      expect(r.headers['cache-control']).toBe('no-cache');
    }
    expect((await at('stay.example', `${page}?preview=${H.pid}`)).statusCode).toBe(200);
    expect((await at('stay.example', `${page}?preview=not-a-branch`)).statusCode).toBe(308);
  });

  it('takes the page\'s bookings from its own origin, on the public routes only', async () => {
    const book = { origin: 'https://book.example' };
    const found = await app.inject({ method: 'GET', url: `/v1/public/bs-sunset/${code}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`, remoteAddress: visitor() });
    const offer = (found.json().offers as Array<{ roomType: { name: string }; priceToken: string; total: string }>).find((o) => o.roomType.name === 'STD')!;
    const h = await send('POST', `/v1/public/bs-sunset/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, book);
    expect(h.statusCode, h.body).toBe(201);
    const token = h.json().token as string;
    const guest = { fullName: 'Hina Raza', phone: `0302 ${String(4000000 + ++n).slice(-7)}`, email: `hina${n}@example.com`, nationality: 'PK', offers: true };
    expect((await send('PATCH', `/v1/public/bs-sunset/${code}/holds/${token}/guest`, guest, book)).statusCode).toBe(200);
    const x = await send('POST', `/v1/public/bs-sunset/${code}/holds/${token}/confirm`, { pay: 'AT_HOTEL', total: offer.total }, book);
    expect(x.statusCode, x.body).toBe(200);
    expect(x.json().guestPage).toMatch(/^https:\/\/stay\.example\/#\/b\/[A-Za-z0-9_-]+$/);           // the guest's own page is in the staff app

    // any other origin is still refused, and the page's origin cannot reach a staff route, even with a staff sign-in
    const evil = await send('POST', `/v1/public/bs-sunset/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, { origin: 'https://evil.example' });
    expect(evil.statusCode).toBe(403); expect(evil.json().code).toBe('ORIGIN_NOT_ALLOWED');
    const s = await H.ok(H.call('GET', H.u('booking-page')));
    const staff = await send('PUT', H.u('booking-page'), { holdMinutes: 20, version: s.version }, { ...H.O, origin: 'https://book.example' });
    expect(staff.statusCode).toBe(403); expect(staff.json().code).toBe('ORIGIN_NOT_ALLOWED');

    // the email: the guest's own page stays in the staff app; the way out of offers is on the page's address
    await app.get(OutboxRelay).drain(); await app.get(BookingEmails).round();
    const m = sent.find((e) => e.to === guest.email)!;
    expect(m.text).toContain('https://stay.example/#/b/');
    expect(m.text).toContain('https://book.example/book/stop-offers?t=');
    expect(m.text).not.toContain('https://stay.example/book/');
  });

  it('opens one business\'s page at / there, where BOOK_HOME names it, with what the link carried; otherwise / there is no page', async () => {
    const none = await at('book.example', '/');
    expect(none.statusCode).toBe(404); expect(none.headers['content-type']).toContain('text/html'); expect(none.headers['x-robots-tag']).toBe('noindex');
    process.env.BOOK_HOME = ' BS-Sunset ';
    try {
      for (const url of ['/', '/?arrival=2026-11-10&departure=2026-11-12&adults=2&lang=ur']) {
        const r = await at('book.example', url);
        expect(r.statusCode, url).toBe(302);                                 // for now, not for good: which business it opens may change
        expect(r.headers.location).toBe(`/book/bs-sunset${url.slice(1)}`);
        expect(r.headers['cache-control']).toBe('no-store');
      }
      expect((await at('book.example', '/book/bs-sunset')).statusCode).toBe(200);
      expect((await at('stay.example', '/')).statusCode).toBe(404);          // the staff app's name is not the page's: the web server serves / there
      process.env.BOOK_HOME = '../evil';                                     // not an address name: as if unset
      expect((await at('book.example', '/')).statusCode).toBe(404);
    } finally { delete process.env.BOOK_HOME; }
  });

  it('can be named in full instead, for a machine with no HTTPS', async () => {
    delete process.env.BOOK_ADDRESS; process.env.BOOK_BASE_URL = 'http://127.0.0.1:3001/';
    expect(await H.ok(H.call('GET', H.u('booking-page')))).toMatchObject({ site: 'http://127.0.0.1:3001' });
    const r = await at('localhost:3001', page); expect(r.statusCode).toBe(308); expect(r.headers.location).toBe(`http://127.0.0.1:3001${page}`);
    expect((await at('127.0.0.1:3001', page)).statusCode).toBe(200);
    delete process.env.BOOK_BASE_URL;
  });
});
