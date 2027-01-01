import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { median, rising } from '../src/insights/briefing.js';
import { BRIEF, sayBrief } from '../src/insights/briefing-text.js';
import { p1Kit } from './p1-kit.js';
import { adminDb, as } from './harness.js';

// Phase 3, work package G6 (docs/opera-gap-analysis/04-phase-3-plan.md): the morning account of what changed (31.25). Each branch's day is set against the same day last
// week and the month's budget, and what stands out is listed by fixed rules; every sentence carries the address of the screen its figures are on, and says what it says.
const K = p1Kit('brief');
const { call, ok, code, hotel, u, staff, at, setBd } = K;
type W = Awaited<ReturnType<typeof hotel>>; type H = Record<string, string>;
const plus = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const brief = async (q: string, h: H = K.k.O) => ok(call('GET', `/v1/what-changed${q}`, h));
const of = (b: any, w: W) => b.branches.find((x: any) => x.id === w.pid);
const codes = (ls: any[]) => ls.flatMap((l) => l.parts.map((p: any) => p.code));
const part = (ls: any[], c: string) => ls.flatMap((l) => l.parts).find((p: any) => p.code === c)?.v;
const link = (ls: any[], c: string): string => ls.find((l) => l.parts.some((p: any) => p.code === c))?.link;

/** Nights already closed: what the night audit leaves behind. */
const closed = async (w: W, days: string[]) => {
  const t = K.k.T.tenantId; const runId = (await adminDb.insertInto('night_audit_run').values({ tenant_id: t, property_id: w.pid, business_date: days[0]!, status: 'COMPLETED', started_by: K.k.T.ownerUserId } as never).returning('id').executeTakeFirstOrThrow()).id;
  for (const d of days) await adminDb.insertInto('daily_property_stats').values({ tenant_id: t, property_id: w.pid, business_date: d, run_id: runId, currency: 'PKR', rooms_total: 4, rooms_out_of_order: 0, rooms_available: 4, rooms_sold: 1, occupancy_bp: 2500, room_revenue_minor: '0', fees_minor: '0', other_revenue_minor: '0',
    adr_minor: '0', revpar_minor: '0', arrivals: 0, departures: 0, in_house: 0, no_shows: 0, cancellations: 0, guest_ledger_minor: '0', advance_deposits_minor: '0', payments: '{}', cashier_variance_minor: '0', details: '{}' } as never).execute();
};
const night = (w: W, line: string, d: string, minor: string) => adminDb.insertInto('stay_night').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, reservation_room_id: line, business_date: d, source: 'BASE', room_minor: minor, extras_minor: '0', total_minor: minor } as never).execute();
let ref = 0;
const complaint = (w: W, d: string, confidentiality = 'NORMAL', type = 'GUEST_COMPLAINT') => adminDb.insertInto('case_record').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, ref: `T-${++ref}`, type, severity: 'LOW', confidentiality, occurred_at: `${d}T08:00:00Z`, reported_at: `${d}T08:00:00Z`, sla_due_at: `${d}T20:00:00Z`, description: 'Too loud', reported_by: K.k.T.ownerUserId } as never).execute();

