import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The owner's decision of 28 December 2026 (docs/booking-page-security.md, T2): bookings made on the page with nothing paid yet, with its open
// holds, take at most the manager's share of a room type on any night (50% to start, always at least one room). Past it, the page shows the room
// as full; the desk still sells it. Standard rooms: 4, so two bookings with nothing paid fill the page's share; deluxe: 2, so one.
// The hotel's day is 1 November 2026, 11:00 in Karachi; BAR asks one night's advance.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let page: string;
let accountId: string;
let ipNo = 0, n = 0;
const visitor = () => `10.9.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; json: () => any };
const inject = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Res> => app.inject({ method, url, remoteAddress: visitor(), payload: payload as object | undefined });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const refused = async (r: Promise<Res>, status: number, code: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(code); return x.json(); };
type Found = { offers: Array<{ roomType: { name: string }; price: { name: string }; priceToken: string; total: string; roomsLeft: number; fewLeft: boolean }>; unavailable: { code: string } | null };
const search = (arrival: string, departure: string): Promise<Found> => ok(inject('GET', `${page}/offers?arrival=${arrival}&departure=${departure}&adults=2`));
const offered = async (type: string, arrival: string, departure: string) => (await search(arrival, departure)).offers.find((o) => o.roomType.name === type && o.price.name === 'BAR') ?? null;
const hold = (token: string) => inject('POST', `${page}/holds`, { rooms: [{ priceToken: token }] });
const me = () => ({ fullName: 'Bilal Ahmed', phone: `0301 ${String(3000000 + ++n).slice(-7)}`, email: `bilal${n}@example.com`, nationality: 'PK' });
/** A booking made on the page, from a search to the confirmation, as a guest makes it. */
const book = async (type: string, arrival: string, departure: string, pay: 'AT_HOTEL' | 'TRANSFER' = 'AT_HOTEL') => {
  const o = await offered(type, arrival, departure); expect(o, `${type} ${arrival} offered`).toBeTruthy();
  const h = await ok(hold(o!.priceToken), 201) as { token: string };
  await ok(inject('PATCH', `${page}/holds/${h.token}/guest`, me()));
  const x = await ok(inject('POST', `${page}/holds/${h.token}/confirm`, { pay, total: o!.total }));
  return (await adminDb.selectFrom('reservation').select(['id', 'status', 'deposit_paid_minor']).where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', x.confirmationNo).executeTakeFirstOrThrow());
};
const setPage = async (change: Record<string, unknown>) => { const s = await H.ok(H.call('GET', H.u('booking-page'))); return H.ok(H.call('PUT', H.u('booking-page'), { ...change, version: s.version })); };
const heldOn = async (type: string, d: string) => (await H.day(type, d)).held;

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bu-sunset');
  H = await hotel(app, T, { std: 4, dlx: 2, depositNights: 1 });
  const code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bu-sunset/${code}`;
  testClock.set(MORNING);
  accountId = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678', ownerType: 'COMPANY' }, H.OM))).id;
  await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
  await setPage({ state: 'ON' });
});
afterAll(async () => {
  expect(await adminDb.selectFrom('booking_hold').select('id').where('property_id', '=', H.pid).where('status', '=', 'ACTIVE').execute()).toEqual([]);
  await app.close(); testClock.reset();
});

