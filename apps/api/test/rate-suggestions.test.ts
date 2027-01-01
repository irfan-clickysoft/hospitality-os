import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { priced, weigh, type Signals } from '../src/rates/suggestions.js';
import { p1Kit } from './p1-kit.js';
import { adminDb } from './harness.js';

// Phase 3, work package G7 (docs/opera-gap-analysis/04-phase-3-plan.md): the revenue manager (31.06). Prices are suggested for the next 90 nights from the forecast, the pace against
// last year, guests turned away and the budget, each with its reasons. Only a person who may approve rate changes moves a price, and the report shows how those nights then sold.
const K = p1Kit('revmg');
const { call, ok, code, hotel, u, staff, at, setBd } = K;
type W = Awaited<ReturnType<typeof hotel>>; type H = Record<string, string>;
const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const calm: Signals = { lead: 10, forecastPct: 60, bookedPct: 20, typeSold: 1, typeRooms: 6, pace: null, lost: 0, budget: null, occupancyRule: false };
const D = '2026-11-20'; let w: W; let GM: H; let FD: H;
const list = async (x: W = w, h: H = K.k.O) => ok(call('GET', u(x, 'rate-suggestions'), h));
const on = (l: any, date: string) => l.items.find((i: any) => i.date === date);
const decide = (x: W, h: H, decision: string, items: any[], extra: object = {}) => call('POST', u(x, 'rate-suggestions/decisions'), h, { planId: x.bar, decision, items: items.map((i) => ({ roomTypeId: i.roomTypeId, date: i.date, current: i.current, suggested: i.suggested })), ...extra });
const price = async (x: W, date: string) => (await ok(call('GET', u(x, `rate-calendar?planId=${x.bar}&from=${date}&to=${plus(date, 1)}`), K.k.O))).roomTypes[0].nights[0].price;
const turnedAway = (x: W, date: string, n: number, searched = D) => Promise.all([...Array(n)].map(() => adminDb.insertInto('quote_denial' as never).values({ tenant_id: K.k.T.tenantId, property_id: x.pid, user_id: randomUUID(), searched_on: searched, arrival: date, departure: plus(date, 1), room_type_id: x.rt, adults: 2 } as never).execute()));
/** What the night audit keeps: how each of the last nights sold, and what was on the books `lead` days before it. */
const history = async (x: W, sold: number, lead: number, before: number, n = 10) => {
  const t = K.k.T.tenantId; const run = (await adminDb.insertInto('night_audit_run').values({ tenant_id: t, property_id: x.pid, business_date: plus(D, -40), status: 'COMPLETED', started_by: K.k.T.ownerUserId } as never).returning('id').executeTakeFirstOrThrow()).id;
  for (let i = 1; i <= n; i++) {
    const d = plus(D, -i);
    await adminDb.insertInto('daily_property_stats').values({ tenant_id: t, property_id: x.pid, business_date: d, run_id: run, currency: 'PKR', rooms_total: 6, rooms_out_of_order: 0, rooms_available: 6, rooms_sold: sold, occupancy_bp: 0, room_revenue_minor: '0', fees_minor: '0', other_revenue_minor: '0', adr_minor: '0', revpar_minor: '0', arrivals: 0, departures: 0, in_house: 0, no_shows: 0, cancellations: 0, guest_ledger_minor: '0', advance_deposits_minor: '0', payments: '{}', cashier_variance_minor: '0', details: '{}' } as never).execute();
    await adminDb.insertInto('booking_snapshot' as never).values({ tenant_id: t, property_id: x.pid, snapshot_date: plus(d, -lead), stay_date: d, room_type_id: x.rt, channel: 'PHONE', rooms: before, revenue_minor: '0' } as never).execute();
  }
};
beforeAll(async () => {
  await K.setup(); w = await hotel(); at(D, '10:00'); await setBd(w, D);
  GM = await staff(w, 'general_manager'); FD = await staff(w, 'front_desk_agent');
});
afterAll(() => K.teardown());