const D = '2026-11-20'; const LW = '2026-11-13'; let a: W; let b: W; let GM: H;
beforeAll(async () => {
  await K.setup(); a = await hotel({ rooms: 4 }); b = await hotel({ rooms: 4 }); GM = await staff(a, 'general_manager'); const O = K.k.O;
  await setBd(a, D); await setBd(b, D); at(D, '10:00');
  const r1 = await K.book(a, { arrival: D, departure: plus(D, 1) }); const r2 = await K.book(a, { arrival: D, departure: plus(D, 1) });
  await ok(call('POST', u(a, 'cashier/sessions'), O, { openingFloat: '0' }), 201); const s = (await adminDb.selectFrom('cashier_session').select('id').where('property_id', '=', a.pid).executeTakeFirstOrThrow()).id;
  await K.checkIn(a, r1, a.room['101']!); await K.checkIn(a, r2, a.room['102']!);
  const r3 = await K.book(b, { arrival: D, departure: plus(D, 1) }); await K.checkIn(b, r3, b.room['101']!);
  await ok(call('POST', u(a, `reservations/${r1.id}/payments`), O, { method: 'CASH', amount: '5000' }, K.key()), 201);
  await ok(call('POST', u(a, `cashier/sessions/${s}/close`), O, { counted: '4800', note: 'Short' }));
  const fridays = [1, 2, 3, 4].map((n) => plus(D, -7 * n)); await closed(a, [...fridays, plus(D, -2)]); await closed(b, [plus(D, -30)]);
  for (const d of fridays) await night(a, r1.lines[0].id, d, '1000000');
  await ok(call('PUT', u(a, 'budgets/2026-11'), O, { roomRevenue: '300000', occupancyPct: 60 }));
  await complaint(a, D); await complaint(a, D, 'RESTRICTED'); await complaint(a, D, 'NORMAL', 'SECURITY'); await complaint(a, LW); await complaint(a, LW, 'NORMAL', 'SERVICE_FAILURE');
});
afterAll(() => K.teardown());

describe('the rules', () => {
  it('takes the middle night as the usual one, so one full or empty night does not move it', () => {
    expect(median([1n, 100n, 3n])).toBe(3n); expect(median([1n, 3n, 5n, 1000n])).toBe(4n);
  });
  it('calls a week a rise only from three, and from one and a half times an average week', () => {
    expect(rising(2, 0)).toBe(false); expect(rising(3, 0)).toBe(true); expect(rising(3, 8)).toBe(true); expect(rising(3, 9)).toBe(false); expect(rising(6, 16)).toBe(true); expect(rising(5, 16)).toBe(false);
  });
  it('writes the figures into the sentence', () => {
    expect(sayBrief([{ code: 'REV_LOW', v: { p: 40, w: D, a: '1234567.50', b: '20.00' } }], 'PKR')).toBe('Room revenue was 40% below what this branch usually makes on a Friday: PKR 1,234,567, where PKR 20 is usual.');
    expect(sayBrief([{ code: 'NO_BUDGET', v: { m: '2026-11' } }], 'PKR')).toContain('for November,'); expect(sayBrief([{ code: 'CASH', v: { a: '-500.00', b: '0.00' } }], 'PKR')).toContain('-PKR 500 was collected');
    expect(sayBrief([{ code: 'BEHIND', v: { d: D } }], 'PKR')).toMatch(/Friday,? 20 November/);
  });
  it('has the same English in the staff app, and Urdu for every sentence', async () => {
    const g6 = (await import(new URL('../../staff-web/src/i18n/g6.ts', import.meta.url).href)) as { g6En: Record<string, string>; g6Ur: Record<string, string> };
    for (const [k, v] of Object.entries(BRIEF)) { expect(g6.g6En[`bi.${k}`], k).toBe(v); expect(g6.g6Ur[`bi.${k}`], k).toBeTruthy(); }
  });
});

describe('a day that is still running', () => {
  it('says so, and is not set beside last week’s finished day', async () => {
    const x = of(await brief(`?date=${D}`), a); expect(x.state).toBe('OPEN'); const c = codes(x.lines);
    expect(c[0]).toBe('OPEN'); for (const k of ['OCC_LW', 'RATE_UP', 'REV_UP', 'CASH_LW', 'COMP_LW']) expect(c).not.toContain(k);
    expect(codes(x.alerts)).toEqual(['DRAWER_SHORT']);                                            // a night's revenue is judged only when it is over; a wrong count is told at once
  });
});

