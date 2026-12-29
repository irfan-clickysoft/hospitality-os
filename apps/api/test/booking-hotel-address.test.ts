import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { BookingEmails } from '../src/booking-page/email-sender.js';
import { BookingAddresses, type Dns } from '../src/booking-page/hotel-address.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { MailService } from '../src/mail/mail.service.js';
import { OutboxRelay } from '../src/outbox/outbox.relay.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// Each hotel's own address (the owner's choice of 28 December 2026; docs/booking-page.md, "Each hotel's own address"). The system is at
// https://stay.example; the business ha-creek gives its page the name book.creek-hotel.test. DNS is a stand-in: what `zone` holds.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const SHELL = '<!doctype html>\n<html lang="en" dir="ltr">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Book a room</title>\n  </head>\n  <body><div id="root"></div></body>\n</html>\n';
const KEYS = ['BOOK_PAGE_HTML', 'PUBLIC_BASE_URL', 'BOOK_ADDRESS', 'BOOK_BASE_URL', 'MAIL_FROM', 'HOTEL_ADDRESSES', 'HOTEL_BASE_URL'] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const NAME = 'book.creek-hotel.test';
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, U: Awaited<ReturnType<typeof provision>>;
let H: Hotel, G: Hotel;
let code = '', otherCode = '';
let GM: Record<string, string>;
let ipNo = 0, n = 0;
const sent: Array<{ to: string; text: string }> = [];
const zone = { cname: new Map<string, string[]>(), txt: new Map<string, string[]>() };
const dns: Dns = { cname: async (x) => zone.cname.get(x) ?? [], txt: async (x) => zone.txt.get(x) ?? [] };
const visitor = () => `10.12.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = Awaited<ReturnType<NestFastifyApplication['inject']>>;
const at = (host: string, url: string, headers: Record<string, string> = {}): Promise<Res> => app.inject({ method: 'GET', url, remoteAddress: visitor(), headers: { host, ...headers } });
const send = (method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload: unknown, headers: Record<string, string>): Promise<Res> =>
  app.inject({ method, url, remoteAddress: visitor(), payload: payload as object, headers });
const own = (h: Record<string, string> = H.O) => app.inject({ method: 'GET', url: '/v1/booking-page-address', headers: h });
const name = (host: string, h: Record<string, string> = H.OM) => send('PUT', '/v1/booking-page-address', { host }, h);
const check = (h: Record<string, string> = H.O) => send('POST', '/v1/booking-page-address/check', {}, h);
const setPage = async (X: Hotel, change: Record<string, unknown>) => { const s = await X.ok(X.call('GET', X.u('booking-page'))); return X.ok(X.call('PUT', X.u('booking-page'), { ...change, version: s.version })); };
const link = (html: string, rel: string) => new RegExp(`<link rel="${rel}" href="([^"]*)" />`).exec(html)?.[1] ?? null;
const meta = (html: string) => /<meta name="hos-business" content="([^"]*)" \/>/.exec(html)?.[1] ?? null;

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'ha-creek'); U = await provision(app, 'ha-other');
  H = await hotel(app, T, { std: 6 }); G = await hotel(app, U, { std: 3 });
  code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  otherCode = (await adminDb.selectFrom('property').select('code').where('id', '=', G.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  testClock.set(MORNING);
  await setPage(H, { state: 'ON' }); await setPage(G, { state: 'ON' });
  const gm = await addUser(T.tenantId, `ha-gm-${Date.now()}@test.local`); await assignRole(T.tenantId, gm, 'general_manager', 'PROPERTY', H.pid); GM = as(T.tenantId, gm, { mfa: true });
  const dir = mkdtempSync(join(tmpdir(), 'hos-book-')); writeFileSync(join(dir, 'book.html'), SHELL);
  process.env.BOOK_PAGE_HTML = join(dir, 'book.html'); process.env.PUBLIC_BASE_URL = 'https://stay.example';
  delete process.env.BOOK_ADDRESS; delete process.env.BOOK_BASE_URL; delete process.env.HOTEL_ADDRESSES; delete process.env.HOTEL_BASE_URL;
  process.env.MAIL_FROM = 'bookings@hotel.test';
  app.get(MailService).transport = { send: async (m) => { sent.push(m); return { id: `ha-${Date.now()}-${sent.length}` }; } };
  app.get(BookingAddresses).dns = dns;
});
afterAll(async () => {
  await app.close(); testClock.reset();
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('switched off (the default)', () => {
  it('offers nothing, and a hotel\'s name is never looked up', async () => {
    expect((await own()).json()).toEqual({ available: false, target: 'stay.example', canChange: true, address: null });
    const r = await name(NAME); expect(r.statusCode).toBe(409); expect(r.json().code).toBe('ADDRESSES_OFF');
    expect((await at(NAME, '/')).statusCode).toBe(404);
    expect((await at('stay.example', '/v1/public-domains/allowed?domain=' + NAME)).statusCode).toBe(404);
  });
});

describe('switched on', () => {
  beforeAll(() => { process.env.HOTEL_ADDRESSES = 'on'; });

  it('takes only a name under the hotel\'s own domain, as it may be typed', async () => {
    for (const bad of ['creekhotel.pk', 'https://creekhotel.pk/', 'stay.example', 'localhost', 'book..creek.pk', 'book.creek.pk:8443x', '-x.creek.pk', '']) {
      const r = await name(bad); expect(r.statusCode, bad).toBe(bad === '' ? 400 : 422);
    }
    const r = await name(`  HTTPS://Book.Creek-Hotel.Test./?x=1 `);
    expect(r.statusCode, r.body).toBe(200);
    const a = r.json().address;
    expect(a).toMatchObject({ host: NAME, status: 'PENDING', url: `https://${NAME}/`, problems: [], checkedAt: null, liveSince: null });
    expect(a.records[0]).toEqual({ type: 'CNAME', name: NAME, value: 'stay.example' });
    expect(a.records[1].type).toBe('TXT'); expect(a.records[1].name).toBe(`_stay360.${NAME}`); expect(a.records[1].value).toMatch(/^stay360-verify=[a-z2-7]{32}$/);
  });

  it('is the owner\'s to name, with a fresh second factor; a branch manager sees it and may check its records', async () => {
    expect((await name('book.other.test', H.O)).json().code).toBe('MFA_REQUIRED');
    const r = await name('book.other.test', GM); expect(r.statusCode).toBe(403);
    const seen = (await own(GM)).json(); expect(seen.canChange).toBe(false); expect(seen.address.host).toBe(NAME);
    expect((await check(GM)).statusCode).toBe(200);
    expect((await send('DELETE', '/v1/booking-page-address', {}, GM)).statusCode).toBe(403);
    // another business's staff see their own business's (none), never this one
    expect((await own(G.O)).json().address).toBeNull();
  });

  it('is nothing on the internet until its records are found', async () => {
    expect((await at(NAME, '/')).statusCode).toBe(404);
    expect((await at(NAME, `/${code}`)).statusCode).toBe(404);
    expect((await at('api:3000', `/v1/public-domains/allowed?domain=${NAME}`)).statusCode).toBe(404);
    expect((await H.ok(H.call('GET', H.u('booking-page')))).hotel).toBeNull();
    expect((await at('stay.example', `/book/ha-creek/${code}`)).statusCode).toBe(200);
  });

  it('says which record is missing, and turns LIVE once both are found', async () => {
    const proof = (await own()).json().address.records[1].value as string;
    let a = (await check()).json().address; expect(a.status).toBe('PENDING'); expect(a.problems).toEqual(['CNAME', 'TXT']); expect(a.checkedAt).not.toBeNull();
    zone.cname.set(NAME, ['elsewhere.example.']); zone.txt.set(`_stay360.${NAME}`, ['stay360-verify=not-it']);
    a = (await check()).json().address; expect(a.problems).toEqual(['CNAME', 'TXT']);
    zone.cname.set(NAME, ['Stay.Example.']);
    a = (await check()).json().address; expect(a.status).toBe('PENDING'); expect(a.problems).toEqual(['TXT']);
    zone.txt.set(`_stay360.${NAME}`, ['v=spf1 -all', proof]);
    a = (await check()).json().address; expect(a.status).toBe('LIVE'); expect(a.problems).toEqual([]); expect(a.liveSince).not.toBeNull();
    const audit = await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('action', 'like', 'booking_page.address%').execute();
    expect(audit.map((x) => x.action).sort()).toEqual(['booking_page.address', 'booking_page.address_live']);
  });

  it('lets the web server get a certificate for that name alone', async () => {
    const r = await at('api:3000', `/v1/public-domains/allowed?domain=${NAME}`); expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ allowed: true });
    for (const other of ['book.someone-else.test', 'stay.example', '', 'BOOK.CREEK-HOTEL.TEST.evil.test']) expect((await at('api:3000', `/v1/public-domains/allowed?domain=${other}`)).statusCode, other).toBe(404);
  });

  it('serves the hotel\'s pages at short addresses there, naming its business to the page', async () => {
    const all = await at(NAME, '/'); expect(all.statusCode).toBe(200);
    expect(meta(all.body)).toBe('ha-creek'); expect(link(all.body, 'canonical')).toBe(`https://${NAME}/`);
    const one = await at(NAME, `/${code.toUpperCase()}?lang=ur`); expect(one.statusCode).toBe(200);
    expect(meta(one.body)).toBe('ha-creek'); expect(link(one.body, 'canonical')).toBe(`https://${NAME}/${code}?lang=ur`);
    const stop = await at(NAME, '/stop-offers?t=abc.def'); expect(stop.statusCode).toBe(200); expect(stop.headers['x-robots-tag']).toBe('noindex');
    const none = await at(NAME, '/no-such-branch'); expect(none.statusCode).toBe(404); expect(meta(none.body)).toBe('ha-creek');
    // a /book/ address there goes on to the short one; another business's is no page there
    const r = await at(NAME, `/book/ha-creek/${code}?arrival=2026-11-10&lang=ur`); expect(r.statusCode).toBe(308); expect(r.headers.location).toBe(`/${code}?arrival=2026-11-10&lang=ur`);
    expect((await at(NAME, '/book/ha-creek')).headers.location).toBe('/');
    expect((await at(NAME, '/book/stop-offers?t=x')).headers.location).toBe('/stop-offers?t=x');
    expect((await at(NAME, `/book/ha-other/${otherCode}`)).statusCode).toBe(404);
    // on the system's own address those short addresses are nothing
    expect((await at('stay.example', `/${code}`)).statusCode).toBe(404);
    expect((await at('stay.example', '/')).statusCode).toBe(404);
  });

  it('sends links to the old address there, with what they carried; a manager\'s preview stays in the staff app', async () => {
    const r = await at('stay.example', `/book/ha-creek/${code}?arrival=2026-11-10&adults=2`);
    expect(r.statusCode).toBe(308); expect(r.headers.location).toBe(`https://${NAME}/${code}?arrival=2026-11-10&adults=2`);
    expect((await at('stay.example', '/book/ha-creek')).headers.location).toBe(`https://${NAME}/`);
    expect((await at('stay.example', `/book/ha-creek/${code}?preview=${H.pid}`)).statusCode).toBe(200);
    // another business is not moved
    expect((await at('stay.example', `/book/ha-other/${otherCode}`)).statusCode).toBe(200);
  });

  it('is that hotel\'s page and nothing else: no staff route, no sign-in, no other business', async () => {
    const offers = `/v1/public/ha-creek/${code}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`;
    expect((await at(NAME, offers)).statusCode).toBe(200);
    expect((await at(NAME, `/v1/public-business/ha-creek`)).statusCode).toBe(200);
    expect((await at(NAME, `/v1/public/ha-other/${otherCode}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`)).statusCode).toBe(404);
    expect((await at(NAME, `/v1/public-business/ha-other`)).statusCode).toBe(404);
    expect((await at(NAME, H.u('booking-page'), H.O)).statusCode).toBe(404);
    expect((await at(NAME, '/v1/booking-page-address', H.O)).statusCode).toBe(404);
    expect((await send('POST', '/v1/auth/login', { email: 'owner@ha-creek.test', password: 'x' }, { host: NAME })).statusCode).toBe(404);
    expect((await at(NAME, `/v1/media/${U.tenantId}/x.jpg`)).statusCode).toBe(404);
    expect((await at(NAME, '/v1/public-domains/allowed?domain=' + NAME)).statusCode).toBe(404);
  });

  it('gives the manager the new links, and the guest\'s emails lead there', async () => {
    const s = await H.ok(H.call('GET', H.u('booking-page')));
    expect(s.hotel).toEqual({ host: NAME, url: `https://${NAME}/${code}`, all: `https://${NAME}/` });
    expect(s.address).toBe(`/book/ha-creek/${code}`);                      // the preview, in the staff app

    const page = { origin: `https://${NAME}`, host: NAME };
    const found = await at(NAME, `/v1/public/ha-creek/${code}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`);
    const offer = (found.json().offers as Array<{ roomType: { name: string }; priceToken: string; total: string }>).find((o) => o.roomType.name === 'STD')!;
    const h = await send('POST', `/v1/public/ha-creek/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, page);
    expect(h.statusCode, h.body).toBe(201);
    const token = h.json().token as string;
    const guest = { fullName: 'Sana Iqbal', phone: `0303 ${String(4000000 + ++n).slice(-7)}`, email: `sana${n}@example.com`, nationality: 'PK', offers: true };
    expect((await send('PATCH', `/v1/public/ha-creek/${code}/holds/${token}/guest`, guest, page)).statusCode).toBe(200);
    const x = await send('POST', `/v1/public/ha-creek/${code}/holds/${token}/confirm`, { pay: 'AT_HOTEL', total: offer.total }, page);
    expect(x.statusCode, x.body).toBe(200);
    // the page's origin is let through only on its own name; another origin is still refused
    const evil = await send('POST', `/v1/public/ha-creek/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, { origin: 'https://book.someone-else.test' });
    expect(evil.statusCode).toBe(403); expect(evil.json().code).toBe('ORIGIN_NOT_ALLOWED');
    const staff = await send('PUT', H.u('booking-page'), { holdMinutes: 20, version: s.version }, { ...H.O, origin: `https://${NAME}` });
    expect(staff.statusCode).toBe(403); expect(staff.json().code).toBe('ORIGIN_NOT_ALLOWED');

    await app.get(OutboxRelay).drain(); await app.get(BookingEmails).round();
    const m = sent.find((e) => e.to === guest.email)!;
    expect(m.text).toContain(`https://${NAME}/stop-offers?t=`);
    expect(m.text).toContain('https://stay.example/#/b/');               // the guest's own page stays in the staff app
    expect(m.text).not.toContain('/book/');
  });

  it('cannot be taken by another business', async () => {
    const r = await name(NAME, G.OM); expect(r.statusCode).toBe(409); expect(r.json().code).toBe('ADDRESS_TAKEN');
    expect((await name(NAME.toUpperCase(), G.OM)).json().code).toBe('ADDRESS_TAKEN');
  });

  it('stops at once when the business closes', async () => {
    const was = (await adminDb.selectFrom('tenant').select('status').where('id', '=', T.tenantId).executeTakeFirstOrThrow()).status;
    await adminDb.updateTable('tenant').set({ status: 'SUSPENDED' }).where('id', '=', T.tenantId).execute();
    try {
      await name(NAME);                                                     // the same name again changes nothing, and forgets what was looked up
      expect((await at(NAME, '/')).statusCode).toBe(404);
      expect((await at('api:3000', `/v1/public-domains/allowed?domain=${NAME}`)).statusCode).toBe(404);
    } finally { await adminDb.updateTable('tenant').set({ status: was }).where('id', '=', T.tenantId).execute(); }
  });

  it('can be named afresh, and stopped: links lead back to the system\'s address', async () => {
    await H.ok(name('book2.creek-hotel.test'));
    const a = (await own()).json().address; expect(a).toMatchObject({ host: 'book2.creek-hotel.test', status: 'PENDING', problems: [] });
    expect((await at(NAME, '/')).statusCode).toBe(404);
    expect((await at('stay.example', `/book/ha-creek/${code}`)).statusCode).toBe(200);
    expect((await send('DELETE', '/v1/booking-page-address', {}, H.OM)).statusCode).toBe(204);
    expect((await own()).json().address).toBeNull();
    expect((await H.ok(H.call('GET', H.u('booking-page')))).hotel).toBeNull();
    // now free for another business
    expect((await name(NAME, G.OM)).statusCode).toBe(200);
    expect((await send('DELETE', '/v1/booking-page-address', {}, G.OM)).statusCode).toBe(204);
  });

  it('can be served without HTTPS on a developer\'s machine (the browser test)', async () => {
    process.env.HOTEL_BASE_URL = 'http://{host}:3001';
    try {
      await H.ok(name(NAME));
      zone.txt.set(`_stay360.${NAME}`, [(await own()).json().address.records[1].value]);
      expect((await check()).json().address.status).toBe('LIVE');
      expect(link((await at(`${NAME}:3001`, `/${code}`)).body, 'canonical')).toBe(`http://${NAME}:3001/${code}`);
      const found = await at(`${NAME}:3001`, `/v1/public/ha-creek/${code}/offers?arrival=2026-11-12&departure=2026-11-13&adults=2`);
      const offer = (found.json().offers as Array<{ priceToken: string }>)[0]!;
      const h = await send('POST', `/v1/public/ha-creek/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, { origin: `http://${NAME}:3001`, host: `${NAME}:3001` });
      expect(h.statusCode, h.body).toBe(201);
      expect((await send('DELETE', `/v1/public/ha-creek/${code}/holds/${h.json().token}`, {}, { origin: `http://${NAME}:3001`, host: `${NAME}:3001` })).statusCode).toBeLessThan(300);
    } finally { delete process.env.HOTEL_BASE_URL; await send('DELETE', '/v1/booking-page-address', {}, H.OM); }
  });
});

describe('a name another business typed first (D-101)', () => {
  const LAGOON = 'book.lagoon-hotel.test';
  beforeAll(() => { process.env.HOTEL_ADDRESSES = 'on'; });

  it('takes nothing from the hotel that proves it: the first to type a name does not hold it, and is not told who else did', async () => {
    // ha-other types the lagoon's name first, and points it to the system; it cannot add the lagoon's proof
    const first = await name(LAGOON, G.OM); expect(first.statusCode, first.body).toBe(200);
    zone.cname.set(LAGOON, ['stay.example.']);
    // the lagoon's owner (ha-creek here) types its own name: accepted, with a proof of its own
    const mine = await name(LAGOON, H.OM); expect(mine.statusCode, mine.body).toBe(200);
    const proof = mine.json().address.records[1].value as string;
    expect(proof).not.toBe(first.json().address.records[1].value);
    expect((await at(LAGOON, '/')).statusCode).toBe(404);                         // waiting: no page, and no business named
    expect(meta((await at(LAGOON, '/')).body)).toBeNull();
    // the domain's owner adds the lagoon's proof: the lagoon's check turns it LIVE; the other business's never can
    zone.txt.set(`_stay360.${LAGOON}`, [proof]);
    expect((await check(H.O)).json().address).toMatchObject({ host: LAGOON, status: 'LIVE', problems: [] });
    expect((await check(G.O)).json().address).toMatchObject({ host: LAGOON, status: 'PENDING', problems: ['TXT'] });
    expect(meta((await at(LAGOON, '/')).body)).toBe('ha-creek');
    expect((await at('api:3000', `/v1/public-domains/allowed?domain=${LAGOON}`)).json()).toEqual({ allowed: true });
    // a LIVE name is on the internet for all to see: only then is it "taken"
    const again = await name('book2.lagoon-hotel.test', G.OM); expect(again.statusCode).toBe(200);
    expect((await name(LAGOON, G.OM)).json().code).toBe('ADDRESS_TAKEN');
    // even if both proofs were there, only one business can have the name LIVE
    await H.ok(name('book2.lagoon-hotel.test'));
    zone.cname.set('book2.lagoon-hotel.test', ['stay.example.']);
    const gProof = (await own(G.O)).json().address.records[1].value as string, hProof = (await own()).json().address.records[1].value as string;
    zone.txt.set('_stay360.book2.lagoon-hotel.test', [gProof, hProof]);
    expect((await check(G.O)).json().address.status).toBe('LIVE');
    const late = await check(H.O); expect(late.statusCode).toBe(409); expect(late.json().code).toBe('ADDRESS_TAKEN');
    expect((await own()).json().address).toMatchObject({ host: 'book2.lagoon-hotel.test', status: 'PENDING', problems: [] });
    for (const h of [H.OM, G.OM]) expect((await send('DELETE', '/v1/booking-page-address', {}, h)).statusCode).toBe(204);
  });
});

describe('a LIVE name that stops leading here (D-106), its origin (D-107), and names one after another (D-108)', () => {
  const REEF = 'book.reef-hotel.test';
  const HOUR = 60 * 60_000;
  const job = () => app.get(PlatformJobs).recheckAddresses();
  const old = () => at('stay.example', `/book/ha-creek/${code}`);
  beforeAll(() => { process.env.HOTEL_ADDRESSES = 'on'; });
  afterAll(async () => { testClock.set(MORNING); zone.cname.delete(REEF); await send('DELETE', '/v1/booking-page-address', {}, H.OM); });

  it('stops being used when two checks an hour apart find the name no longer pointing here; links lead to the system\'s address again', async () => {
    testClock.set(MORNING);
    const r = await name(REEF, H.OM); expect(r.statusCode, r.body).toBe(200);
    zone.cname.set(REEF, ['stay.example.']); zone.txt.set(`_stay360.${REEF}`, [r.json().address.records[1].value]);
    expect((await check()).json().address.status).toBe('LIVE');
    expect((await old()).statusCode).toBe(308);
    // the hotel's domain lapses, or it is pointed elsewhere: one check is not enough, as DNS answers differ for a while after a change
    zone.cname.set(REEF, ['parked.registrar.example.']);
    let a = (await check()).json().address;
    expect(a).toMatchObject({ status: 'LIVE', problems: ['CNAME'], missingSince: new Date(MORNING).toISOString(), lapsesAt: new Date(MORNING + HOUR).toISOString() });
    expect((await old()).statusCode).toBe(308);
    testClock.set(MORNING + HOUR - 60_000);
    expect((await check()).json().address).toMatchObject({ status: 'LIVE', missingSince: new Date(MORNING).toISOString() });
    // an hour on, still not pointing here: no longer used. The links lead to the system's page address, no certificate, no page there
    testClock.set(MORNING + HOUR);
    a = (await check()).json().address;
    expect(a).toMatchObject({ host: REEF, status: 'PENDING', problems: ['CNAME'], liveSince: null, missingSince: null });
    expect((await old()).statusCode).toBe(200);
    expect((await at('api:3000', `/v1/public-domains/allowed?domain=${REEF}`)).statusCode).toBe(404);
    expect((await at(REEF, '/')).statusCode).toBe(404);
    const lapsed = await adminDb.selectFrom('audit_log').select(['before', 'after']).where('tenant_id', '=', T.tenantId).where('action', '=', 'booking_page.address_lapsed').execute();
    expect(lapsed).toHaveLength(1);
    expect(lapsed[0]!.after).toMatchObject({ host: REEF, status: 'PENDING', problems: ['CNAME'] });
    // pointed here again, the owner's check makes it LIVE again
    zone.cname.set(REEF, ['stay.example.']);
    expect((await check()).json().address).toMatchObject({ status: 'LIVE', problems: [], missingSince: null });
    expect((await old()).statusCode).toBe(308);
  });

  it('is checked again every hour by a background job, which forgets a name that came back within the hour', async () => {
    testClock.set(MORNING + 2 * HOUR);
    zone.cname.delete(REEF);
    await job();
    expect((await own()).json().address).toMatchObject({ status: 'LIVE', problems: ['CNAME'], missingSince: new Date(MORNING + 2 * HOUR).toISOString() });
    testClock.set(MORNING + 2.5 * HOUR); zone.cname.set(REEF, ['stay.example.']);
    await job();
    expect((await own()).json().address).toMatchObject({ status: 'LIVE', problems: [], missingSince: null });
    zone.cname.delete(REEF);
    await job();
    testClock.set(MORNING + 3.5 * HOUR - 60_000); await job();
    expect((await own()).json().address.status).toBe('LIVE');               // 59 minutes since it went this time
    testClock.set(MORNING + 3.5 * HOUR); await job();
    expect((await own()).json().address).toMatchObject({ status: 'PENDING', problems: ['CNAME'] });
    expect((await old()).statusCode).toBe(200);
    // the TXT proof alone gone: the name still leads here, and stays in use (the screen says so)
    zone.cname.set(REEF, ['stay.example.']);
    expect((await check()).json().address.status).toBe('LIVE');
    zone.txt.delete(`_stay360.${REEF}`);
    testClock.set(MORNING + 6 * HOUR); await job(); testClock.set(MORNING + 8 * HOUR); await job();
    expect((await own()).json().address).toMatchObject({ status: 'LIVE', problems: ['TXT'], missingSince: null });
  });

  it('lets the page\'s own origin send to the page\'s routes only: not to sign-in or the other public routes (D-107)', async () => {
    expect((await own()).json().address.status).toBe('LIVE');
    const origin = `https://${REEF}`;
    const reg = await send('POST', '/v1/oauth/register', { redirect_uris: ['https://client.example/cb'], client_name: 'x' }, { origin, 'content-type': 'application/json' });
    expect(reg.statusCode, reg.body).toBe(403); expect(reg.json().code).toBe('ORIGIN_NOT_ALLOWED');
    const login = await send('POST', '/v1/auth/login', { email: 'nobody@test.local', password: 'not-a-password' }, { origin, 'content-type': 'application/json' });
    expect(login.statusCode, login.body).toBe(403); expect(login.json().code).toBe('ORIGIN_NOT_ALLOWED');
    // and the page's own routes, from that origin, as before: a hold on its branch
    const found = await at('stay.example', `/v1/public/ha-creek/${code}/offers?arrival=2026-11-12&departure=2026-11-13&adults=2`);
    const offer = (found.json().offers as Array<{ priceToken: string }>)[0]!;
    const h = await send('POST', `/v1/public/ha-creek/${code}/holds`, { rooms: [{ priceToken: offer.priceToken }] }, { origin, 'content-type': 'application/json' });
    expect(h.statusCode, h.body).toBe(201);
    expect((await send('DELETE', `/v1/public/ha-creek/${code}/holds/${h.json().token}`, {}, { origin })).statusCode).toBeLessThan(300);
  });

  it('takes at most five different names for one business in a week; a name it had before may come back (D-108)', async () => {
    const V = await provision(app, 'ha-names'); const K = await hotel(app, V, { std: 2 });
    for (let i = 1; i <= 5; i++) { const r = await name(`book.names-${i}.test`, K.OM); expect(r.statusCode, r.body).toBe(200); }
    const sixth = await name('book.names-6.test', K.OM);
    expect(sixth.statusCode).toBe(429); expect(sixth.json().code).toBe('TOO_MANY_ADDRESSES');
    expect((await own(K.O)).json().address.host).toBe('book.names-5.test');   // nothing changed
    expect((await name('book.names-2.test', K.OM)).statusCode).toBe(200);    // one it had this week
    // removing and naming again does not get round it
    expect((await send('DELETE', '/v1/booking-page-address', {}, K.OM)).statusCode).toBe(204);
    expect((await name('book.names-7.test', K.OM)).json().code).toBe('TOO_MANY_ADDRESSES');
    // another business is not held back by this one
    expect((await name('book.names-7.test', G.OM)).statusCode).toBe(200);
    await send('DELETE', '/v1/booking-page-address', {}, G.OM);
  });
});
