import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page, step 9 (docs/booking-page.md; the pilot is docs/booking-page-pilot.md): the figures a manager watches in the pilot at Creek,
// how visitors are counted and what is kept of them. Also, since Phase 2's packages: a price that includes breakfast shows the bill's tax on the page.
// The hotel's business date is 1 November 2026; the times are Karachi's.
const at = (d: string, t: string) => testClock.set(zonedToUtcMs(d, t, 'Asia/Karachi'));
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let accountId = '';
let page = '';
let n = 0;
type Res = { statusCode: number; body: string; json: () => any };
const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, ip: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Res> =>
  app.inject({ method, url, remoteAddress: ip, payload: payload as object | undefined, headers });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.body ? x.json() : null; };
/** A phone's own name for the day, as the page sends it: one per address here unless a test gives another. */
const visit = (ip: string) => `v${ip.replace(/\./g, '-')}`.padEnd(20, 'x');
const search = (ip: string, v: string | null = visit(ip), where = page) =>
  ok(call('GET', `${where}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`, ip, undefined, v ? { 'x-visit': v } : {}));
const hold = async (ip: string, where = page) => {
  const o = ((await search(ip, visit(ip), where)).offers as Array<{ roomType: { name: string }; priceToken: string }>).find((x) => x.roomType.name === 'STD')!;
  return (await ok(call('POST', `${where}/holds`, ip, { rooms: [{ priceToken: o.priceToken }] }), 201)).token as string;
};
const me = (o: Record<string, unknown> = {}) => ({ fullName: 'Ayesha Khan', phone: `0300 ${String(3000000 + ++n).slice(-7)}`, email: `ayesha${n}@example.com`, nationality: 'PK', ...o });
const book = async (ip: string, pay: 'AT_HOTEL' | 'TRANSFER', guest = me()) => {
  const token = await hold(ip);
  const d = await ok(call('PATCH', `${page}/holds/${token}/guest`, ip, guest));
  return ok(call('POST', `${page}/holds/${token}/confirm`, ip, { pay, total: d.summary.total }));
};
const figures = (from: string, to = from) => H.ok(H.call('GET', H.u(`booking-page/days?from=${from}&to=${to}`)));
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await h.ok(h.call('GET', h.u('booking-page'))); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
const codeOf = async (h: Hotel) => (await adminDb.selectFrom('property').select('code').where('id', '=', h.pid).executeTakeFirstOrThrow()).code.toLowerCase();

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bk9-sunset');
  H = await hotel(app, T, { std: 20, dlx: 5, depositNights: 1 });
  page = `/v1/public/bk9-sunset/${await codeOf(H)}`;
  at('2026-11-01', '11:00');
  accountId = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — Creek', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0109876543', ownerType: 'COMPANY' }, H.OM), 201)).id;
  await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
  await setPage(H, { state: 'ON' });
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('visitors', () => {
  it('counts each visitor once a day however often they search, tells phones behind one address apart, and not the manager\'s preview', async () => {
    at('2026-11-01', '11:00');
    await search('198.51.100.11'); await search('198.51.100.11');                  // one phone, twice
    await search('198.51.100.11', 'another-phone-same-wifi');                        // a second phone behind the same address
    await search('198.51.100.12', null); await search('198.51.100.12', null);        // a browser that sends no name: counted by its address
    await search('198.51.100.12', 'short');                                          // a name that is not one is ignored: the same address again
    await H.ok(H.call('GET', H.u('booking-page/preview/offers?arrival=2026-11-10&departure=2026-11-12&adults=2')));
    // a search on the page of all branches counts at each branch, for the same visitor
    await ok(call('GET', '/v1/public-business/bk9-sunset/offers?arrival=2026-11-10&departure=2026-11-12&adults=2', '198.51.100.11', undefined, { 'x-visit': visit('198.51.100.11') }));
    const f = await figures('2026-11-01');
    expect(f.items).toEqual([expect.objectContaining({ day: '2026-11-01', searches: 7, soldOut: 0, visitors: 3, holds: 0 })]);
    expect(f.totals).toMatchObject({ searches: 7, visitors: 3, booked: 0, confirmed: 0, conversionPct: 0, bookedPerSearchPct: 0, ranOutPct: null, lapsedPct: null });
    // what is kept of who searched: a hash that changes each day, never the address or the phone's name
    const seen = await adminDb.selectFrom('booking_page_seen').select('visitor').where('property_id', '=', H.pid).execute();
    expect(seen).toHaveLength(3);
    for (const s of seen) expect(s.visitor).toMatch(/^[A-Za-z0-9_-]{43}$/);                 // 32 bytes of keyed hash, nothing else
  });
});