describe('a finished day', () => {
  beforeAll(async () => { at(D, '23:30'); await ok(call('POST', u(a, 'night-audit/runs'), K.k.O, {})); await ok(call('POST', u(b, 'night-audit/runs'), K.k.O, {})); });

  it('is set against the same day last week and the budget', async () => {
    const d = await brief(''); expect(d.date).toBe(D); expect(d.latest).toBe(plus(D, 1)); const x = of(d, a); expect(x.state).toBe('CLOSED');
    expect(part(x.lines, 'OCC')).toEqual({ n: 2, of: 4, p: 50 }); expect(part(x.lines, 'OCC_LW')).toEqual({ p: 25 });
    expect(part(x.lines, 'RATE')).toEqual({ a: '12000.00' }); expect(part(x.lines, 'RATE_UP')).toEqual({ b: '2000.00' });
    expect(part(x.lines, 'REV')).toEqual({ a: '24000.00' }); expect(part(x.lines, 'REV_UP')).toEqual({ p: 140, b: '10000.00' });
    expect(part(x.lines, 'BUD_UNDER')).toEqual({ m: '2026-11', a: '44000.00', p: 78, b: '200000.00' }); expect(part(x.lines, 'BUD_OCC')).toEqual({ p: 5, q: 60 });
    expect(part(x.lines, 'CASH')).toEqual({ a: '5000.00', b: '5000.00' }); expect(part(x.lines, 'CASH_LW')).toEqual({ a: '0.00' });
    expect(codes(x.lines)).toContain('COMP_1'); expect(part(x.lines, 'COMP_LW')).toEqual({ n: 2 });      // the restricted case and the security case are not guest complaints here
    expect(part(x.alerts, 'REV_HIGH')).toEqual({ p: 140, w: D, a: '24000.00', b: '10000.00' }); expect(x.alerts.find((l: any) => l.parts[0].code === 'REV_HIGH').tone).toBe('GOOD');
    expect(part(x.alerts, 'DRAWER_SHORT')).toEqual({ a: '200.00' });
  });

  it('has nothing to compare a new branch with, and leaves the comparison of all branches out', async () => {
    const d = await brief(`?date=${D}`); const y = of(d, b); const c = codes(y.lines);
    expect(c).not.toContain('OCC_LW'); expect(c).not.toContain('REV_UP'); expect(part(y.lines, 'NO_BUDGET')).toEqual({ m: '2026-11' }); expect(y.alerts).toEqual([]);
    expect(codes([d.all])).toEqual(['ALL']); expect(d.all.parts[0].v).toEqual({ n: 3, of: 8, a: '36000.00' });
  });

  it('opens the figures each sentence comes from', async () => {
    const x = of(await brief(`?date=${D}`), a); const at_ = `&at=${a.pid}`; const O = K.k.O;
    for (const l of [...x.lines, ...x.alerts]) expect(l.link.endsWith(at_)).toBe(true);
    const report = async (l: string) => { const q = new URLSearchParams(l.split('?')[1]); const id = q.get('r'); expect(q.get('tab')).toBe('center'); for (const k of ['tab', 'r', 'at']) q.delete(k); return ok(call('GET', u(a, `insights/${id}?${q}`), O)); };
    const day = await ok(call('GET', u(a, `day-review?date=${new URLSearchParams(link(x.lines, 'REV').split('?')[1]).get('date')}`), O));
    expect(day.sales.rooms.amount).toBe('24000.00'); expect(day.counts).toMatchObject({ inHouse: 2, sellable: 4, occupancyPct: 50 }); expect(day.collected.net.amount).toBe('5000.00');
    const bud = await report(link(x.lines, 'BUD_UNDER')); expect(bud.rows[0]).toMatchObject({ actual: '44000.00', todate: '200000.00', varPct: -78 }); expect(bud.notes[0]).toContain(D);      // as at that day, though the branch has moved on
    expect((await report(link(x.lines, 'COMP_1'))).rows).toHaveLength(2);                           // the owner may see restricted cases in the report: the account never counts them
    const gm = await call('GET', u(a, `insights/complaints-incidents?basis=reported&view=guest&from=${D}&to=${D}`), GM); expect(gm.statusCode).toBe(200);
    expect((await report(link(x.alerts, 'DRAWER_SHORT'))).rows.map((r: any) => r.variance)).toEqual(['-20000']);
  });

  it('notices a night far below the usual, and keeps quiet with fewer than four nights to judge by', async () => {
    await closed(a, [plus(D, -35)]); const low = of(await brief(`?date=${plus(D, -2)}`), a); expect(codes(low.alerts)).toEqual([]); expect(codes(low.lines)).toContain('NONE_SOLD');       // a Wednesday: no earlier one
    const w = await hotel({ rooms: 4 }); const was = await K.book(w, { arrival: '2026-11-20', departure: '2026-11-21' }); await setBd(w, D); at(D, '12:00'); await K.checkIn(w, was, w.room['101']!);
    const wed = [1, 2, 3, 4].map((n) => plus('2026-11-18', -7 * n)); await closed(w, ['2026-11-18', ...wed.slice(0, 3)]); for (const d of wed) await night(w, was.lines[0].id, d, '1000000');
    expect(codes(of(await brief('?date=2026-11-18'), w).alerts)).toEqual([]);
    await closed(w, [wed[3]!]); const x = of(await brief('?date=2026-11-18'), w); expect(part(x.alerts, 'REV_LOW')).toEqual({ p: 100, w: '2026-11-18', a: '0.00', b: '10000.00' }); expect(x.alerts[0].tone).toBe('BAD');
    await setBd(w, plus(D, 1));
  });

  it('is in the owners’ email, with what stands out first and a link on every sentence', async () => {
    const was = process.env.PUBLIC_BASE_URL; process.env.PUBLIC_BASE_URL = 'https://app.hotel.test';
    try {
      const m = await ok(call('GET', `/v1/daily-summary?date=${D}`, K.k.O)); const html = m.html as string;
      expect(html.indexOf('What stands out')).toBeGreaterThan(html.indexOf('What changed')); expect(html.indexOf('What changed')).toBeLessThan(html.indexOf('Night closed</h3>'));
      expect(html).toContain(`<a href="https://app.hotel.test/#/reports?tab=day&amp;date=${D}&amp;at=${a.pid}"`); expect(html).toContain('Room revenue was PKR 24,000. That is 140% more than on the same day last week (PKR 10,000).');
      // a guest who never came counts nowhere in the email: not in its table, and not in the account
      const ghost = await K.book(a, { arrival: plus(D, 1), departure: plus(D, 3) }); await night(a, ghost.lines[0].id, D, '1200000');
      const again = (await ok(call('GET', `/v1/daily-summary?date=${D}`, K.k.O))).html as string; expect(again).toContain('2/4 (50%)'); expect(again).not.toContain('3/4'); expect(part(of(await brief(`?date=${D}`), a).lines, 'BUD_UNDER').a).toBe('44000.00');
      expect(html).toContain('The front desk cash was counted PKR 200 short.'); expect(m.text).toContain('WHAT CHANGED'); expect(m.text).toContain(`https://app.hotel.test/#/reports?tab=day&date=${D}&at=${a.pid}`);
    } finally { if (was === undefined) delete process.env.PUBLIC_BASE_URL; else process.env.PUBLIC_BASE_URL = was; }
  });
});