describe('the rules', () => {
  it('leave an ordinary night alone', () => { expect(weigh(calm)).toEqual({ pct: 0, reasons: [] }); });
  it('follow the forecast, and lower a price only within 30 nights', () => {
    const f = (forecastPct: number, lead = 10) => weigh({ ...calm, forecastPct, lead }).pct;
    expect([95, 90, 89, 75, 74, 51, 50, 31, 30].map((x) => f(x))).toEqual([15, 15, 10, 10, 0, 0, -5, -5, -10]); expect(f(20, 30)).toBe(-10); expect(f(20, 31)).toBe(0); expect(f(95, 80)).toBe(15);
  });
  it('without a forecast, use only what is really booked, and only to raise', () => { const b = (bookedPct: number) => weigh({ ...calm, forecastPct: null, bookedPct }); expect(b(0).pct).toBe(0); expect(b(80)).toEqual({ pct: 10, reasons: [{ code: 'BOOKED', pct: 10, v: { p: 80 } }] }); });
  it('weigh the room type, last year, guests turned away and the budget', () => {
    expect(weigh({ ...calm, typeSold: 5 }).reasons).toEqual([{ code: 'TYPE', pct: 5, v: { n: 5, of: 6 } }]); expect(weigh({ ...calm, typeSold: 1, typeRooms: 1 }).pct).toBe(0);
    const p = (now: number, then: number) => weigh({ ...calm, pace: { now, then } }).pct; expect([p(13, 10), p(12, 10), p(7, 10), p(8, 10), p(23, 20), p(3, 0)]).toEqual([5, 0, -5, 0, 0, 5]);
    expect([1, 2, 4, 5].map((lost) => weigh({ ...calm, lost }).pct)).toEqual([0, 5, 5, 10]);
    expect([45, 46, 75, 74].map((pct) => weigh({ ...calm, budget: { month: '2026-11', pct } }).pct)).toEqual([5, 0, -5, 0]);
  });
  it('add up, never beyond 20%, and leave occupancy to a live pricing rule', () => {
    expect(weigh({ ...calm, forecastPct: 95, typeSold: 5, lost: 9 }).pct).toBe(20); expect(weigh({ ...calm, forecastPct: 40, lost: 2 })).toEqual({ pct: 0, reasons: [] });
    expect(weigh({ ...calm, forecastPct: 95, typeSold: 5, lost: 2, budget: { month: '2026-11', pct: 40 }, occupancyRule: true }).reasons.map((r) => r.code)).toEqual(['LOST']);
  });
  it('round to a figure a guest would be told', () => { expect(priced(1_235_000n, 10, 100n)).toBe(1_360_000n); expect(priced(355_000n, 5, 100n)).toBe(373_000n); expect(priced(9_900n, 5, 100n)).toBe(10_400n); expect(priced(1_234_567n, 0, 100n)).toBe(1_234_567n); });
});

