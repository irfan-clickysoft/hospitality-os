import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addDays, zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';
import { WHY } from '../src/booking-page/emails.js';

// The booking page at the hotel (docs/booking-page.md, step 6): Selling online in the Setup check, the manager's test booking that is undone,
// and each new web booking in the desk's inbox. The hotel's day is 1 November 2026, 11:00 in Karachi; its public price BAR is 10,000 a night for
// Pakistani guests, with one night's advance due within 24 hours. The page starts OFF.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let page: string, bar: string, accountId: string;
let desk: Record<string, string>;
let ipNo = 0, n = 0;
const visitor = () => `10.6.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; json: () => any };
const inject = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Res> => app.inject({ method, url, remoteAddress: visitor(), payload: payload as object | undefined });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const setPage = async (change: Record<string, unknown>) => { const s = await H.ok(H.call('GET', H.u('booking-page'))); return H.ok(H.call('PUT', H.u('booking-page'), { ...change, version: s.version })); };
type Check = { code: string; status: string; count?: number; detail?: string; group?: string; propertyId: string | null };
const online = async () => ((await H.ok(H.call('GET', '/v1/readiness'))).items as Check[]).filter((x) => x.propertyId === H.pid && x.group === 'ONLINE')
  .map((x) => ({ code: x.code, status: x.status, ...(x.count ? { count: x.count } : {}), ...(x.detail ? { detail: x.detail } : {}) })).sort((a, b) => a.code.localeCompare(b.code));
const checks = async () => Object.fromEntries(((await H.ok(H.call('GET', H.u('booking-page')))).checks as Array<{ code: string; done: boolean }>).map((x) => [x.code, x.done]));
const trial = (body: Record<string, unknown> = {}, h = H.O) => H.call('POST', H.u('booking-page/trial'), body, h);
/** Everything a booking can leave behind at this hotel, counted. */
const traces = async () => {
  const count = async (table: 'reservation' | 'booking_hold' | 'callback_request' | 'booking_email' | 'guest_consent' | 'outbox_event' | 'audit_log', propertyWide = true) => {
    const q = adminDb.selectFrom(table).select((eb) => eb.fn.countAll<string>().as('n')).where('tenant_id', '=', T.tenantId);
    return Number((await (propertyWide && table !== 'guest_consent' ? q.where('property_id' as never, '=', H.pid as never) : q).executeTakeFirstOrThrow()).n);
  };
  const guests = Number((await adminDb.selectFrom('guest').select((eb) => eb.fn.countAll<string>().as('n')).where('tenant_id', '=', T.tenantId).executeTakeFirstOrThrow()).n);
  const nights = await adminDb.selectFrom('inventory_day').select(['business_date', 'room_type_id', 'held', 'reserved']).where('property_id', '=', H.pid).where('business_date', '>=', '2026-11-01').where('business_date', '<', '2026-12-15').orderBy('business_date').orderBy('room_type_id').execute();
  return { reservations: await count('reservation'), holds: await count('booking_hold'), callbacks: await count('callback_request'), emails: await count('booking_email'), consents: await count('guest_consent', false),
    events: await count('outbox_event'), audit: await count('audit_log', false), guests, nights: JSON.stringify(nights),
    // the booking number it would have had is not used up: the next real booking gets it
    counters: JSON.stringify(await adminDb.selectFrom('property_counter').select(['name', 'value']).where('property_id', '=', H.pid).orderBy('name').execute()) };
};
const book = async (pay: 'AT_HOTEL' | 'TRANSFER', arrival = '2026-11-10') => {
  const o = await ok(inject('GET', `${page}/offers?arrival=${arrival}&departure=${addDays(arrival, 2)}&adults=2`));
  const offer = (o.offers as Array<{ roomType: { name: string }; price: { name: string }; priceToken: string }>).find((x) => x.roomType.name === 'STD' && x.price.name === 'BAR')!;
  const h = await ok(inject('POST', `${page}/holds`, { rooms: [{ priceToken: offer.priceToken }] }), 201);
  const d = await ok(inject('PATCH', `${page}/holds/${h.token}/guest`, { fullName: `Web Guest ${++n}`, phone: `0300 ${String(3000000 + n).slice(-7)}`, email: `web${n}@example.com`, nationality: 'PK' }));
  return ok(inject('POST', `${page}/holds/${h.token}/confirm`, { pay, total: d.summary.total })) as Promise<{ confirmationNo: string; status: string }>;
};
const inbox = async (h = desk) => ((await H.ok(H.call('GET', H.u('inbox'), undefined, h))).items as Array<{ id: string; kind: string; level: string; title?: string; guest?: string; reservationId?: string }>)
  .filter((x) => x.kind.startsWith('WEB_BOOKING'));

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bd-sunset');
  H = await hotel(app, T, { std: 6, dlx: 2, depositNights: 1 });
  testClock.set(MORNING);
  const code = (await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bd-sunset/${code}`;
  bar = (await adminDb.selectFrom('rate_plan').select('id').where('property_id', '=', H.pid).where('code', '=', 'BAR').executeTakeFirstOrThrow()).id;
  accountId = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678', ownerType: 'COMPANY', currency: 'PKR', propertyIds: [H.pid] }, H.OM))).id;
  const d = await addUser(T.tenantId, `desk${Date.now()}@bd.test`); await assignRole(T.tenantId, d, 'front_desk_agent', 'PROPERTY', H.pid); desk = as(T.tenantId, d);
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('selling online, in the Setup check', () => {
  it('while the page is off, says in one line how many things selling online still needs; the manager’s screen lists them', async () => {
    expect(await online()).toEqual([{ code: 'WEB_OFF', status: 'NOTE', count: 4 }]);
    // no pictures yet, BAR has no cancellation rule, no tax area, and transfers are on with no account chosen; BAR prices every night
    expect(await checks()).toEqual({ WEB_PHOTOS: false, WEB_PRICE: true, WEB_YEAR: true, WEB_POLICY: false, WEB_TAX: false, WEB_TRANSFER: false });
  });

  it('once the page is in test, shows each thing, with what is missing to be done and which room types or prices it is about', async () => {
    await setPage({ state: 'TEST' });
    expect(await online()).toEqual([
      { code: 'WEB_PHOTOS', status: 'ACTION', count: 2, detail: 'DLX, STD' },
      { code: 'WEB_POLICY', status: 'ACTION', count: 1, detail: 'BAR' },
      { code: 'WEB_PRICE', status: 'OK' },
      { code: 'WEB_TAX', status: 'ACTION' },
      { code: 'WEB_TEST', status: 'NOTE' },
      { code: 'WEB_TRANSFER', status: 'ACTION' },
      { code: 'WEB_YEAR', status: 'OK' },
    ].sort((a, b) => a.code.localeCompare(b.code)));
  });

  it('finds the nights of the next year that no price on the page covers, by room type, from the first such night', async () => {
    // a winter price for STD only, ending in January; with BAR left off the page, DLX has no price at all and STD none from February
    const late = (await H.ok(H.call('POST', H.u('rate-plans'), { code: 'WINTER', name: 'Winter', residency: 'ANY', validTo: '2027-01-31', cancellationRule: { freeUntilHoursBefore: 48, feeType: 'NIGHTS', feeValue: 1 } }))).id as string;
    await H.ok(H.call('PUT', H.u(`rate-plans/${late}/base-rates`), { items: [{ roomTypeId: H.rt.STD, amount: '9000', extraAdult: '2000', extraChild: '1000' }] }));
    await setPage({ hiddenPlanIds: [bar] });
    expect((await online()).find((x) => x.code === 'WEB_YEAR')).toEqual({ code: 'WEB_YEAR', status: 'ACTION', count: 2, detail: 'DLX 2026-11-01; STD 2027-02-01' });
    expect((await online()).find((x) => x.code === 'WEB_POLICY')).toEqual({ code: 'WEB_POLICY', status: 'OK' });
    await setPage({ hiddenPlanIds: [] });
    await H.ok(H.call('PATCH', H.u(`rate-plans/${late}`), { status: 'INACTIVE', version: (await adminDb.selectFrom('rate_plan').select('version').where('id', '=', late).executeTakeFirstOrThrow()).version }));
    expect((await online()).find((x) => x.code === 'WEB_YEAR')).toEqual({ code: 'WEB_YEAR', status: 'OK' });
  });

  it('marks each thing done once it is: a picture of every room type, a cancellation rule on every price, the transfer account', async () => {
    for (const t of ['STD', 'DLX']) await adminDb.insertInto('room_type_media').values({ tenant_id: T.tenantId, property_id: H.pid, room_type_id: H.rt[t]!, kind: 'IMAGE', file_name: `${(t === 'STD' ? 'a' : 'b').repeat(32)}.jpg`, content_type: 'image/jpeg', size_bytes: '1000', uploaded_by: T.ownerUserId }).execute();
    const v = (await adminDb.selectFrom('rate_plan').select('version').where('id', '=', bar).executeTakeFirstOrThrow()).version;
    await H.ok(H.call('PATCH', H.u(`rate-plans/${bar}`), { cancellationRule: { freeUntilHoursBefore: 24, feeType: 'NIGHTS', feeValue: 1 }, version: v }));
    await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
    expect(await checks()).toEqual({ WEB_PHOTOS: true, WEB_PRICE: true, WEB_YEAR: true, WEB_POLICY: true, WEB_TAX: false, WEB_TRANSFER: true });
    // with transfers off, the account is not asked for
    await setPage({ bankTransfer: false });
    expect(Object.keys(await checks())).not.toContain('WEB_TRANSFER');
    await setPage({ bankTransfer: true });
  });
});