describe('who sees what', () => {
  it('shows a manager their own branch only, and nobody else anything', async () => {
    const d = await brief(`?date=${D}`, GM); expect(d.branches.map((x: any) => x.id)).toEqual([a.pid]); expect(d.all).toBeNull();
    await code(call('GET', `/v1/what-changed?branchId=${b.pid}`, GM), 403, 'PERMISSION_DENIED'); await code(call('GET', '/v1/what-changed', await staff(a, 'front_desk_agent')), 403, 'PERMISSION_DENIED');
    expect((await brief(`?branchId=${b.pid}`)).branches.map((x: any) => x.id)).toEqual([b.pid]);
  });
  it('leaves out what the person may not open', async () => {
    const t = K.k.T.tenantId; const role = (await adminDb.insertInto('role').values({ tenant_id: t, key: 'only_manage', name: 'Only figures' } as never).returning('id').executeTakeFirstOrThrow()).id;
    await adminDb.insertInto('role_permission').values({ tenant_id: t, role_id: role, permission_key: 'management.view' } as never).execute();
    const h = await staff(a, 'only_manage'); const x = of(await brief(`?date=${D}`, h), a);
    expect(codes(x.lines)).toContain('REV_UP'); expect(codes(x.lines).filter((c: string) => c.startsWith('COMP'))).toEqual([]); expect(codes(x.alerts)).toEqual(['REV_HIGH']);
    expect(link(x.lines, 'BUD_UNDER')).toBe(`/reports?tab=budgets&at=${a.pid}`);                    // without the Reporting Center, the budget's own screen
  });
  it('refuses a day to come and a day that is none', async () => {
    await code(call('GET', '/v1/what-changed?date=2030-01-01', K.k.O), 422, 'FUTURE_DATE'); await code(call('GET', '/v1/what-changed?date=yesterday', K.k.O), 400, 'VALIDATION_FAILED');
    expect(of(await brief('?date=2026-01-05'), a)).toMatchObject({ state: 'NONE', lines: [], alerts: [] });
  });
  it('does not write about a day a branch has not reached', async () => {
    await setBd(b, D); try { const d = await brief(`?date=${plus(D, 1)}`); const y = of(d, b); expect(y.state).toBe('BEHIND'); expect(y.lines).toEqual([{ parts: [{ code: 'BEHIND', v: { d: D } }], link: `/reports?tab=nightaudit&at=${b.pid}`, tone: 'PLAIN' }]); expect(d.all).toBeNull(); } finally { await setBd(b, plus(D, 1)); }
  });
});

