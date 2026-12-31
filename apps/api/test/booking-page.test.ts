import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// A branch's public booking page (docs/booking-page.md, step 1): its settings, the page a guest sees, and the price search behind it.
// The hotel's day is 1 November 2026 (Karachi); the clock is held at 11:00 there unless a test moves it.
const MORNING = Date.parse('2026-11-01T06:00:00Z'), EVENING = Date.parse('2026-11-01T14:00:00Z');      // 11:00 and 19:00 in Karachi
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, X: Awaited<ReturnType<typeof provision>>;
let H: Hotel, other: Hotel;
let page: string;

const pub = (url: string) => app.inject({ method: 'GET', url });
const settingsOf = async (h: Hotel) => h.ok(h.call('GET', h.u('booking-page')));
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await settingsOf(h); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
const offers = async (q: string, url = page) => { const r = await pub(`${url}/offers?${q}`); expect(r.statusCode, r.body).toBe(200); return r.json(); };

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bp-sunset'); X = await provision(app, 'bp-other');
  H = await hotel(app, T, { depositNights: 1 }); other = await hotel(app, X);
  const code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bp-sunset/${code}`;
  // the account guests transfer to, as Finance chooses it: without one, transfer is not offered (step 3)
  const acct = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', ownerType: 'COMPANY' }, H.OM), 201)).id;
  await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: acct }, H.OM));
  // what the branch tells guests who have booked, and prices that are not for the public
  await adminDb.updateTable('property').set({ guest_info: JSON.stringify({ wifi: [{ label: 'Rooms', network: 'Sunset-Guest', password: 'wifi-SECRET-42' }], whatsapp: '+92 300 1112223' }) as never }).where('id', '=', H.pid).execute();
  const plan = async (body: Record<string, unknown>) => (await H.ok(H.call('POST', H.u('rate-plans'), { residency: 'ANY', ...body }))).id as string;
  const corp = await plan({ code: 'CORP', name: 'Corporate Secret Rate', audience: 'CORPORATE' });
  const phone = await plan({ code: 'PHONE', name: 'Phone Only Rate', channels: ['PHONE'] });
  const foreign = await plan({ code: 'FRN', name: 'Visitors Rate', residency: 'NON_RESIDENT' });
  for (const id of [corp, phone, foreign]) await H.ok(H.call('PUT', H.u(`rate-plans/${id}/base-rates`), { items: ['STD', 'DLX'].map((c) => ({ roomTypeId: H.rt[c], amount: '9000', extraAdult: '3000', extraChild: '1500' })) }));
  testClock.set(MORNING);
});
afterEach(() => testClock.set(MORNING));
afterAll(async () => { testClock.reset(); await app.close(); });

describe('settings', () => {
  it('a branch starts with its page OFF and the founder\'s defaults, and only owners and managers may change it', async () => {
    const s = await settingsOf(H);
    expect(s).toMatchObject({ state: 'OFF', holdMinutes: 15, payAtHotel: true, bankTransfer: true, transferHours: 24, transferMinDays: 2, sameDayUntil: '18:00', maxRooms: 3, maxNights: 30, version: 0, branchLive: true });
    expect(s.address).toBe(page.replace('/v1/public', '/book'));
    expect((s.prices as Array<{ name: string }>).map((p) => p.name).sort()).toEqual(['BAR', 'Visitors Rate']);        // public and sold direct: not the corporate or phone-only prices

    const desk = await addUser(T.tenantId, `desk-${Date.now()}@bp.test`); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', H.pid);
    expect((await H.call('GET', H.u('booking-page'), undefined, as(T.tenantId, desk))).statusCode).toBe(200);
    expect((await H.call('PUT', H.u('booking-page'), { state: 'ON', version: 0 }, as(T.tenantId, desk))).statusCode).toBe(403);
    const gm = await addUser(T.tenantId, `gm-${Date.now()}@bp.test`); await assignRole(T.tenantId, gm, 'general_manager', 'PROPERTY', H.pid);
    const r = await H.call('PUT', H.u('booking-page'), { welcome: 'Welcome to the Creek.', version: 0 }, as(T.tenantId, gm));
    expect(r.statusCode, r.body).toBe(200); expect(r.json()).toMatchObject({ state: 'OFF', welcome: 'Welcome to the Creek.', version: 1 });
  });

  it('refuses a stale version, no way to pay, and a price that is not public', async () => {
    const s = await settingsOf(H);
    await H.refused(H.call('PUT', H.u('booking-page'), { holdMinutes: 20, version: s.version - 1 }), 412, 'VERSION_CONFLICT');
    await H.refused(H.call('PUT', H.u('booking-page'), { payAtHotel: false, bankTransfer: false, version: s.version }), 409, 'NO_WAY_TO_PAY');
    const corp = (await adminDb.selectFrom('rate_plan').select('id').where('property_id', '=', H.pid).where('code', '=', 'CORP').executeTakeFirstOrThrow()).id;
    await H.refused(H.call('PUT', H.u('booking-page'), { hiddenPlanIds: [corp], version: s.version }), 409, 'NOT_A_PUBLIC_PRICE');
    expect((await H.call('PUT', H.u('booking-page'), { holdMinutes: 3, version: s.version })).statusCode).toBe(400);
  });

  it('cannot turn ON a page with no public price to offer', async () => {
    const s = await settingsOf(H);
    await H.refused(H.call('PUT', H.u('booking-page'), { state: 'ON', hiddenPlanIds: (s.prices as Array<{ id: string }>).map((p) => p.id), version: s.version }), 409, 'NO_PUBLIC_PRICE');
  });
});

describe('the public page', () => {
  it('an address whose page is not ON takes nothing; the page itself says only whose it is and how to call, whatever the state', async () => {
    const unknown = await pub('/v1/public/no-such-business/creek');
    expect(unknown.statusCode).toBe(404);
    const plain = (body: string) => { const { correlationId: _id, ...rest } = JSON.parse(body); return rest; };          // each answer has its own correlation id; nothing else may differ
    const same = (r: { statusCode: number; body: string }) => { expect(r.statusCode).toBe(404); expect(plain(r.body)).toEqual(plain(unknown.body)); expect(Object.keys(JSON.parse(r.body)).sort()).toEqual(Object.keys(JSON.parse(unknown.body)).sort()); };
    // the page of a business that is there (docs/booking-page-security.md, T12): its name, and the name and numbers of its branches that have one
    const business = (await adminDb.selectFrom('tenant').select('name').where('id', '=', T.tenantId).executeTakeFirstOrThrow()).name;
    const p = await adminDb.selectFrom('property').select(['name', 'city', 'phone', 'landline']).where('id', '=', H.pid).executeTakeFirstOrThrow();
    const hotel = { business, branches: [{ ...p, whatsapp: '+92 300 1112223' }], elsewhere: false };
    const away = (r: { statusCode: number; body: string }, h = hotel) => {
      expect(r.statusCode).toBe(404);
      expect(plain(r.body)).toMatchObject({ code: 'NOT_ONLINE', hotel: h }); expect(plain(r.body).detail).toContain(business);
      expect(r.body).not.toMatch(/OFF|TEST|PAUSED|wifi|SECRET/);             // never which state the page is in, nor what is for staff or booked guests
    };
    away(await pub(page));                                                    // OFF
    same(await pub(`${page}/offers?arrival=2026-11-05&departure=2026-11-07`));
    away(await pub('/v1/public/bp-sunset/nope'));                             // no such branch: the business's branches
    for (const state of ['TEST', 'ON', 'PAUSED'] as const) {
      await setPage(H, { state });
      if (state === 'ON') expect((await pub(page)).statusCode).toBe(200);
      else { away(await pub(page)); same(await pub(`${page}/offers?arrival=2026-11-05&departure=2026-11-07`)); }
    }
    await setPage(H, { state: 'ON' });
    away(await pub('/v1/public/bp-sunset/nope'), { ...hotel, elsewhere: true });   // another branch takes bookings: the page of all branches has it
    // another business's branch, under this business's address, and the other way round: neither says anything of the other business
    const theirs = (await adminDb.selectFrom('property').select('code').where('id', '=', other.pid).executeTakeFirstOrThrow()).code.toLowerCase();
    await setPage(other, { state: 'ON' });
    away(await pub(`/v1/public/bp-sunset/${theirs}`), { ...hotel, elsewhere: true });
    expect((await pub(`/v1/public/bp-other/${theirs}`)).statusCode).toBe(200);
    const mine = await pub(page.replace('bp-sunset', 'bp-other'));
    expect(mine.json()).toMatchObject({ code: 'NOT_ONLINE', hotel: { elsewhere: true } }); expect(mine.body).not.toContain(business); expect(mine.body).not.toContain(p.name);
    // a business that is closed answers as one that never existed
    const was = (await adminDb.selectFrom('tenant').select('status').where('id', '=', X.tenantId).executeTakeFirstOrThrow()).status;
    await adminDb.updateTable('tenant').set({ status: 'SUSPENDED' }).where('id', '=', X.tenantId).execute();
    try { same(await pub(`/v1/public/bp-other/${theirs}`)); same(await pub('/v1/public-business/bp-other')); }
    finally { await adminDb.updateTable('tenant').set({ status: was }).where('id', '=', X.tenantId).execute(); }
  });

  it('shows the branch, its rooms and how booking works, and nothing that is for staff or booked guests only', async () => {
    await setPage(H, { state: 'ON', directBenefit: 'Free airport pickup when you book here.' });
    const r = await pub(page); expect(r.statusCode).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store'); expect(r.headers['x-robots-tag']).toBe('noindex');
    const p = r.json();
    expect(p.business).toEqual({ name: 'bp-sunset', address: 'bp-sunset' });
    expect(p.branch).toMatchObject({ checkInTime: '14:00', checkOutTime: '12:00', currency: 'PKR', whatsapp: '+92 300 1112223' });
    expect(p.rooms.map((x: { name: string }) => x.name)).toEqual(['DLX', 'STD']);                       // the branch's own order: here, by code
    expect(p.directBenefit).toEqual({ en: 'Free airport pickup when you book here.', ur: null });
    expect(p.booking).toMatchObject({ firstDate: '2026-11-01', maxRooms: 3, maxNights: 30, holdMinutes: 15, sameDayUntil: '18:00', payAtHotel: true, bankTransfer: { payWithinHours: 24, onlyIfArrivalInDays: 2 } });
    for (const secret of ['wifi-SECRET-42', 'Sunset-Guest', 'Corporate Secret Rate', 'Phone Only Rate', 'bp-other', other.pid, T.ownerUserId, 'password', 'version', 'hiddenPlanIds']) expect(r.body).not.toContain(secret);
  });
});

describe('the price search', () => {
  it('prices each room on the page\'s public prices, as the front desk would, with a price token', async () => {
    await setPage(H, { state: 'ON' });
    const o = await offers('arrival=2026-11-05&departure=2026-11-07&adults=2');
    expect(o).toMatchObject({ nights: 2, currency: 'PKR', unavailable: null });
    expect(o.offers.map((x: { roomType: { name: string }; price: { name: string } }) => `${x.roomType.name}/${x.price.name}`).sort()).toEqual(['DLX/BAR', 'STD/BAR']);
    const desk = (await H.ok(H.call('POST', H.u('quotes'), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 }))).options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
    const std = o.offers.find((x: { roomType: { name: string } }) => x.roomType.name === 'STD');
    expect(std.total).toBe(desk.totalIncTax.amount); expect(std.beforeTax).toBe(desk.totalExTax.amount);
    expect(std).toMatchObject({ perNight: [{ date: '2026-11-05', amount: '10000.00' }, { date: '2026-11-06', amount: '10000.00' }], deposit: '10000.00', roomsLeft: 2, fewLeft: false, pay: { atHotel: true, bankTransfer: true } });   // 3 rooms: 2 of them, half rounded up, for bookings not yet paid (T2); not "few left" for that
    expect(std.priceToken).toEqual(expect.any(String));
    expect(std.policy.deposit).toEqual(expect.any(String));
    for (const k of ['reasons', 'sellable', 'code', 'companyId']) expect(JSON.stringify(o.offers)).not.toContain(`"${k}"`);

    const abroad = await offers('arrival=2026-11-05&departure=2026-11-07&adults=2&abroad=1');           // a guest from abroad sees the visitors' price, not the residents'
    expect(new Set(abroad.offers.map((x: { price: { name: string } }) => x.price.name))).toEqual(new Set(['Visitors Rate']));
  });

  it('leaves off a price the manager hides, and shows a few rooms at most', async () => {
    const s = await settingsOf(H);
    const visitors = (s.prices as Array<{ id: string; name: string }>).find((p) => p.name === 'Visitors Rate')!.id;
    await setPage(H, { state: 'ON', hiddenPlanIds: [visitors], maxRooms: 2 });
    const abroad = await offers('arrival=2026-11-05&departure=2026-11-07&adults=2&abroad=true');
    expect(abroad.offers).toEqual([]); expect(abroad.unavailable.code).toBe('SOLD_OUT');
    const home = await offers('arrival=2026-11-05&departure=2026-11-07&adults=2');
    expect(home.offers.find((x: { roomType: { name: string } }) => x.roomType.name === 'STD').roomsLeft).toBe(2);
    await setPage(H, { hiddenPlanIds: [], maxRooms: 3 });
  });

  it('leaves off a price that has sold all a sell limit allows, for the website or for every channel', async () => {
    const s = await settingsOf(H);
    const visitors = (s.prices as Array<{ id: string; name: string }>).find((p) => p.name === 'Visitors Rate')!.id;
    const q = (adults: number) => `arrival=2026-11-12&departure=2026-11-14&adults=${adults}&abroad=1`;   // a new search each time: the same one is answered from a few seconds' cache
    expect((await offers(q(1))).offers.length).toBeGreaterThan(0);
    const lim = await H.ok(H.call('POST', H.u(`rate-plans/${visitors}/sell-limits`), { from: '2026-11-13', to: '2026-11-13', maxRooms: 0, channel: 'DIRECT' }), 201);
    expect(await offers(q(2))).toMatchObject({ offers: [], unavailable: { code: 'SOLD_OUT' } });
    await H.ok(H.call('DELETE', H.u(`rate-plans/${visitors}/sell-limits/${lim.id}`)));
    const ota = await H.ok(H.call('POST', H.u(`rate-plans/${visitors}/sell-limits`), { from: '2026-11-13', to: '2026-11-13', maxRooms: 0, channel: 'OTA' }), 201);   // another channel's limit does not touch the page
    expect((await offers(q(3))).offers.length).toBeGreaterThan(0);
    await H.ok(H.call('DELETE', H.u(`rate-plans/${visitors}/sell-limits/${ota.id}`)));
  });

  it('leaves out rooms that are taken, and says so when nothing is free', async () => {
    await setPage(H, { state: 'ON' });
    for (let k = 0; k < 2; k++) await H.book({ type: 'DLX', arrival: '2026-11-20', departure: '2026-11-22' });
    const o = await offers('arrival=2026-11-20&departure=2026-11-22&adults=2');
    expect(o.offers.map((x: { roomType: { name: string } }) => x.roomType.name)).toEqual(['STD']);
    expect(o.offers[0].fewLeft).toBe(false);
    const big = await offers('arrival=2026-11-20&departure=2026-11-22&adults=4&children=2');             // more than any room holds
    expect(big.offers).toEqual([]); expect(big.unavailable.code).toBe('SOLD_OUT');
  });

  it('follows the founder\'s rules: tonight only until 18:00 and paid at the hotel, a transfer only with two days to spare, no stays over 30 nights', async () => {
    await setPage(H, { state: 'ON' });
    const tonight = await offers('arrival=2026-11-01&departure=2026-11-02&adults=2');
    expect(tonight.offers.length).toBeGreaterThan(0);
    expect(tonight.offers.every((x: { pay: { atHotel: boolean; bankTransfer: boolean } }) => x.pay.atHotel && !x.pay.bankTransfer)).toBe(true);
    const tomorrow = await offers('arrival=2026-11-02&departure=2026-11-03&adults=2');
    expect(tomorrow.offers.every((x: { pay: { bankTransfer: boolean } }) => !x.pay.bankTransfer)).toBe(true);
    const later = await offers('arrival=2026-11-03&departure=2026-11-04&adults=2');
    expect(later.offers.every((x: { pay: { bankTransfer: boolean } }) => x.pay.bankTransfer)).toBe(true);

    testClock.set(EVENING);
    const closed = await offers('arrival=2026-11-01&departure=2026-11-02&adults=2');
    expect(closed.offers).toEqual([]); expect(closed.unavailable.code).toBe('SAME_DAY_CLOSED');
    testClock.set(MORNING);

    const long = await offers('arrival=2026-11-05&departure=2026-12-06&adults=2');
    expect(long.offers).toEqual([]); expect(long.unavailable).toMatchObject({ code: 'TOO_LONG' });
    expect((await offers('arrival=2026-10-30&departure=2026-11-02&adults=2')).unavailable.code).toBe('DATE_CLOSED');
    expect((await pub(`${page}/offers?arrival=2026-11-05&departure=2026-11-05`)).statusCode).toBe(400);
    expect((await pub(`${page}/offers?arrival=2026-11-05&departure=2026-11-07&adults=2&note=x`)).statusCode).toBe(400);
    expect((await pub(`${page}/offers?arrival=2027-12-05&departure=2027-12-07`)).statusCode).toBe(400);

    // without pay at the hotel, an arrival this close cannot be booked online at all
    await setPage(H, { payAtHotel: false });
    expect((await offers('arrival=2026-11-02&departure=2026-11-03&adults=2')).unavailable.code).toBe('CALL_US');
    await setPage(H, { payAtHotel: true });
  });

  it('counts each day\'s searches, and those that found nothing', async () => {
    await setPage(H, { state: 'ON' });
    const denials = () => adminDb.selectFrom('quote_denial').select(({ fn }) => fn.countAll<string>().as('n')).where('property_id', '=', H.pid).executeTakeFirstOrThrow().then((r) => Number(r.n));
    const turnedAway = await denials();
    const before = (await H.ok(H.call('GET', H.u('booking-page/days?from=2026-11-01&to=2026-11-01')))).items[0] ?? { searches: 0, soldOut: 0 };
    await offers('arrival=2026-11-05&departure=2026-11-07&adults=2');
    await offers('arrival=2026-11-05&departure=2026-11-07&adults=4&children=2');
    const after = (await H.ok(H.call('GET', H.u('booking-page/days?from=2026-11-01&to=2026-11-01')))).items[0];
    expect(after).toMatchObject({ day: '2026-11-01', searches: before.searches + 2, soldOut: before.soldOut + 1 });
    expect(await denials()).toBe(turnedAway);                                                           // public searches write no "turned away" rows: they are counted instead
  });

  it('lets a manager look at a page in TEST, which the public cannot see', async () => {
    await setPage(H, { state: 'TEST' });
    expect((await pub(page)).statusCode).toBe(404);
    expect((await H.ok(H.call('GET', H.u('booking-page/preview')))).rooms.length).toBe(2);
    expect((await H.ok(H.call('GET', H.u('booking-page/preview/offers?arrival=2026-11-05&departure=2026-11-07&adults=2')))).offers.length).toBeGreaterThan(0);
    await setPage(H, { state: 'ON' });
  });
});
