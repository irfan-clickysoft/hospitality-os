import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { BookingHoldService } from '../src/booking-page/holds.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { currentTenant } from '../src/tenancy/tenant-context.js';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page's hold (docs/booking-page.md, step 2): the rooms a visitor chose leave sale while they give their details, and come back when the
// hold ends. Standard rooms: 15, so web holds may take 3 of them on a night; deluxe: 2, so 1. The hotel's day is 1 November 2026, 11:00 in Karachi.
const MORNING = Date.parse('2026-11-01T06:00:00Z');
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, X: Awaited<ReturnType<typeof provision>>;
let H: Hotel, other: Hotel;
let page: string, otherPage: string;
let ipNo = 0;
const visitor = () => `10.1.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; json: () => any };
const get = (url: string, ip = visitor()): Promise<Res> => app.inject({ method: 'GET', url, remoteAddress: ip });
const offer = async (type: string, arrival: string, departure: string, ip = visitor(), at = page) => {
  const r = await get(`${at}/offers?arrival=${arrival}&departure=${departure}&adults=2`, ip); expect(r.statusCode, r.body).toBe(200);
  const o = (r.json().offers as Array<{ roomType: { name: string }; priceToken: string }>).find((x) => x.roomType.name === type);
  expect(o, `${type} ${arrival} offered`).toBeTruthy(); return o!.priceToken;
};
const hold = (tokens: string[], ip = visitor(), at = page): Promise<Res> => app.inject({ method: 'POST', url: `${at}/holds`, remoteAddress: ip, payload: { rooms: tokens.map((priceToken) => ({ priceToken })) } });
const held = async (r: Promise<Res>) => { const x = await r; expect(x.statusCode, x.body).toBe(201); return x.json() as { token: string; status: string; secondsLeft: number; rooms: any[] }; };
const refused = async (r: Promise<Res>, status: number, code: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(code); };
const release = (token: string, at = page) => app.inject({ method: 'DELETE', url: `${at}/holds/${token}`, remoteAddress: visitor() });
const night = async (type: string, d: string) => { const n = await H.day(type, d); return { held: n.held, available: n.physical - n.out_of_order - n.out_of_service - n.blocked - n.reserved - n.held + n.overbook_limit }; };
const clean = async () => expect((await H.check()).issues).toEqual([]);
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await h.ok(h.call('GET', h.u('booking-page'))); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
// the job ends the due holds of every business, and other test files hold rooms in this same database at the same test time:
// what it ends in this file's two businesses is counted apart, so a count here is exact
let endedHere = 0;
const job = async () => { const before = endedHere; await app.get(PlatformJobs).expireWebHolds(); return { expired: endedHere - before }; };

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bh-sunset'); X = await provision(app, 'bh-other');
  const holds = app.get(BookingHoldService); const expire = holds.expire.bind(holds);
  holds.expire = async () => { const r = await expire(); if ([T.tenantId, X.tenantId].includes(currentTenant().tenantId)) endedHere += r.expired; return r; };
  H = await hotel(app, T, { std: 15, dlx: 2 }); other = await hotel(app, X);
  const codeOf = async (h: Hotel) => (await adminDb.selectFrom('property').select('code').where('id', '=', h.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bh-sunset/${await codeOf(H)}`; otherPage = `/v1/public/bh-other/${await codeOf(other)}`;
  testClock.set(MORNING);
  await setPage(H, { state: 'ON' }); await setPage(other, { state: 'ON' });
});
afterEach(async () => { testClock.set(MORNING); });
afterAll(async () => { testClock.reset(); await app.close(); });