describe('the test booking', () => {
  it('runs every step a guest’s booking takes, says what the guest would be told, and keeps nothing at all', async () => {
    const before = await traces();
    const r = await H.ok(trial());
    expect(r.undone).toBe(true);
    expect(r.steps.map((s: { step: string; ok: boolean }) => `${s.step} ${s.ok}`)).toEqual(['PAGE true', 'SEARCH true', 'HOLD true', 'DETAILS true', 'BOOK true']);
    expect(r.steps.every((s: { ms: number }) => s.ms >= 0)).toBe(true);
    // the first night anyone can book, one adult, the cheaper price first; paid at the hotel, with BAR's one night in advance
    expect(r.stay).toMatchObject({ arrival: '2026-11-01', departure: '2026-11-02', nights: 1, adults: 1, currency: 'PKR' });
    expect(r.booked).toMatchObject({ status: 'CONFIRMED', pay: 'AT_HOTEL' });
    expect(r.booked.confirmationNo).toMatch(/\S+/);
    expect(await traces()).toEqual(before);
  });

  it('tries the way to pay and the dates asked for, and says which step stopped and why', async () => {
    const before = await traces();
    const t = await H.ok(trial({ pay: 'TRANSFER', arrival: '2026-11-20', nights: 2, adults: 2 }));
    expect(t.steps.every((s: { ok: boolean }) => s.ok)).toBe(true);
    expect(t.stay).toMatchObject({ arrival: '2026-11-20', departure: '2026-11-22', nights: 2, adults: 2 });
    expect(t.booked).toMatchObject({ status: 'AWAITING_TRANSFER', pay: 'TRANSFER', advance: { transferTo: true } });
    // tomorrow is too soon for a transfer (two days are needed), so nothing can be booked that way
    const soon = await H.ok(trial({ pay: 'TRANSFER', arrival: '2026-11-02' }));
    expect(soon.steps.map((s: { step: string; ok: boolean }) => `${s.step} ${s.ok}`)).toEqual(['PAGE true', 'SEARCH false']);
    expect(soon.steps[1]).toMatchObject({ code: 'PAYMENT_NOT_OFFERED' });
    expect(soon.steps[1].message).toContain('on 2026-11-02');
    expect(soon.booked).toBeUndefined();
    expect(await traces()).toEqual(before);
  });

  it('is only for those who manage the booking page', async () => {
    await H.refused(trial({}, desk), 403, 'PERMISSION_DENIED');
  });
});

