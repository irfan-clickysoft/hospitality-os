import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { as, provision } from './harness.js';
import { p1Kit } from './p1-kit.js';
import { byMonth, dueState, steps, type Live } from '../src/maintenance/utilities.js';

// Phase 3, work package G3 (docs/opera-gap-analysis/04-phase-3-plan.md): electricity and utility monitoring (31.19). A branch lists its meters; a
// reading is the number on the meter or an amount; what was used is worked out between the live readings; a reading far over the meter's usual is a
// jump; the month's cost is the bill, or an estimate until it is typed in; the report sets use and cost beside the room nights the audit counted.
// Readings go by the branch's own date (the real one, read from the list), so every date here is counted back from it.
const K = p1Kit('util');
const { call, ok, hotel, u, staff, adminDb } = K;
const code = async (r: Promise<any>) => (await r).json().code as string;
type W = Awaited<ReturnType<typeof hotel>>; type H = Record<string, string>;
let w: W; let w2: W; let today: string; let GM: H; let TECH: H; let ACC: H; let MAID: H; let FD: H; let GM2: H; const meter: Record<string, string> = {};
const day = (add: number, from = today) => new Date(Date.parse(`${from}T00:00:00Z`) + add * 86_400_000).toISOString().slice(0, 10);
const U = (tail = '', x: W = w) => u(x, `utilities${tail}`);
const list = async (h: H = TECH, x: W = w) => ok(call('GET', U('', x), h));
const one = async (name: string, h: H = TECH) => ((await list(h)).meters as any[]).find((m) => m.name === name);
const add = async (name: string, body: object, x: W = w, h: H = GM) => { meter[name] = (await ok(call('POST', U('/meters', x), h, { name, ...body }), 201)).id; return meter[name]!; };
const read = (name: string, on: string, value: string, extra: object = {}, h: H = TECH, x: W = w) => call('POST', U(`/meters/${meter[name]}/readings`, x), h, { on, value, ...extra });
const live = (rows: Array<[string, number, boolean?, (number | null)?, (number | null)?]>): Live[] => rows.map(([on, value, restart, rateMinor, costMinor], k) => ({ id: `r${k}`, on, value, restart: !!restart, rateMinor: rateMinor ?? null, costMinor: costMinor ?? null }));

beforeAll(async () => {
  await K.setup(); w = await hotel({ rooms: 4 }); w2 = await hotel({ rooms: 4 });
  GM = await staff(w, 'general_manager'); TECH = await staff(w, 'maintenance_technician'); ACC = await staff(w, 'accountant', 'TENANT'); MAID = await staff(w, 'housekeeper'); FD = await staff(w, 'front_desk_agent');
  GM2 = await staff(w2, 'general_manager');
  today = (await ok(call('GET', U(), GM))).today;
});
afterAll(() => K.teardown());