describe('a hold', () => {
  it('takes the rooms at once, shows what was chosen, and gives them back when the visitor goes back', async () => {
    const before = await night('STD', '2026-11-10');
    const h = await held(hold([await offer('STD', '2026-11-10', '2026-11-12')]));
    expect(h.token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(h).toMatchObject({ status: 'ACTIVE', secondsLeft: 900, currency: 'PKR', rooms: [{ roomType: { name: 'STD' }, price: { name: 'BAR' }, arrival: '2026-11-10', departure: '2026-11-12', adults: 2, children: 0, beforeTax: '20000.00' }] });
    expect(await night('STD', '2026-11-10')).toEqual({ held: before.held + 1, available: before.available - 1 });       // the count falls at the hold (L TC-05)
    expect((await night('STD', '2026-11-11')).held).toBe(before.held + 1);
    expect((await night('STD', '2026-11-12')).held).toBe(before.held);
    await clean();                                                                                                        // the hourly check counts web holds
    const moves = await adminDb.selectFrom('inventory_movement').select(['cause', 'ref_type']).where('property_id', '=', H.pid).where('ref_type', '=', 'booking_hold').execute();
    expect(moves.map((m) => m.cause)).toEqual(['HOLD', 'HOLD']);

    const seen = await get(`${page}/holds/${h.token}`); expect(seen.statusCode).toBe(200); expect(seen.json()).toMatchObject({ status: 'ACTIVE', rooms: [{ roomType: { name: 'STD' } }] });
    expect((await release(h.token)).statusCode).toBe(204);
    expect(await night('STD', '2026-11-10')).toEqual(before);
    expect((await get(`${page}/holds/${h.token}`)).json().status).toBe('RELEASED');
    expect((await release(h.token)).statusCode).toBe(204);                                                               // once ended, it stays ended
    expect(await night('STD', '2026-11-10')).toEqual(before);
    await clean();
  });

  it('is found only by its own token, at its own branch, and keeps neither the token nor the visitor\'s address', async () => {
    const ip = visitor(); const h = await held(hold([await offer('STD', '2026-11-10', '2026-11-11')], ip));
    expect((await get(`${page}/holds/${'A'.repeat(22)}`)).statusCode).toBe(404);
    expect((await get(`${page}/holds/not-a-token`)).statusCode).toBe(404);
    expect((await get(`${otherPage}/holds/${h.token}`)).statusCode).toBe(404);
    expect((await release(h.token, otherPage)).statusCode).toBe(404);
    const row = await adminDb.selectFrom('booking_hold').selectAll().where('property_id', '=', H.pid).orderBy('created_at', 'desc').executeTakeFirstOrThrow();
    expect(JSON.stringify(row)).not.toContain(h.token); expect(JSON.stringify(row)).not.toContain(ip);
    await release(h.token);
  });

  it('runs out after the page\'s hold time, and its rooms are back within a minute', async () => {
    const before = await night('STD', '2026-11-12');
    const h = await held(hold([await offer('STD', '2026-11-12', '2026-11-13')]));
    testClock.set(MORNING + 14 * 60_000); expect(await job()).toEqual({ expired: 0 });
    expect((await night('STD', '2026-11-12')).held).toBe(before.held + 1);
    testClock.set(MORNING + 15 * 60_000);
    expect((await get(`${page}/holds/${h.token}`)).json()).toMatchObject({ status: 'EXPIRED', secondsLeft: 0 });         // the page says so at once
    const endedBefore = endedHere;
    await Promise.all([job(), job(), job()]);                                                                              // three servers at once end it once
    expect(endedHere - endedBefore).toBe(1);
    expect(await night('STD', '2026-11-12')).toEqual(before);
    expect((await get(`${page}/holds/${h.token}`)).json().status).toBe('EXPIRED');
    expect((await release(h.token)).statusCode).toBe(204);
    expect(await night('STD', '2026-11-12')).toEqual(before);
    await clean();
  });

  it('for several rooms takes all of them or none', async () => {
    const std = await offer('STD', '2026-11-20', '2026-11-21'), dlx = await offer('DLX', '2026-11-20', '2026-11-21');
    for (let k = 0; k < 2; k++) await H.book({ type: 'DLX', arrival: '2026-11-20', departure: '2026-11-21' });      // the desk sells both deluxe rooms meanwhile
    const before = await night('STD', '2026-11-20');
    await refused(hold([std, dlx]), 409, 'NOT_AVAILABLE');
    expect(await night('STD', '2026-11-20')).toEqual(before);
    await clean();
  });
});

describe('limits', () => {
  it('12 guests holding the last 3 rooms at once get exactly 3 holds', async () => {
    for (let k = 0; k < 12; k++) await H.book({ type: 'STD', arrival: '2026-11-15', departure: '2026-11-16' });
    expect((await night('STD', '2026-11-15')).available).toBe(3);
    const token = await offer('STD', '2026-11-15', '2026-11-16');
    const tries = await Promise.all(Array.from({ length: 12 }, () => hold([token])));
    const won = tries.filter((r) => r.statusCode === 201);
    expect(won.length).toBe(3);
    for (const r of tries.filter((x) => x.statusCode !== 201)) { expect(r.statusCode, r.body).toBe(409); expect(['NOT_AVAILABLE', 'ROOMS_BUSY']).toContain(r.json().code); }
    expect(await night('STD', '2026-11-15')).toEqual({ held: 3, available: 0 });
    await clean();
    for (const r of won) await release(r.json().token);
    expect((await night('STD', '2026-11-15')).available).toBe(3);
  });

  it('web holds take at most a fifth of a room type\'s rooms on a night, and always one', async () => {
    const std = await offer('STD', '2026-11-25', '2026-11-27');
    const mine = [await held(hold([std])), await held(hold([std])), await held(hold([std]))];
    await refused(hold([await offer('STD', '2026-11-26', '2026-11-27')]), 409, 'ROOMS_BUSY');                         // 3 of 15 on the 26th already
    const later = await held(hold([await offer('STD', '2026-11-27', '2026-11-28')]));                               // the next night is free of web holds
    const dlx = await offer('DLX', '2026-11-25', '2026-11-26');
    const one = await held(hold([dlx]));
    await refused(hold([dlx]), 409, 'ROOMS_BUSY');                                                                   // 1 of 2
    expect((await night('DLX', '2026-11-25')).available).toBe(1);                                                   // still for sale at the desk
    for (const h of [...mine, later, one]) await release(h.token);
    await clean();
  });

  it('one guest may hold every room the search offered them, past the web share; beside other guests\' holds the share still holds', async () => {
    // At the branch's share for bookings not yet paid (50%, the owner's decision 2; booking-unpaid.test.ts) the search offers one deluxe room
    // of the two, and a hold of both is refused; this test is about the share for holds, so it runs with that share at 100%.
    const r = await get(`${page}/offers?arrival=2026-11-29&departure=2026-11-30&adults=2`, visitor());
    expect((r.json().offers as Array<{ roomType: { name: string }; roomsLeft: number }>).find((x) => x.roomType.name === 'DLX')?.roomsLeft).toBe(1);
    const first = await offer('DLX', '2026-11-29', '2026-11-30');
    await refused(hold([first, first]), 409, 'FULL_ONLINE');
    await setPage(H, { unpaidSharePct: 100 });
    const dlx = await offer('DLX', '2026-11-29', '2026-11-30');
    const both = await held(hold([dlx, dlx]));                                                                        // both deluxe rooms, one guest
    expect((await night('DLX', '2026-11-29')).available).toBe(0);
    await release(both.token);
    const std = await offer('STD', '2026-11-29', '2026-11-30');
    const three = await held(hold([std, std, std]));                                                                  // 3 of 15, one guest
    await refused(hold([std]), 409, 'ROOMS_BUSY');                                                                   // another guest beside them
    await release(three.token);
    const one = await held(hold([std]));
    await refused(hold([std, std, std]), 409, 'ROOMS_BUSY');                                                         // 3 more beside 1 already held: past the share
    expect((await night('STD', '2026-11-29')).held).toBe(1);
    await release(one.token);
    await setPage(H, { unpaidSharePct: 50 });
    await clean();
  });

  it('a visitor holds at most 3 rooms at once, on every server', async () => {
    const ip = visitor();
    const weeks = ['2026-12-01', '2026-12-08', '2026-12-15', '2026-12-22', '2026-12-29'];
    const tokens = []; for (const w of weeks) tokens.push(await offer('STD', w, `2026-12-${String(Number(w.slice(8)) + 1).padStart(2, '0')}`, ip));
    const tries = await Promise.all(tokens.map((t) => hold([t], ip)));
    expect(tries.filter((r) => r.statusCode === 201).length).toBe(3);
    for (const r of tries.filter((x) => x.statusCode !== 201)) { expect(r.statusCode).toBe(429); expect(r.json().code).toBe('TOO_MANY_HOLDS'); }
    const first = tries.find((r) => r.statusCode === 201)!.json().token as string;
    await release(first);
    const again = await held(hold([tokens[tries.findIndex((r) => r.statusCode !== 201)]!], ip));                    // one ended: one more may be held
    await held(hold([await offer('STD', '2026-12-05', '2026-12-06')]));                                              // another visitor is not held back
    for (const r of tries.filter((x) => x.statusCode === 201).slice(1)) await release(r.json().token);
    await release(again.token);
  });

  it('a visitor may hold a few rooms in one booking, up to the page\'s largest', async () => {
    const t = await offer('STD', '2026-12-02', '2026-12-03');
    const h = await held(hold([t, t]));
    expect(h.rooms.length).toBe(2);
    expect((await night('STD', '2026-12-02')).held).toBe(2);
    await release(h.token);
    await refused(hold([t, t, t, t]), 422, 'TOO_MANY_ROOMS');
  });
});

describe('only what the page offered', () => {
  it('refuses prices the page did not give, and stays it would not take', async () => {
    const good = await offer('STD', '2026-11-10', '2026-11-11');
    await refused(hold(['x'.repeat(40)]), 422, 'QUOTE_INVALID');
    await refused(hold([`${good.split('.')[0]}.${'A'.repeat(43)}`]), 422, 'QUOTE_INVALID');                         // a changed signature
    await refused(hold([await offer('STD', '2026-11-10', '2026-11-11', visitor(), otherPage)]), 422, 'QUOTE_INVALID');   // another business's price
    const desk = async (body: Record<string, unknown>) => ((await H.ok(H.call('POST', H.u('quotes'), { arrival: '2026-11-10', departure: '2026-11-11', adults: 2, ...body }))).options as any[]).find((x) => x.roomType.code === 'STD').quoteToken as string;
    await refused(hold([await desk({ discountPct: 10 })]), 422, 'QUOTE_INVALID');                                   // a discount given at the desk
    await refused(hold([await desk({ channel: 'PHONE' })]), 422, 'QUOTE_INVALID');
    await refused(hold([good, await offer('STD', '2026-11-11', '2026-11-12')]), 422, 'MIXED_STAYS');
    testClock.set(MORNING + 16 * 60_000);
    await refused(hold([good]), 422, 'QUOTE_INVALID');                                                               // the price has expired
  });

  it('keeps the page\'s rules at the moment of the hold: tonight closes at 18:00', async () => {
    testClock.set(Date.parse('2026-11-01T12:50:00Z'));                                                                // 17:50 in Karachi
    const tonight = await offer('STD', '2026-11-01', '2026-11-02');
    testClock.set(Date.parse('2026-11-01T13:01:00Z'));
    await refused(hold([tonight]), 409, 'SAME_DAY_CLOSED');
  });

  it('a page that is not ON takes no holds, and looks like no page at all', async () => {
    const t = await offer('STD', '2026-11-10', '2026-11-11');
    await setPage(H, { state: 'PAUSED' });
    const r = await hold([t]); expect(r.statusCode).toBe(404); expect(r.json().code).toBe('NOT_FOUND');
    await setPage(H, { state: 'ON' });
  });
});