describe('suggesting and deciding', () => {
  const A = plus(D, 12), B = plus(D, 40), C = plus(D, 50);
  it('says nothing where nothing stands out, and names what it cannot use yet', async () => {
    const l = await list(); expect(l.items).toEqual([]); expect(l.basis).toEqual({ forecast: false, lastYear: false, budget: false, occupancyRule: false }); expect(l.planId).toBe(w.bar);
  });
  it('suggests a price with its reasons', async () => {
    await turnedAway(w, A, 2); await turnedAway(w, B, 5); await turnedAway(w, C, 3); await turnedAway(w, plus(D, 20), 9, plus(D, -31)); await turnedAway(w, plus(D, 90), 9);   // searches too old, and a night past the 90
    const l = await list(); expect(l.items.map((i: any) => i.date)).toEqual([A, B, C]);
    expect(on(l, A)).toMatchObject({ usual: '12000.00', current: '12000.00', suggested: '12600.00', changePct: 5, up: true, left: 6, lowest: '9600.00', highest: '14400.00', reasons: [{ code: 'LOST', pct: 5, v: { n: 2 } }] });
    expect(on(l, B).suggested).toBe('13200.00'); expect(await price(w, A)).toBe('12000.00');
  });
  it('lets only someone who may approve rates decide, and keeps the front desk out', async () => {
    const l = await list(); await code(call('GET', u(w, 'rate-suggestions'), FD), 403, 'PERMISSION_DENIED'); await code(decide(w, FD, 'ACCEPT', [on(l, A)]), 403, 'PERMISSION_DENIED');
    const SM = await staff(w, 'central_bookings_manager'); await ok(call('GET', u(w, 'rate-suggestions'), SM)); await code(decide(w, SM, 'ACCEPT', [on(l, A)]), 403, 'PERMISSION_DENIED');
    const other = await hotel(); await code(call('GET', u(other, 'rate-suggestions'), GM), 403, 'PERMISSION_DENIED'); expect(await price(w, A)).toBe('12000.00');
  });
  it('refuses a price other than the one that was seen, for all of them', async () => {
    const l = await list(); const x = await code(decide(w, GM, 'ACCEPT', [on(l, A), { ...on(l, B), suggested: '9000' }]), 409, 'SUGGESTION_MOVED'); expect(x.nights).toEqual([expect.objectContaining({ date: B })]);
    expect(await price(w, A)).toBe('12000.00'); await code(decide(w, GM, 'ACCEPT', [{ ...on(l, A), date: plus(D, 5) }]), 409, 'SUGGESTION_MOVED');
    await code(decide(w, GM, 'CHANGE', [on(l, A)]), 400, 'VALIDATION_FAILED'); await code(decide(w, GM, 'ACCEPT', [on(l, A)], { amount: '5' }), 400, 'VALIDATION_FAILED'); await code(decide(w, GM, 'ACCEPT', [on(l, A), on(l, A)]), 400, 'VALIDATION_FAILED');
  });
  it('sets an accepted price, quotes it, and does not build on it the next morning', async () => {
    await ok(decide(w, GM, 'ACCEPT', [on(await list(), A)], { note: 'Wedding season' })); expect(await price(w, A)).toBe('12600.00'); expect(await price(w, plus(A, 1))).toBe('12000.00');
    const q = await ok(call('POST', u(w, 'quotes'), K.k.O, { arrival: A, departure: plus(A, 1), adults: 2, channel: 'PHONE' })); expect(JSON.stringify(q.options[0])).toContain('12600.00');
    expect(on(await list(), A)).toBeUndefined(); await turnedAway(w, A, 3);                       // now five were turned away: 10% on the hotel's own 12,000, not on 12,600
    expect(on(await list(), A)).toMatchObject({ usual: '12000.00', current: '12600.00', suggested: '13200.00' });
  });
  it('keeps a changed price within 20% of the usual one, and does not ask again', async () => {
    const s = on(await list(), B); await code(decide(w, GM, 'CHANGE', [s], { amount: '14401' }), 422, 'PRICE_OUT_OF_RANGE'); await code(decide(w, GM, 'CHANGE', [s], { amount: '1' }), 422, 'PRICE_OUT_OF_RANGE');
    await ok(decide(w, GM, 'CHANGE', [s], { amount: '12500' })); expect(await price(w, B)).toBe('12500.00'); expect(on(await list(), B)).toBeUndefined();
  });
  it('leaves the price when turned down, asks again only when more speaks for it', async () => {
    await ok(decide(w, GM, 'TURN_DOWN', [on(await list(), C)])); expect(await price(w, C)).toBe('12000.00'); expect(on(await list(), C)).toBeUndefined();
    await turnedAway(w, C, 2); expect(on(await list(), C)).toMatchObject({ suggested: '13200.00' });
  });
  it('offers the usual price back when the reasons have gone', async () => {
    await adminDb.deleteFrom('quote_denial' as never).where('property_id' as never, '=', w.pid as never).execute(); const l = await list(); expect(l.items.map((i: any) => i.date)).toEqual([A, B]);
    expect(on(l, A)).toMatchObject({ current: '12600.00', suggested: '12000.00', up: false, reasons: [{ code: 'BACK' }] }); await ok(decide(w, GM, 'ACCEPT', [on(l, A)])); expect(await price(w, A)).toBe('12000.00');
    expect((await list()).items.map((i: any) => i.date)).toEqual([B]);
  });
  it('lets one of two managers through when both accept at once', async () => {
    const N = plus(D, 60); await turnedAway(w, N, 2); const s = on(await list(), N); const r = await Promise.all([decide(w, GM, 'ACCEPT', [s]), decide(w, K.k.O, 'ACCEPT', [s])]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  });
  it('keeps every decision as it was made', async () => {
    const l = await list(); expect(l.decided[0]).toMatchObject({ decision: 'ACCEPTED' }); expect(l.decided.map((d: any) => d.decision)).toContain('TURNED_DOWN'); expect(l.decided.find((d: any) => d.note === 'Wedding season')).toMatchObject({ before: '12000.00', final: '12600.00' });
    const r = await adminDb.selectFrom('audit_log').select('action').where('property_id', '=', w.pid).where('action', 'like', 'rate.suggestion_%').execute(); expect(r.length).toBe(l.decided.length);
  });
  it('passes over nights that are sold out or closed', async () => {
    const x = await hotel({ rooms: 1 }); await setBd(x, D); await turnedAway(x, A, 2); await turnedAway(x, B, 2); await turnedAway(x, C, 2); await K.book(x, { arrival: A, departure: plus(A, 1) });
    await ok(call('POST', u(x, `rate-plans/${x.bar}/restrictions`), K.k.O, { startDate: B, endDate: plus(B, 1), stopSell: true }), 201); const c = (await ok(call('GET', u(x, 'rate-changes'), K.k.O))).items[0];
    await ok(call('POST', u(x, `rate-changes/${c.id}/decision`), await staff(x, 'general_manager'), { approve: true })); expect((await list(x)).items.map((i: any) => i.date)).toEqual([C]);
  });
});

describe('the forecast, last year and the budget', () => {
  it('reads them for each night', async () => {
    const x = await hotel(); await setBd(x, D); const N = plus(D, 5); const t = K.k.T.tenantId;
    await history(x, 6, 5, 1);                                                                   // five days ahead one room is usually booked; in the end all six are
    await ok(call('PUT', u(x, 'budgets/2026-11'), K.k.O, { roomRevenue: '300000', occupancyPct: 60 }));
    await adminDb.insertInto('booking_snapshot_run' as never).values({ tenant_id: t, property_id: x.pid, snapshot_date: plus(D, -366), source: 'MANUAL', horizon_days: 365, rows: 1 } as never).execute();
    await adminDb.insertInto('booking_snapshot' as never).values({ tenant_id: t, property_id: x.pid, snapshot_date: plus(D, -366), stay_date: plus(N, -363), room_type_id: x.rt, channel: 'PHONE', rooms: 5, revenue_minor: '0' } as never).execute();
    await K.book(x, { arrival: N, departure: plus(N, 1) }); const l = await list(x); expect(l.basis).toMatchObject({ forecast: true, lastYear: true, budget: true }); const s = on(l, N);
    expect(s.reasons).toEqual([{ code: 'FORECAST', pct: 15, v: { p: 100 } }, { code: 'BUDGET_UP', pct: 5, v: { m: '2026-11', q: 60, p: 100 } }, { code: 'PACE_DOWN', pct: -5, v: { n: 1, u: 5 } }]); expect(s.suggested).toBe('13800.00');
    // a live occupancy rule takes over what rests on occupancy
    const r = (await ok(call('POST', u(x, 'pricing-rules'), K.k.O, { name: 'Busy', kind: 'OCCUPANCY', threshold: 80, adjustPct: 15 }), 201)).id; expect(on(await list(x), N)).toBeDefined();
    await ok(call('POST', u(x, `pricing-rules/${r}/approve`), await staff(x, 'general_manager'), {})); const m = await list(x); expect(m.basis.occupancyRule).toBe(true); expect(on(m, N).reasons.map((y: any) => y.code)).toEqual(['PACE_DOWN']);
  });
});

describe('the report', () => {
  it('shows what was sold after each decision', async () => {
    const x = await hotel(); await setBd(x, D); const N = plus(D, 3), M = plus(D, 4); await turnedAway(x, N, 2); await turnedAway(x, M, 2); await K.book(x, { arrival: N, departure: plus(N, 1) });
    const l = await list(x); await ok(decide(x, K.k.O, 'ACCEPT', [on(l, N)])); await ok(decide(x, K.k.O, 'TURN_DOWN', [on(l, M)])); await K.book(x, { arrival: N, departure: plus(N, 1), rooms: 2 });
    const r = await ok(call('GET', u(x, `insights/price-suggestions?from=${D}&to=${plus(D, 10)}`), K.k.O)); const body = r.result ?? r;
    expect(body.rows).toEqual([expect.objectContaining({ date: N, decision: 'Accepted', prior: 1, after: 2, own: 2, before: '1200000', final: '1260000', gain: '120000' }), expect.objectContaining({ date: M, decision: 'Turned down', after: 0, gain: null })]);
    expect(body.kpis.find((k: any) => k.key === 'gain').value).toBe('1200.00');
  });
});