describe('new web bookings, in the desk’s inbox', () => {
  it('each waits there until someone at the desk has seen it; a transfer booking says it waits for the money', async () => {
    await setPage({ state: 'ON' });
    const a = await book('AT_HOTEL'); const b = await book('TRANSFER');
    expect(b.status).toBe('AWAITING_TRANSFER');
    const items = await inbox();
    expect(items.map((x) => `${x.kind} ${x.title} ${x.level}`)).toEqual([`WEB_BOOKING ${a.confirmationNo} ACTION`, `WEB_BOOKING_TRANSFER ${b.confirmationNo} ACTION`]);
    expect(items[0]!.guest).toMatch(/^Web Guest/);
    // seen: it leaves the inbox, for everyone; saying so again changes nothing
    const id = items[0]!.id.split(':')[1]!;
    for (let k = 0; k < 2; k++) expect((await H.call('POST', H.u(`booking-page/web-bookings/${id}/seen`), undefined, desk)).statusCode).toBe(204);
    expect((await inbox()).map((x) => x.title)).toEqual([b.confirmationNo]);
    expect((await inbox(H.O)).map((x) => x.title)).toEqual([b.confirmationNo]);
    const row = await adminDb.selectFrom('booking_hold').select(['desk_seen_at', 'desk_seen_by']).where('id', '=', id).executeTakeFirstOrThrow();
    expect(row.desk_seen_at).toBeTruthy(); expect(row.desk_seen_by).toBeTruthy();
  });

  it('leaves the inbox once the booking is cancelled, and a hold that never became a booking cannot be marked', async () => {
    const [item] = await inbox();
    await H.ok(H.call('POST', H.u(`reservations/${item!.reservationId}/cancel`), { reason: 'Guest changed plans' }, H.OM));
    expect(await inbox()).toEqual([]);
    const o = await ok(inject('GET', `${page}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`));
    const h = await ok(inject('POST', `${page}/holds`, { rooms: [{ priceToken: o.offers[0].priceToken }] }), 201);
    const open = await adminDb.selectFrom('booking_hold').select('id').where('property_id', '=', H.pid).where('status', '=', 'ACTIVE').executeTakeFirstOrThrow();
    await H.refused(H.call('POST', H.u(`booking-page/web-bookings/${open.id}/seen`), undefined, desk), 404, 'NOT_FOUND');
    // given back, so no hold of this file is left to run out under another file's clock (the hold job ends every business's holds)
    expect((await inject('DELETE', `${page}/holds/${h.token}`)).statusCode).toBe(204);
    expect((await adminDb.selectFrom('booking_hold').select('status').where('id', '=', open.id).executeTakeFirstOrThrow()).status).toBe('RELEASED');
  });
});