describe('working a meter’s readings into what was used', () => {
  it('takes the difference between two readings over the days between them, and judges a jump against the intervals before', () => {
    const r = steps('READING', 50, live([['2026-03-01', 1000], ['2026-03-02', 1100], ['2026-03-03', 1200], ['2026-03-05', 1400], ['2026-03-06', 1560], ['2026-03-07', 1900]]));
    expect(r.steps.map((s) => [s.used, s.days, s.perDay, s.usual, s.over, s.jump])).toEqual([
      [null, null, null, null, null, false],                 // the first reading uses nothing
      [100, 1, 100, null, null, false], [100, 1, 100, null, null, false],
      [200, 2, 100, null, null, false],                      // two days between them: 100 a day; and still too little history to judge
      [160, 1, 160, 100, 60, true],                          // three intervals behind it now: 60% over a usual of 100 a day, with the limit at 50
      [340, 1, 340, 112, 204, true]]);                       // the usual has moved with it: 560 over 5 days
    expect(r.usual).toBe(150);                               // what the next reading will be judged against: 900 over 6 days
    expect(steps('READING', 70, live([['2026-03-01', 0], ['2026-03-02', 100], ['2026-03-03', 200], ['2026-03-04', 300], ['2026-03-05', 460]])).steps.at(-1)).toMatchObject({ over: 60, jump: false });   // a wider limit lets the same day pass
  });
  it('starts again where the meter was replaced, or where its number went down, and counts nothing across that', () => {
    const r = steps('READING', 50, live([['2026-03-01', 9000], ['2026-03-02', 9100], ['2026-03-03', 12, true], ['2026-03-04', 110], ['2026-03-05', 50]]));
    expect(r.steps.map((s) => [s.restart, s.used, s.from])).toEqual([[false, null, null], [false, 100, '2026-03-01'], [true, null, null], [false, 98, '2026-03-03'], [true, null, null]]);
  });
  it('takes an amount as it is, judges the amounts of one day together, and costs each by what was typed or the price of a unit', () => {
    const r = steps('AMOUNT', 50, live([['2026-03-01', 100, false, 30000], ['2026-03-11', 100, false, 30000], ['2026-03-21', 100, false, null], ['2026-03-31', 100, false, 30000, 2_500_000], ['2026-04-04', 60, false, 30000], ['2026-04-04', 60, false, 30000]]));
    expect(r.steps.map((s) => [s.used, s.days, s.perDay, s.over, s.jump, s.estMinor])).toEqual([
      [100, null, null, null, false, 3_000_000], [100, 10, 10, null, false, 3_000_000], [100, 10, 10, null, false, null], [100, 10, 10, null, false, 2_500_000],   // three intervals are needed before one is judged
      [60, null, null, null, false, 1_800_000], [60, 4, 30, 200, true, 1_800_000]]);       // 120 in four days is 30 a day against 10: the day's last entry carries the verdict
  });
  it('spreads the use between two readings evenly over the days between them, so each month gets its share', () => {
    const s = steps('READING', 50, live([['2026-01-25', 0, false, 1000], ['2026-02-04', 100, false, 1000], ['2026-02-10', 160, false, null]])).steps;
    expect([...byMonth('READING', s)]).toEqual([['2026-01', { used: 60, est: 60_000 }], ['2026-02', { used: 100, est: null }]]);   // six days of January, four of February; February also holds use with no price, so it has no estimate
    const a = steps('AMOUNT', 50, live([['2026-01-31', 40, false, 500], ['2026-02-01', 10, false, null, 7_000]])).steps;
    expect([...byMonth('AMOUNT', a)]).toEqual([['2026-01', { used: 40, est: 20_000 }], ['2026-02', { used: 10, est: 7_000 }]]);       // an amount belongs to its own day
  });
  it('says when a meter’s next reading is due, from its last reading or the day it was listed', () => {
    const m = { mode: 'READING' as const, read_every: 'DAY' as const, active: true };
    expect(dueState(m, null, '2026-03-10', '2026-03-10')).toEqual({ due: true, late: false });       // listed today, never read: due, not late
    expect(dueState(m, null, '2026-03-08', '2026-03-10')).toEqual({ due: true, late: true });
    expect(dueState(m, '2026-03-10', '2026-03-01', '2026-03-10')).toEqual({ due: false, late: false });
    expect(dueState(m, '2026-03-09', '2026-03-01', '2026-03-10')).toEqual({ due: true, late: false }); // yesterday's: today's is due
    expect(dueState(m, '2026-03-08', '2026-03-01', '2026-03-10')).toEqual({ due: true, late: true });  // a whole day was missed
    expect(dueState({ ...m, read_every: 'MONTH' }, '2026-02-08', '2026-01-01', '2026-03-10')).toEqual({ due: true, late: false });
    expect(dueState({ ...m, read_every: 'MONTH' }, '2026-02-07', '2026-01-01', '2026-03-10')).toEqual({ due: true, late: true });
    expect(dueState({ ...m, read_every: 'WEEK' }, '2026-03-04', '2026-01-01', '2026-03-10')).toEqual({ due: false, late: false });
    expect(dueState({ ...m, mode: 'AMOUNT' }, null, '2026-01-01', '2026-03-10')).toEqual({ due: false, late: false });   // an amount is entered when there is one
    expect(dueState({ ...m, active: false }, '2026-01-01', '2026-01-01', '2026-03-10')).toEqual({ due: false, late: false });
  });
});