describe('the share of rooms for bookings with nothing paid', () => {
  it('is 50% until the manager changes it, from 1% to 100%', async () => {
    expect(await H.ok(H.call('GET', H.u('booking-page')))).toMatchObject({ unpaidSharePct: 50 });
    const s = await H.ok(H.call('GET', H.u('booking-page')));
    for (const bad of [0, 101, 12.5]) await H.refused(H.call('PUT', H.u('booking-page'), { unpaidSharePct: bad, version: s.version }), 400, 'VALIDATION_FAILED');
    expect(await setPage({ unpaidSharePct: 75 })).toMatchObject({ unpaidSharePct: 75 });
    const audit = await adminDb.selectFrom('audit_log').select(['before', 'after']).where('tenant_id', '=', T.tenantId).where('action', '=', 'booking_page.change').where('property_id', '=', H.pid).orderBy('occurred_at', 'desc').executeTakeFirstOrThrow();
    expect(audit).toMatchObject({ before: { unpaidSharePct: 50 }, after: { unpaidSharePct: 75 } });
    await setPage({ unpaidSharePct: 50 });
  });

  it('once full, shows the room as full on the page and refuses a hold from an earlier search, while the desk still sells it', async () => {
    const early = await offered('STD', '2026-11-10', '2026-11-11');
    expect(early).toMatchObject({ roomsLeft: 2, fewLeft: false });                  // 4 rooms, half of them for bookings not yet paid; never "few left" for that alone
    await book('STD', '2026-11-10', '2026-11-11');
    expect(await offered('STD', '2026-11-10', '2026-11-11')).toMatchObject({ roomsLeft: 1 });
    const late = await offered('STD', '2026-11-10', '2026-11-11');
    await book('STD', '2026-11-10', '2026-11-11');

    expect(await offered('STD', '2026-11-10', '2026-11-11')).toBeNull();              // two rooms are still free: only the hotel can sell them now
    expect(await offered('DLX', '2026-11-10', '2026-11-11')).toMatchObject({ roomsLeft: 1 });
    expect(await offered('STD', '2026-11-09', '2026-11-11')).toBeNull();              // a stay with that night in it
    expect(await offered('STD', '2026-11-11', '2026-11-12')).toMatchObject({ roomsLeft: 2 });   // the next night is not touched

    const before = await heldOn('STD', '2026-11-10');
    for (const t of [early!.priceToken, late!.priceToken]) await refused(hold(t), 409, 'FULL_ONLINE');
    expect(await heldOn('STD', '2026-11-10')).toBe(before);                          // the refused hold took nothing
    const desk = await H.book({ type: 'STD', arrival: '2026-11-10', departure: '2026-11-11' });
    expect(await H.status(desk.id)).toBe('CONFIRMED');
    expect((await H.check()).issues).toEqual([]);
  });

  it('frees a room once anything is paid on a booking, or it is cancelled', async () => {
    const a = await book('STD', '2026-11-14', '2026-11-15'); await book('STD', '2026-11-14', '2026-11-15');
    expect(await offered('STD', '2026-11-14', '2026-11-15')).toBeNull();
    await H.openCash();
    await H.ok(app.inject({ method: 'POST', url: H.u(`reservations/${a.id}/payments`), headers: { ...H.O, 'idempotency-key': `bu-pay-${++n}` }, payload: { method: 'CASH', kind: 'DEPOSIT', amount: '2000' } }), 201);
    expect(Number((await adminDb.selectFrom('reservation').select('deposit_paid_minor').where('id', '=', a.id).executeTakeFirstOrThrow()).deposit_paid_minor)).toBe(200000);
    expect(await offered('STD', '2026-11-14', '2026-11-15')).toMatchObject({ roomsLeft: 1 });   // part of the advance is enough
    const c = await book('STD', '2026-11-14', '2026-11-15');
    expect(await offered('STD', '2026-11-14', '2026-11-15')).toBeNull();
    await H.ok(H.call('POST', H.u(`reservations/${c.id}/cancel`), { reason: 'Guest changed plans' }, H.OM));
    expect(await offered('STD', '2026-11-14', '2026-11-15')).toMatchObject({ roomsLeft: 1 });
  });

  it('counts a transfer still awaited and a hold still open, and only this branch\'s page', async () => {
    const t = await book('STD', '2026-11-16', '2026-11-17', 'TRANSFER');
    expect(t.status).toBe('OPTION');
    const o = await offered('STD', '2026-11-16', '2026-11-17'); expect(o).toMatchObject({ roomsLeft: 1 });
    const h = await ok(hold(o!.priceToken), 201) as { token: string };
    expect(await offered('STD', '2026-11-16', '2026-11-17')).toBeNull();              // the open hold takes the last of the share
    expect((await inject('DELETE', `${page}/holds/${h.token}`)).statusCode).toBe(204);
    expect(await offered('STD', '2026-11-16', '2026-11-17')).toMatchObject({ roomsLeft: 1 });
    // bookings the desk makes, with nothing paid, are not the page's: they take none of its share
    await H.book({ type: 'STD', arrival: '2026-11-16', departure: '2026-11-17' });
    expect(await offered('STD', '2026-11-16', '2026-11-17')).toMatchObject({ roomsLeft: 1 });
  });

  it('is the manager\'s to change: always at least one room, and up to every room', async () => {
    await book('DLX', '2026-11-20', '2026-11-21');
    expect(await offered('DLX', '2026-11-20', '2026-11-21')).toBeNull();              // 2 deluxe rooms: one for bookings not yet paid
    await setPage({ unpaidSharePct: 1 });
    expect(await offered('STD', '2026-11-20', '2026-11-21')).toMatchObject({ roomsLeft: 1 });   // 1% of 4 rooms is still one room
    await setPage({ unpaidSharePct: 100 });
    expect(await offered('DLX', '2026-11-20', '2026-11-21')).toMatchObject({ roomsLeft: 1 });   // a change shows at once, not after the search is kept
    expect(await offered('STD', '2026-11-20', '2026-11-21')).toMatchObject({ roomsLeft: 3 });   // the page's own limit of rooms in one booking
    await setPage({ unpaidSharePct: 50 });
  });
});