describe('the pilot figures', () => {
  it('reads each day\'s holds as they ended, and each bank transfer as paid, lapsed or still waiting', async () => {
    at('2026-11-02', '00:30');
    const lapses = await book('198.51.100.35', 'TRANSFER');                          // nothing is paid: it lapses after 24 hours
    expect(lapses.status).toBe('AWAITING_TRANSFER');

    at('2026-11-02', '11:00');
    const back = await hold('198.51.100.31');
    await ok(call('DELETE', `${page}/holds/${back}`, '198.51.100.31'), 204);       // the guest went back
    await hold('198.51.100.32');                                                     // left the page: runs out
    expect((await book('198.51.100.33', 'AT_HOTEL')).confirmationNo).toBeTruthy();
    const paid = await book('198.51.100.34', 'TRANSFER');
    const r = await adminDb.selectFrom('reservation').select('id').where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', paid.confirmationNo).executeTakeFirstOrThrow();
    const pay = await H.ok(app.inject({ method: 'POST', url: H.u(`reservations/${r.id}/payments`), headers: { ...H.O, 'idempotency-key': `bk9-pay-${++n}` },
      payload: { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '10000', reference: 'MEZN-9101', counterparty: 'Ayesha Khan', paymentAccountId: accountId } }), 201);
    const acc = await addUser(T.tenantId, `acc${++n}@bk9.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    await H.ok(app.inject({ method: 'POST', url: H.u(`payments/${pay.payment.id}/verify`), headers: as(T.tenantId, acc), payload: { approve: true } }));
    expect(await H.status(r.id)).toBe('CONFIRMED');
    const bad = await H.ok(H.call('POST', '/v1/guests', { fullName: 'Known Trouble', phone: '0345 1119988', email: 'trouble9@example.com', nationality: 'PK' }), 201);
    await H.ok(H.call('PATCH', `/v1/guests/${bad.id}`, { doNotRent: true, version: bad.version }, H.OM));
    expect((await book('198.51.100.37', 'AT_HOTEL', me({ phone: '0345 1119988' }))).status).toBe('CALL_US');   // the desk calls

    at('2026-11-02', '12:00');
    await app.get(PlatformJobs).expireWebHolds();
    at('2026-11-02', '23:00');
    await book('198.51.100.36', 'TRANSFER');                                         // still has until tomorrow night
    at('2026-11-03', '01:00');
    await app.get(PlatformJobs).expireHolds();

    const f = await figures('2026-11-02');
    expect(f.items[0]).toEqual({ day: '2026-11-02', searches: 7, soldOut: 0, visitors: 7, holds: 7, booked: 4, ranOut: 1, wentBack: 1, callBacks: 1, open: 0,
      transfers: { made: 3, paid: 1, lapsed: 1, waiting: 1, cancelled: 0 } });
    // I §I.7: confirmed bookings (at the hotel, and the transfer paid; not the lapsed one, nor the one still waiting) of the visitors who searched
    expect(f.totals).toMatchObject({ booked: 4, confirmed: 2, visitors: 7, callBacksWaiting: 1, conversionPct: 28.6, bookedPerSearchPct: 57.1, ranOutPct: 14.3, lapsedPct: 50 });

    // a period gives every day, those with nothing too, and the totals of all of them
    const all = await figures('2026-11-01', '2026-11-03');
    expect(all.items.map((x: { day: string; searches: number }) => [x.day, x.searches])).toEqual([['2026-11-01', 7], ['2026-11-02', 7], ['2026-11-03', 0]]);
    expect(all.totals).toMatchObject({ searches: 14, visitors: 10, holds: 7, booked: 4, transfers: { made: 3, paid: 1, lapsed: 1, waiting: 1 }, confirmed: 2, conversionPct: 20 });
  });

  it('counts a bank transfer cancelled before it was paid as never confirmed, and one cancelled after it was paid as paid', async () => {
    at('2026-11-03', '10:00');
    const verify = async (no: string) => {
      const r = await adminDb.selectFrom('reservation').select('id').where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', no).executeTakeFirstOrThrow();
      const pay = await H.ok(app.inject({ method: 'POST', url: H.u(`reservations/${r.id}/payments`), headers: { ...H.O, 'idempotency-key': `bk9-pay-${++n}` },
        payload: { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '10000', reference: `MEZN-92${n}`, counterparty: 'Ayesha Khan', paymentAccountId: accountId } }), 201);
      const acc = await addUser(T.tenantId, `acc${++n}@bk9.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
      await H.ok(app.inject({ method: 'POST', url: H.u(`payments/${pay.payment.id}/verify`), headers: as(T.tenantId, acc), payload: { approve: true } }));
      return r.id;
    };
    const cancel = async (id: string) => H.ok(H.call('POST', H.u(`reservations/${id}/cancel`), { reason: 'Guest changed plans' }, H.OM));
    const unpaid = await book('198.51.100.51', 'TRANSFER');
    expect(unpaid.status).toBe('AWAITING_TRANSFER');
    await cancel((await adminDb.selectFrom('reservation').select('id').where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', unpaid.confirmationNo).executeTakeFirstOrThrow()).id);
    const paid = await verify((await book('198.51.100.52', 'TRANSFER')).confirmationNo);
    expect(await H.status(paid)).toBe('CONFIRMED');
    await cancel(paid);
    const f = await figures('2026-11-03');
    expect(f.items[0]).toMatchObject({ booked: 2, transfers: { made: 2, paid: 1, lapsed: 0, waiting: 0, cancelled: 1 } });
    expect(f.totals).toMatchObject({ booked: 2, confirmed: 1 });
  });

  it('takes a period of up to 93 days, first day first', async () => {
    const bad = async (from: string, to: string) => { const x = await H.call('GET', H.u(`booking-page/days?from=${from}&to=${to}`)); expect(x.statusCode, x.body).toBe(400); };
    await bad('2026-11-03', '2026-11-01');
    await bad('2026-11-01', '2027-02-02');
    expect((await figures('2026-11-01', '2027-02-01')).items).toHaveLength(93);
  });
});

describe('what is kept of visitors', () => {
  it('forgets a visitor\'s address a day after their hold ended, even at a business with no hold running out; and who searched after two days', async () => {
    at('2026-11-05', '11:00');
    const t = await hold('198.51.100.41');
    await ok(call('DELETE', `${page}/holds/${t}`, '198.51.100.41'), 204);
    const kept = () => adminDb.selectFrom('booking_hold').select('visitor').where('property_id', '=', H.pid).where('visitor', 'is not', null).execute();
    expect((await kept()).length).toBeGreaterThan(0);
    expect(await adminDb.selectFrom('booking_hold').select('id').where('property_id', '=', H.pid).where('status', '=', 'ACTIVE').execute()).toEqual([]);
    at('2026-11-06', '11:01');
    await app.get(PlatformJobs).expireWebHolds();
    expect(await kept()).toEqual([]);
    // the days' counts stay; who was counted on them does not, from the second day after
    const days = async () => (await adminDb.selectFrom('booking_page_seen').select('day').where('property_id', '=', H.pid).execute()).map((x) => String(x.day)).sort();
    expect(await days()).toEqual(['2026-11-05']);
    expect((await figures('2026-11-01')).items[0]).toMatchObject({ searches: 7, visitors: 3 });
  });
});

describe('a price that includes breakfast', () => {
  it('shows the bill\'s tax on the page, as the desk\'s quote does: the breakfast taxed as food', async () => {
    at('2026-11-01', '11:00');
    const B = await hotel(app, T);
    const bar = (await adminDb.selectFrom('rate_plan').select('id').where('property_id', '=', B.pid).where('code', '=', 'BAR').executeTakeFirstOrThrow()).id;
    await adminDb.updateTable('property').set({ tax_jurisdiction: 'PKBK9' }).where('id', '=', B.pid).execute();
    const acc = await addUser(T.tenantId, `tax${++n}@bk9.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    for (const [code, rateBp, appliesTo] of [['BK9R', 1600, ['ROOM', 'ROOM_EXTRAS']], ['BK9F', 500, ['FNB']]] as const) {
      const made = await B.ok(B.call('POST', '/v1/tax/codes', { code, name: code, jurisdiction: 'PKBK9', version: { rateBp, appliesTo, effectiveFrom: '2026-01-01' } }, as(T.tenantId, acc, { mfa: true })), 201);
      await B.ok(B.call('POST', `/v1/tax/versions/${made.version.id}/approve`, { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' }, B.OM));
    }
    const pk = await B.ok(B.call('POST', B.u('packages'), { code: 'BB', name: 'Bed and breakfast', parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT' }] }), 201);
    await B.ok(B.call('PUT', B.u(`rate-plans/${bar}/packages`), { packageIds: [pk.id] }));
    await setPage(B, { state: 'ON' });
    const desk = ((await B.ok(B.call('POST', B.u('quotes'), { arrival: '2026-11-10', departure: '2026-11-12', adults: 2 }))).options as any[]).find((x) => x.roomType.code === 'STD');
    // two nights of 10,000: breakfast for two (3,000 a night) at 5%, the other 7,000 at 16%
    expect(desk.taxTotal.amount).toBe('2540.00');
    const other = `/v1/public/bk9-sunset/${await codeOf(B)}`;
    const o = ((await search('198.51.100.51', visit('198.51.100.51'), other)).offers as any[]).find((x) => x.roomType.name === 'STD');
    expect(o.tax).toBe('2540.00');
    expect(o.taxes.map((x: { percent: number; amount: string }) => [x.percent, x.amount])).toEqual([[16, '2240.00'], [5, '300.00']]);
    // and priced again before booking, as the guest's summary shows it
    const token = (await ok(call('POST', `${other}/holds`, '198.51.100.51', { rooms: [{ priceToken: o.priceToken }] }), 201)).token;
    expect((await ok(call('PATCH', `${other}/holds/${token}/guest`, '198.51.100.51', me()))).summary.tax).toBe('2540.00');
    // given back, so it cannot run out under another file's clock: the hold-expiry job ends due holds of every business
    await ok(call('DELETE', `${other}/holds/${token}`, '198.51.100.51'), 204);
  });
});