describe('a branch’s meters and their readings', () => {
  it('lets a manager or the accountant list the meters, maintenance read them, and nobody else see them', async () => {
    expect(await code(call('GET', U(), MAID))).toBe('PERMISSION_DENIED'); expect(await code(call('GET', U(), FD))).toBe('PERMISSION_DENIED');
    expect(await list()).toMatchObject({ meters: [], due: 0, jumps: 0, currency: 'PKR' });
    expect(await code(call('POST', U('/meters'), TECH, { name: 'Main meter', kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING' }))).toBe('PERMISSION_DENIED');       // maintenance reads, it does not set up
    await add('Main meter', { kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING', rate: '50', meterNo: 'KE-4471' });
    await add('Generator diesel', { kind: 'DIESEL', unit: 'litres', mode: 'AMOUNT', rate: '300' }, w, ACC);                                                     // the accountant may: the price of a unit is theirs to know
    await add('Water tanker', { kind: 'WATER', unit: 'tanker', mode: 'AMOUNT' });
    await add('Gas', { kind: 'GAS', unit: 'm3', mode: 'READING', readEvery: 'MONTH', jumpPct: 80 });
    expect(await code(call('POST', U('/meters'), GM, { name: ' main METER ', kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING' }))).toBe('UTILITY_METER_EXISTS');
    for (const bad of [{ jumpPct: 5 }, { unit: '' }, { rate: '0' }, { kind: 'STEAM' }, { mode: 'GUESS' }, { readEvery: 'YEAR' }])
      expect(await code(call('POST', U('/meters'), GM, { name: 'Another', kind: 'OTHER', unit: 'u', mode: 'READING', ...bad }))).toBe('VALIDATION_FAILED');
    const all = await list();
    expect(all.meters.map((m: any) => [m.name, m.kind, m.unit, m.mode, m.readEvery, m.rate, m.jumpPct, m.meterNo, m.due, m.late, m.last])).toEqual([
      ['Generator diesel', 'DIESEL', 'litres', 'AMOUNT', 'DAY', '300.00', 50, null, false, false, null],
      ['Main meter', 'ELECTRICITY', 'kWh', 'READING', 'DAY', '50.00', 50, 'KE-4471', true, false, null],         // never read: its first reading is due, and it is not late on the day it was listed
      ['Gas', 'GAS', 'm3', 'READING', 'MONTH', null, 80, null, true, false, null],
      ['Water tanker', 'WATER', 'tanker', 'AMOUNT', 'DAY', null, 50, null, false, false, null]]);
    expect(all.due).toBe(2);
    expect(await code(read('Main meter', today, '1000', {}, ACC))).toBe('PERMISSION_DENIED');                              // the accountant sets up and reads the report; the reading is maintenance’s
  });

  it('works out what a reading used from the one before, and refuses a reading that cannot be', async () => {
    const got: any[] = [];
    for (const [back, value] of [[10, '15000'], [9, '15100'], [8, '15200.5'], [6, '15400.5'], [5, '15500.5']] as const) got.push(await ok(read('Main meter', day(-back), value), 201));
    expect(got.map((r) => [r.used, r.days, r.perDay, r.usual, r.over, r.jump, r.cost])).toEqual([
      [null, null, null, null, null, false, null], [100, 1, 100, null, null, false, '5000.00'], [100.5, 1, 100.5, null, null, false, '5025.00'],
      [200, 2, 100, null, null, false, '10000.00'], [100, 1, 100, 100.125, 0, false, '5000.00']]);   // a day was skipped: 200 over two days; then enough history to judge
    expect(got[1]).toMatchObject({ meter: 'Main meter', unit: 'kWh', on: day(-9), value: 15100, from: day(-10), restart: false });
    expect(await code(read('Main meter', day(1), '15600'))).toBe('UTILITY_DATE_FUTURE');
    expect(await code(read('Main meter', day(-5), '15500.5'))).toBe('UTILITY_READING_EXISTS');
    const below = await read('Main meter', day(-4), '15400'); expect(below.statusCode).toBe(409); expect(below.json()).toMatchObject({ code: 'UTILITY_READING_BELOW', last: 15500.5, on: day(-5) });
    const above = await read('Main meter', day(-7), '15401'); expect(above.statusCode).toBe(409); expect(above.json()).toMatchObject({ code: 'UTILITY_READING_ABOVE', next: 15400.5, on: day(-6) });
    expect(await ok(read('Main meter', day(-7), '15300.5'), 201)).toMatchObject({ used: 100, days: 1, from: day(-8) });   // the skipped day is filled in later, between its neighbours
    for (const bad of [{ value: '-5' }, { value: '12.3456' }, { value: 'abc' }, { on: '2026-02-30' }, { cost: '100' }])
      expect([400]).toContain((await call('POST', U(`/meters/${meter['Main meter']}/readings`), TECH, { on: day(-3), value: '15600', ...bad })).statusCode);    // a meter’s number has no cost of its own
    expect(await code(call('POST', U(`/meters/${meter['Gas']}/readings`), MAID, { on: today, value: '5' }))).toBe('PERMISSION_DENIED');
    const m = await one('Main meter');
    expect(m).toMatchObject({ due: true, late: true, usual: 100.1, last: { on: day(-5), value: 15500.5, used: 100, jump: false } });   // five days without a reading of a meter read daily
    expect(m.recent.map((r: any) => r.on)).toEqual([day(-5), day(-6), day(-7), day(-8)]);
  });

  it('calls a reading a jump when it uses far more a day than the meter’s usual, and lets a wrong reading be voided', async () => {
    const jump = await ok(read('Main meter', today, '16800'), 201);                                   // 1,299.5 in five days is 259.9 a day against 100
    expect(jump).toMatchObject({ used: 1299.5, days: 5, perDay: 259.9, usual: 100.1, over: 160, jump: true, cost: '64975.00' });
    expect(await list()).toMatchObject({ jumps: 1 }); expect(await one('Main meter')).toMatchObject({ due: false, late: false, last: { jump: true, over: 160 } });
    expect(await code(call('POST', U(`/readings/${jump.id}/void`), GM, { reason: 'x' }))).toBe('VALIDATION_FAILED');
    expect(await code(call('POST', U(`/readings/${jump.id}/void`), ACC, { reason: 'A digit too many' }))).toBe('PERMISSION_DENIED');
    expect(await ok(call('POST', U(`/readings/${jump.id}/void`), TECH, { reason: 'A digit too many' }))).toMatchObject({ meter: 'Main meter', on: today });
    expect(await code(call('POST', U(`/readings/${jump.id}/void`), TECH, { reason: 'Again' }))).toBe('UTILITY_READING_VOID');
    expect(await one('Main meter')).toMatchObject({ due: true, last: { on: day(-5) } }); expect(await list()).toMatchObject({ jumps: 0 });   // every figure is worked out again without it
    expect(await ok(read('Main meter', today, '16000.5', { note: 'Read at the main board' }), 201)).toMatchObject({ used: 500, days: 5, perDay: 100, over: 0, jump: false });
    const month = await ok(call('GET', U(`/meters/${meter['Main meter']}/readings?month=${today.slice(0, 7)}`), ACC));
    expect(month.items.slice(0, 2).map((r: any) => [r.on, r.value, r.used, r.voided, r.voidReason, r.note, !!r.by, !!r.voidedBy]).sort((a: any, b: any) => a[1] - b[1])).toEqual([
      [today, 16000.5, 500, false, null, 'Read at the main board', true, false], [today, 16800, null, true, 'A digit too many', null, true, true]]);   // the voided one stays on the record, and counts for nothing
    expect(await code(call('GET', U(`/meters/${meter['Main meter']}/readings?month=2026-13`), ACC))).toBe('VALIDATION_FAILED');
  });

  it('starts counting again when a meter is replaced, and reads a monthly meter once a month', async () => {
    expect(await ok(read('Gas', day(-40), '500'), 201)).toMatchObject({ used: null });
    expect(await ok(read('Gas', day(-10), '560'), 201)).toMatchObject({ used: 60, days: 30, perDay: 2, cost: null });       // no price of a unit: no estimate
    expect(await one('Gas')).toMatchObject({ due: false, late: false });                              // read ten days ago, and due once a month
    expect(await code(read('Gas', today, '12'))).toBe('UTILITY_READING_BELOW');
    expect(await ok(read('Gas', today, '12', { restart: true, note: 'Meter replaced by the gas company' }), 201)).toMatchObject({ restart: true, used: null, from: null });
    expect(await code(read('Generator diesel', today, '40', { restart: true }))).toBe('VALIDATION_FAILED');                 // an amount has nothing to start again
  });

  it('takes diesel and tankers as amounts, each with its own cost when it is typed', async () => {
    for (const back of [40, 30, 20, 10]) await ok(read('Generator diesel', day(-back), '100'), 201);
    expect(await ok(read('Generator diesel', day(-6), '60', { cost: '20000' }), 201)).toMatchObject({ used: 60, days: 4, perDay: 15, usual: 10, over: 50, jump: false, cost: '20000.00' });   // exactly at the limit is not over it
    expect(await ok(read('Generator diesel', day(-6), '60'), 201)).toMatchObject({ used: 60, days: 4, perDay: 30, over: 200, jump: true, cost: '18000.00' });   // the same day again: 120 in four days
    expect(await code(read('Generator diesel', today, '0'))).toBe('VALIDATION_FAILED');
    expect(await ok(read('Water tanker', day(-2), '1'), 201)).toMatchObject({ used: 1, cost: null, jump: false });
    expect(await one('Generator diesel')).toMatchObject({ due: false, late: false, last: { jump: true, over: 200 } }); expect(await list()).toMatchObject({ jumps: 1 });
  });

  it('keeps a meter’s way of reading once it has readings, and takes no reading for one that is no longer used', async () => {
    const body = { name: 'Water tanker', kind: 'WATER', unit: 'tanker', mode: 'AMOUNT' };
    expect(await code(call('PUT', U(`/meters/${meter['Water tanker']}`), GM, { ...body, mode: 'READING' }))).toBe('UTILITY_METER_IN_USE');
    expect(await code(call('PUT', U(`/meters/${meter['Water tanker']}`), GM, { ...body, name: 'Gas' }))).toBe('UTILITY_METER_EXISTS');
    await ok(call('PUT', U(`/meters/${meter['Water tanker']}`), GM, { ...body, name: 'Water tankers', unit: 'tankers', rate: '4500', active: false }));
    expect(await one('Water tankers')).toMatchObject({ unit: 'tankers', rate: '4500.00', active: false, last: { cost: null } });   // the reading keeps the price of the day it was entered: none
    meter['Water tankers'] = meter['Water tanker']!;
    expect(await code(read('Water tankers', today, '1'))).toBe('UTILITY_METER_OFF');
    await ok(call('PUT', U(`/meters/${meter['Water tankers']}`), ACC, { ...body, name: 'Water tankers', unit: 'tankers', rate: '4500', active: true }));
    expect(await ok(read('Water tankers', today, '2'), 201)).toMatchObject({ used: 2, cost: '9000.00' });
    expect(await code(call('PUT', U(`/meters/${meter['Gas']}`), TECH, { name: 'Gas', kind: 'GAS', unit: 'm3', mode: 'READING' }))).toBe('PERMISSION_DENIED');
    expect(await code(call('PUT', U('/meters/00000000-0000-4000-8000-000000000000'), GM, body))).toBe('UTILITY_METER_UNKNOWN');
  });
});

describe('the month’s bill and the report per occupied room', () => {
  // the month before this one, whole: a reading on the last day of the month before it and one on its own last day put all the use inside it
  let M: string; let first: string; let last: string; let len: number; let year: number; const cell = (r: any, name: string, month = M) => r.meters.find((m: any) => m.name === name).months.find((x: any) => x.month === month);
  beforeAll(async () => {
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 2, 1)); M = d.toISOString().slice(0, 7); first = `${M}-01`; year = Number(M.slice(0, 4));
    last = day(-1, `${today.slice(0, 7)}-01`); len = Number(last.slice(8, 10));
    const owner = (await adminDb.selectFrom('staff_user').select('id').where('tenant_id', '=', K.k.T.tenantId).executeTakeFirstOrThrow()).id;
    const runId = (await adminDb.insertInto('night_audit_run').values({ tenant_id: K.k.T.tenantId, property_id: w2.pid, business_date: first, status: 'COMPLETED', started_by: owner } as never).returning('id').executeTakeFirstOrThrow()).id;
    for (let k = -3; k < len; k += 1) await adminDb.insertInto('daily_property_stats').values({ tenant_id: K.k.T.tenantId, property_id: w2.pid, business_date: day(k, first), run_id: runId, currency: 'PKR', rooms_total: 4, rooms_out_of_order: 0,
      rooms_available: 4, rooms_sold: 3, occupancy_bp: 7500, room_revenue_minor: '0', fees_minor: '0', other_revenue_minor: '0', adr_minor: '0', revpar_minor: '0', arrivals: 0, departures: 0, in_house: 0, no_shows: 0, cancellations: 0,
      guest_ledger_minor: '0', advance_deposits_minor: '0', payments: '{}', cashier_variance_minor: '0', details: '{}' } as never).execute();
    await add('Main meter', { kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING', readEvery: 'MONTH', rate: '10' }, w2, GM2);
    await add('Tankers', { kind: 'WATER', unit: 'tanker', mode: 'AMOUNT' }, w2, GM2); await add('Gas', { kind: 'GAS', unit: 'm3', mode: 'READING' }, w2, GM2);
    await ok(read('Main meter', day(-1, first), '20000', {}, GM2, w2), 201); await ok(read('Main meter', last, '23000', {}, GM2, w2), 201);
    await ok(read('Tankers', day(4, first), '2', { cost: '9000' }, GM2, w2), 201);
  });

  it('shows a month’s use and its estimated cost per occupied room, from the nights the audit counted', async () => {
    const r = await ok(call('GET', U(`/report?year=${year}`, w2), GM2)); const nights = 3 * len;
    expect(cell(r, 'Main meter')).toEqual({ month: M, used: 3000, usedPerRoom: Math.round((3000 / nights) * 1000) / 1000, estimated: true, cost: '30000.00', costPerRoom: (Math.round(3_000_000 / nights) / 100).toFixed(2), bill: null });
    expect(cell(r, 'Tankers')).toMatchObject({ used: 2, cost: '9000.00', estimated: true }); expect(cell(r, 'Gas')).toMatchObject({ used: null, cost: null, costPerRoom: null, estimated: false });
    expect(r.months.find((x: any) => x.month === M)).toEqual({ month: M, nights, daysCounted: len, daysInMonth: len, cost: '39000.00', costPerRoom: (Math.round(3_900_000 / nights) / 100).toFixed(2), estimated: true, incomplete: false });
    expect(r.meters.map((m: any) => [m.name, m.used, m.cost])).toEqual([['Main meter', 3000, '30000.00'], ['Gas', 0, null], ['Tankers', 2, '9000.00']]);
    if (year === Number(today.slice(0, 4))) { expect(r.months.at(-1).month).toBe(today.slice(0, 7)); expect(r.total).toMatchObject({ cost: '39000.00' }); }   // a year that is not over stops at this month
    else expect(r.months).toHaveLength(12);
    if (day(-3, first).slice(0, 4) === M.slice(0, 4)) expect(r.total.nights).toBe(nights + 9);        // three nights of the month before are counted, and have no cost
    expect(r.total.costPerRoom).toBe((Math.round(3_900_000 / nights) / 100).toFixed(2));              // so they are left out of the year's cost per occupied room
    expect(await code(call('GET', U('/report?year=1999', w2), GM2))).toBe('VALIDATION_FAILED'); expect(await code(call('GET', U(`/report?year=${year}`, w2), GM))).toBe('PERMISSION_DENIED');   // another branch’s manager
  });

  it('takes the bill as the month’s cost once it is typed in, and the estimate again when it is taken out', async () => {
    const B = (name: string, month: string) => U(`/meters/${meter[name]}/bills/${month}`, w2);
    const acc2 = await staff(w2, 'branch_accountant'); const tech2 = await staff(w2, 'maintenance_technician');
    expect(await code(call('PUT', B('Main meter', M), tech2, { amount: '36000' }))).toBe('PERMISSION_DENIED');
    await ok(call('PUT', B('Main meter', M), acc2, { amount: '36000', units: '3100', ref: 'KE-0042' }));
    let r = await ok(call('GET', U(`/report?year=${year}`, w2), tech2));
    expect(cell(r, 'Main meter')).toMatchObject({ used: 3000, cost: '36000.00', estimated: false, bill: { amount: '36000.00', units: 3100, ref: 'KE-0042' } });     // the bill says 3,100 where the readings say 3,000: both are shown
    expect(r.months.find((x: any) => x.month === M)).toMatchObject({ cost: '45000.00', estimated: true });                                                            // the tankers’ part is still what was typed with each
    await ok(call('PUT', B('Main meter', M), acc2, { amount: '36500.50' })); r = await ok(call('GET', U(`/report?year=${year}`, w2), GM2));
    expect(cell(r, 'Main meter')).toMatchObject({ cost: '36500.50', bill: { amount: '36500.50', units: null, ref: null } });
    const next = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1)).toISOString().slice(0, 7);
    expect(await code(call('PUT', B('Main meter', next), acc2, { amount: '100' }))).toBe('UTILITY_BILL_FUTURE');
    for (const bad of [{ amount: '0' }, { amount: '12.345' }, { amount: '50', units: '-1' }, {}]) expect(await code(call('PUT', B('Main meter', M), acc2, bad))).toBe('VALIDATION_FAILED');
    expect(await code(call('PUT', U(`/meters/${meter['Main meter']}/bills/2026-1`, w2), acc2, { amount: '5' }))).toBe('VALIDATION_FAILED');
    await ok(call('PUT', B('Gas', M), acc2, { amount: '4000' }));                                                                                                     // a bill with no reading behind it still counts as the month’s cost
    r = await ok(call('GET', U(`/report?year=${year}`, w2), GM2)); expect(cell(r, 'Gas')).toMatchObject({ used: null, cost: '4000.00', estimated: false });
    await ok(call('DELETE', B('Main meter', M), acc2)); expect((await call('DELETE', B('Main meter', M), acc2)).statusCode).toBe(404);
    r = await ok(call('GET', U(`/report?year=${year}`, w2), GM2)); expect(cell(r, 'Main meter')).toMatchObject({ cost: '30000.00', estimated: true, bill: null });
    await ok(read('Gas', first, '100', {}, GM2, w2), 201); await ok(read('Gas', day(9, first), '190', {}, GM2, w2), 201); await ok(call('DELETE', B('Gas', M), acc2));
    r = await ok(call('GET', U(`/report?year=${year}`, w2), GM2));
    expect(cell(r, 'Gas')).toMatchObject({ used: 90, cost: null }); expect(r.months.find((x: any) => x.month === M)).toMatchObject({ cost: '39000.00', incomplete: true });   // gas was used and nothing says what it cost
  });
});

describe('utilities in the inbox, on the record, and apart from another business', () => {
  it('tells whoever reads the meters that a reading is late, and whoever keeps them that one jumped', async () => {
    const inbox = async (h: H) => ((await ok(call('GET', u(w, 'inbox'), h))).items as any[]).filter((i) => i.kind.startsWith('UTILITY_')).map((i) => [i.kind, i.level, i.title]).sort((a, b) => a[0].localeCompare(b[0]));
    await add('Kitchen sub-meter', { kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING' }); await ok(read('Kitchen sub-meter', day(-3), '700'), 201);
    const jumped = ['UTILITY_JUMP', 'INFO', expect.stringMatching(new RegExp(`^Generator diesel · \\+200% · ${day(-6)} · `))];
    const late = ['UTILITY_READING_DUE', 'ACTION', expect.stringMatching(/^Kitchen sub-meter · /)];
    expect(await inbox(TECH)).toEqual([late]);                                                         // maintenance reads; the jump goes to whoever keeps the meters and their cost
    expect(await inbox(ACC)).toEqual([jumped]); expect(await inbox(GM)).toEqual([jumped, late]); expect(await inbox(MAID)).toEqual([]);
    await ok(read('Kitchen sub-meter', today, '760'), 201); expect(await inbox(TECH)).toEqual([]);
    await ok(read('Generator diesel', today, '60'), 201); expect(await inbox(GM)).toEqual([]);          // 60 in six days: back to its usual, and the jump is no longer the newest
  });

  it('keeps a reading as it was entered, records who did what, and shows nothing of it to another business', async () => {
    const id = (await adminDb.selectFrom('utility_reading').select('id').where('meter_id', '=', meter['Gas']!).where('voided_at', 'is', null).orderBy('read_on').executeTakeFirstOrThrow()).id;
    await expect(sql`UPDATE utility_reading SET value = 1 WHERE id = ${id}`.execute(adminDb)).rejects.toThrow(/cannot be changed/);
    await expect(sql`DELETE FROM utility_reading WHERE id = ${id}`.execute(adminDb)).rejects.toThrow(/cannot be deleted/);
    await expect(sql`UPDATE utility_reading SET void_reason = 'Other words' WHERE voided_at IS NOT NULL AND tenant_id = ${K.k.T.tenantId}`.execute(adminDb)).rejects.toThrow(/voided meter reading cannot be changed/);
    const n = await sql<{ action: string }>`SELECT action FROM audit_log WHERE tenant_id = ${K.k.T.tenantId} AND action LIKE 'utility.%' GROUP BY action ORDER BY action`.execute(adminDb);
    expect(n.rows.map((r) => r.action)).toEqual(['utility.bill', 'utility.bill.clear', 'utility.meter', 'utility.reading', 'utility.reading.void']);
    const X = await provision(K.k.app, 'util-other'); const other = as(X.tenantId, X.ownerUserId, { mfa: true }); const theirs = `/v1/properties/${X.propertyIds[0]}/utilities`;
    expect([403, 404]).toContain((await call('GET', U(), other)).statusCode);
    expect(await ok(call('GET', theirs, other))).toMatchObject({ meters: [] });
    expect(await code(call('POST', `${theirs}/meters/${meter['Main meter']}/readings`, other, { on: today, value: '1' }))).toBe('UTILITY_METER_UNKNOWN');
    expect((await ok(call('POST', `${theirs}/meters`, other, { name: 'Main meter', kind: 'ELECTRICITY', unit: 'kWh', mode: 'READING' }), 201)).id).toBeTruthy();   // the same name in another business is its own
  });
});