describe('emails guests did not get, on the manager’s screen', () => {
  it('lists those skipped or failed in the last 30 days, newest first, naming the known reasons; one no longer needed was not missed', async () => {
    const ids = [];
    for (const pay of ['AT_HOTEL', 'AT_HOTEL', 'AT_HOTEL'] as const) {
      const b = await book(pay, '2026-11-20');
      ids.push((await adminDb.selectFrom('reservation').select(['id', 'confirmation_no']).where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', b.confirmationNo).executeTakeFirstOrThrow()));
    }
    const row = (r: { id: string }, kind: string, status: string, reason: string | null, ago: number) => ({
      tenant_id: T.tenantId, property_id: H.pid, reservation_id: r.id, kind, language: 'en', status, reason, created_at: new Date(MORNING - ago * 3_600_000),
    });
    await adminDb.insertInto('booking_email').values([
      row(ids[0], 'BOOKED', 'SKIPPED', WHY.OFF, 3), row(ids[0], 'REMINDER', 'SKIPPED', WHY.NOT_NEEDED, 1),
      row(ids[1], 'BOOKED', 'FAILED', 'Throttling: maximum sending rate exceeded.', 2),
      row(ids[2], 'BOOKED', 'SKIPPED', WHY.NO_ADDRESS, 40 * 24), row(ids[2], 'CONFIRMED', 'SENT', null, 1),
    ] as never).execute();
    const s = await H.ok(H.call('GET', H.u('booking-page')));
    expect(typeof s.emailOn).toBe('boolean');
    expect((s.unsent as Array<Record<string, unknown>>).map((x) => [x.confirmationNo, x.kind, x.status, x.why])).toEqual([
      [ids[1].confirmation_no, 'BOOKED', 'FAILED', null],
      [ids[0].confirmation_no, 'BOOKED', 'SKIPPED', 'OFF'],
    ]);
    expect(s.unsent[0]).toMatchObject({ reason: 'Throttling: maximum sending rate exceeded.', reservationId: ids[1].id, guest: expect.stringMatching(/^Web Guest /) });
  });
});