// Cancellations and cases are stamped with the real time, so this branch lives on the real date.
describe('what rises over a week, and what a meter shows', () => {
  let w: W; let today: string; let h: H;
  beforeAll(async () => {
    w = await hotel({ rooms: 6 }); h = await staff(w, 'general_manager'); const { testClock } = await import('./harness.js'); testClock.reset();
    today = (await ok(call('GET', u(w, 'utilities'), h))).today; await setBd(w, today);
  });
  const cancel = async () => { const r = await K.book(w, { arrival: plus(today, 20), departure: plus(today, 21) }); await ok(call('POST', u(w, `reservations/${r.id}/cancel`), K.k.O, { reason: 'Plans changed' }, K.key())); };
  const now = async () => of(await brief(`?date=${today}&branchId=${w.pid}`, h), w);

  it('tells cancellations and complaints once there are weeks to compare with', async () => {
    for (let n = 0; n < 3; n += 1) { await cancel(); await complaint(w, today); }
    expect(codes((await now()).alerts)).toEqual([]);                                               // the branch has no four weeks behind it yet
    await closed(w, [plus(today, -40)]); const x = await now(); expect(codes(x.alerts)).toEqual(['CANCEL', 'COMPLAINTS']); expect(part(x.alerts, 'CANCEL')).toEqual({ n: 3, u: 0 }); expect(part(x.alerts, 'COMPLAINTS')).toEqual({ n: 3, u: 0 });
    const q = new URLSearchParams(link(x.alerts, 'CANCEL').split('?')[1]); expect((await ok(call('GET', u(w, `insights/cancellations?basis=cancelled&view=cancelled&from=${q.get('from')}&to=${q.get('to')}`), h))).rows).toHaveLength(3);
    for (let n = 0; n < 9; n += 1) await complaint(w, plus(today, -7 - n));                        // three in a week is not a rise where more than two a week are usual
    expect(codes((await now()).alerts)).toEqual(['CANCEL']);
  });
  it('tells a meter’s jump on the day it was read, and not the day after', async () => {
    const m = (await ok(call('POST', u(w, 'utilities/meters'), h, { name: 'Main meter', kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING', jumpPct: 30 }), 201)).id;
    const reads: Array<[number, string]> = [[-40, '1000'], [-30, '1100'], [-20, '1200'], [-11, '1290'], [-1, '1590']];
    for (const [d, value] of reads) await ok(call('POST', u(w, `utilities/meters/${m}/readings`), h, { on: plus(today, d), value }), 201);
    const y = of(await brief(`?date=${plus(today, -1)}&branchId=${w.pid}`, h), w); expect(y.state).toBe('NONE'); expect(y.alerts).toEqual([]);
    await closed(w, [plus(today, -1)]); expect(part(of(await brief(`?date=${plus(today, -1)}&branchId=${w.pid}`, h), w).alerts, 'METER')).toEqual({ x: 'Main meter', p: 200 });
    expect(codes((await now()).alerts)).not.toContain('METER');
  });
});
