import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
// the books take today as up to 14 hours ahead of UTC (Pakistan's evening); the day after that is in the future, whenever this runs
const pastToday = () => new Date(testClock.now() + 14 * 3600_000 + 86_400_000).toISOString().slice(0, 10);

// the hotels' business date in the tests is 20 October 2026
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string; let OM: Record<string, string>; let ACC: Record<string, string>; const emp: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/payroll/${url}`, headers, payload: body as object | undefined });
const raw = (method: 'GET' | 'POST', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@adv.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const hire = async (name: string, branchId: string, salary: string, joinedOn = '2026-01-01') => { emp[name] = (await ok(call('POST', 'employees', ACC, { fullName: name, jobTitle: 'Cleaner', branchId, joinedOn, payMethod: 'CASH', salary }), 201)).id; };
const run = (id: string) => ok(call('GET', `runs/${id}`, ACC)); const line = (d: any, name: string) => d.lines.find((l: any) => l.name === name);
const zero = { unpaidDays: 0, overtime: '0', bonus: '0', salesBonus: '0', advance: '0', tax: '0' };
const change = async (id: string, name: string, v: object) => call('PUT', `runs/${id}/lines/${line(await run(id), name).id}`, ACC, { ...zero, ...v });
const prepare = async (b: object) => (await ok(call('POST', 'runs', ACC, b), 201)).id as string;
const approve = async (id: string) => { await ok(call('POST', `runs/${id}/submit`, ACC)); return ok(call('POST', `runs/${id}/decide`, OM, { approve: true })); };
const owes = async (name: string) => ((await ok(call('GET', 'advances', ACC))).items as any[]).find((x) => x.name === name);
const give = (name: string, amount: string, over: object = {}) => call('POST', 'advances', ACC, { employeeId: emp[name], amount, date: '2026-10-05', from: { book: 'CASH' }, ...over });
const books = async () => Object.fromEntries((await sql<{ k: string; n: string }>`SELECT a.code || ':' || CASE WHEN e.property_id = ${A}::uuid THEN 'A' WHEN e.property_id = ${B}::uuid THEN 'B' ELSE '-' END AS k, (sum(e.debit_minor - e.credit_minor) / 100)::text AS n
  FROM gl_entry e JOIN gl_account a ON a.tenant_id = e.tenant_id AND a.id = e.account_id WHERE e.tenant_id = ${T.tenantId} GROUP BY 1 HAVING sum(e.debit_minor - e.credit_minor) <> 0 ORDER BY 1`.execute(adminDb)).rows.map((r) => [r.k, Number(r.n)]));

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'payadv'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string]; ACC = await user('acc', 'accountant');
  await ok(raw('POST', 'finance/accounts/starter', OM)); await ok(raw('POST', 'finance/pms/enable', OM, { from: '2026-08-01' }));
  await hire('Ali', A, '30000'); await hire('Bilal', A, '45500'); await hire('Chand', B, '60000', '2026-09-10');
});
afterAll(async () => { await app.close(); });

describe('payroll: advances', () => {
  let first = '';
  it('is owed, not a cost: it goes through the branch’s Cash Book without a name, once per entry', async () => {
    const r = await ok(give('Ali', '10000', { monthly: '4000', note: 'Wedding' }), 201); first = r.id; expect(r).toMatchObject({ number: 'ADV-0001', entry: 'CB-0001' });
    expect(await owes('Ali')).toMatchObject({ given: '10000.00', back: '0.00', owed: '10000.00', monthly: '4000.00' }); expect(await books()).toEqual({ '1320:A': 10000, '1010:A': -10000 });
    const cash = JSON.stringify(await ok(raw('GET', `books/cash?branchId=${A}&from=2026-10-01&to=2026-10-31`, ACC))); expect(cash).toContain('ADV-0001'); expect(cash).not.toMatch(/Ali|Wedding/);
    const e = await adminDb.selectFrom('payroll_advance').select('book_entry_id').where('id', '=', first).executeTakeFirstOrThrow(); await code(raw('POST', `books/entries/${e.book_entry_id}/void`, ACC, { reason: 'Mistake' }), 409, 'PAYROLL_PAYMENT');
    for (const bad of [{ amount: '0' }, { amount: '-5' }, { date: '2026-02-30' }]) expect((await give('Ali', '1', bad)).statusCode, JSON.stringify(bad)).toBe(400);
    await code(give('Ali', '1', { date: pastToday() }), 400, 'DATE_IN_FUTURE');
    // owed since before the register: no money moves
    expect((await ok(call('POST', 'advances', ACC, { employeeId: emp.Chand, amount: '2000', date: '2026-09-15' }), 201)).entry).toBeNull(); expect(await books()).toEqual({ '1320:A': 10000, '1010:A': -10000 });
  });

  let sep = '';
  it('is taken off each month’s pay by itself, never more than is owed, and a typed amount wins', async () => {
    sep = await prepare({ month: '2026-09' }); let d = await run(sep); expect(line(d, 'Ali')).toMatchObject({ advance: '4000.00', net: '26000.00', owes: '10000.00' }); expect(line(d, 'Chand')).toMatchObject({ advance: '0.00', owes: '2000.00' });
    expect(await owes('Ali')).toMatchObject({ owed: '10000.00', planned: '4000.00' });
    // the plan changes while the run is being prepared: it asks to be updated, and updating follows the plan
    await ok(call('PUT', `advances/${emp.Ali}/plan`, ACC, { monthly: '5000' })); expect((await run(sep)).outOfDate).toBe(1); await code(call('POST', `runs/${sep}/submit`, ACC), 409, 'PAYROLL_CHANGED');
    await ok(call('POST', `runs/${sep}/refresh`, ACC)); d = await run(sep); expect(d.outOfDate).toBe(0); expect(line(d, 'Ali').advance).toBe('5000.00');
    await code(change(sep, 'Ali', { advance: '10001' }), 400, 'ADVANCE_TOO_MUCH'); await code(change(sep, 'Bilal', { advance: '1' }), 400, 'ADVANCE_TOO_MUCH'); await ok(change(sep, 'Ali', { advance: '7000' }));
    await ok(call('PUT', `advances/${emp.Ali}/plan`, ACC, { monthly: '6000' })); expect((await run(sep)).outOfDate).toBe(0); await ok(call('POST', `runs/${sep}/refresh`, ACC)); expect(line(await run(sep), 'Ali').advance).toBe('7000.00');
    // the next month sees only what is left, also before this one is approved
    const oct = await prepare({ month: '2026-10' }); expect(line(await run(oct), 'Ali').advance).toBe('3000.00'); await ok(call('POST', `runs/${oct}/cancel`, ACC));
    await ok(call('POST', `runs/${sep}/submit`, ACC)); await ok(give('Bilal', '500'), 201); await ok(call('POST', `runs/${sep}/decide`, OM, { approve: true }));     // an advance given meanwhile does not hold up the approval
    expect(await owes('Ali')).toMatchObject({ owed: '3000.00', back: '7000.00', planned: '0.00' }); expect((await books())['1320:A']).toBe(3500);
  });

  it('can be paid back in cash, and a mistake is undone only while the money is still owed', async () => {
    const back = (amount: string) => call('POST', 'advances/repayments', ACC, { employeeId: emp.Ali, amount, date: '2026-10-15', into: { book: 'CASH' } });
    await code(back('3001'), 409, 'ADVANCE_TOO_MUCH'); const two = await Promise.all([back('2000'), back('2000')]); expect(two.map((x) => x.statusCode).sort()).toEqual([201, 409]);
    expect((await owes('Ali')).owed).toBe('1000.00'); expect((await books())['1320:A']).toBe(1500); await code(call('POST', `advances/${first}/undo`, ACC, { reason: 'Mistake' }), 409, 'ADVANCE_ALREADY_TAKEN');
    const r = two.find((x) => x.statusCode === 201)!.json(); await ok(call('POST', `advances/${r.id}/undo`, ACC, { reason: 'Typed twice' })); expect((await owes('Ali')).owed).toBe('3000.00'); expect((await books())['1320:A']).toBe(3500); await code(call('POST', `advances/${r.id}/undo`, ACC, { reason: 'Again' }), 409, 'ALREADY_VOIDED');
    const h = (await ok(call('GET', `advances/${emp.Ali}`, ACC))).items as any[]; expect(h.map((x) => [x.kind, x.amount, x.undone])).toEqual([['REPAID', '2000.00', true], ['GIVEN', '10000.00', false], ['TAKEN', '7000.00', false]]);
    // reversing the pay run gives the debt back
    await ok(call('POST', `runs/${sep}/reverse`, OM, { reason: 'Wrong month' })); expect((await owes('Ali')).owed).toBe('10000.00'); await ok(call('POST', `advances/${first}/undo`, ACC, { reason: 'Never given' })); expect((await owes('Ali')).owed).toBe('0.00'); expect(await books()).toEqual({ '1320:A': 500, '1010:A': -500 });
  });
});

describe('payroll: bonus runs', () => {
  const eid = { kind: 'EID', title: 'Eid bonus', date: '2026-10-25' };
  it('gives a share of the salary to those working on the day, in its own account, beside the monthly run', async () => {
    await hire('Gone', A, '20000'); await ok(call('PUT', `employees/${emp.Gone}`, ACC, { fullName: 'Gone', jobTitle: 'Cleaner', branchId: A, joinedOn: '2026-01-01', leftOn: '2026-10-24', payMethod: 'CASH' }));
    const before = await books(); const id = await prepare({ ...eid, percent: 50, joinedBy: '2026-06-30' }); let d = await run(id); expect(d).toMatchObject({ kind: 'EID', title: 'Eid bonus', month: '2026-10', bonusDate: '2026-10-25', outOfDate: 0, notIncluded: 0 });
    expect(d.lines.map((l: any) => [l.name, l.net])).toEqual([['Ali', '15000.00'], ['Bilal', '22750.00']]);
    await code(change(id, 'Ali', { bonus: '1', overtime: '5' }), 400, 'BONUS_RUN_ONLY'); await ok(change(id, 'Ali', { bonus: '20000', tax: '500' })); await ok(call('POST', `runs/${id}/refresh`, ACC)); expect(line(await run(id), 'Ali').net).toBe('19500.00');
    await approve(id); d = await run(id); expect(d.costDate).toBe('2026-10-20');            // approved before Eid: it counts from today, so it can be paid before Eid
    const after = await books(); expect([after['5013:A'], after['2030:A'], after['2140:A'], after['5010:A']]).toEqual([42750, -42250, -500, before['5010:A']]);
    await ok(call('POST', `runs/${id}/pay`, ACC, { lineIds: d.lines.map((l: any) => l.id), date: '2026-10-20', from: { book: 'CASH' } })); expect((await books())['2030:A']).toBeUndefined();
    const m = await prepare({ month: '2026-10' }); expect((await run(m)).lines.map((l: any) => l.name)).toEqual(['Ali', 'Bilal', 'Gone', 'Chand']);
    // a raise for October is still possible: only a month's salary run closes it
    await ok(call('POST', `employees/${emp.Bilal}/salaries`, ACC, { fromMonth: '2026-10', amount: '47000', reason: 'Raise' }), 201); await ok(call('POST', `runs/${m}/cancel`, ACC));
  });

  it('gives nobody the same Eid bonus twice, but other bonuses may repeat', async () => {
    const rest = await prepare({ ...eid, amount: '3000' }); expect((await run(rest)).lines.map((l: any) => l.name)).toEqual(['Chand']); await code(call('POST', 'runs', ACC, { ...eid, percent: 100 }), 409, 'NOBODY_TO_PAY'); await ok(call('POST', `runs/${rest}/cancel`, ACC));
    const b = { kind: 'BONUS', title: 'Best month', date: '2026-10-20', amount: '1000', branchId: A }; const one = await prepare(b), two = await prepare(b); expect([(await run(one)).lines.length, (await run(two)).lines.length]).toEqual([3, 3]);
    await approve(one); expect((await books())['5011:A']).toBe(3000);
  });

  it('refuses what does not make sense', async () => {
    for (const bad of [{ ...eid }, { ...eid, percent: 50, amount: '5' }, { ...eid, percent: 0 }, { ...eid, percent: 1.5 }, { ...eid, amount: '0' }, { ...eid, title: ' ', percent: 5 }, { month: '2026-10', percent: 5 }]) expect((await call('POST', 'runs', ACC, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    await code(call('POST', 'runs', ACC, { ...eid, date: '2027-03-10', percent: 100 }), 409, 'BONUS_TOO_EARLY');
  });
});

it('payroll advances and bonuses stay with the payroll right, one’s own branches and one’s own business, and the audit trail has no amounts', async () => {
  const one = await user('one', 'accountant', A), gm = await user('gm', 'general_manager'); await code(call('GET', 'advances', gm), 403, 'PERMISSION_DENIED'); await code(call('POST', 'advances', gm, { employeeId: emp.Ali, amount: '1', date: '2026-10-01' }), 403, 'PERMISSION_DENIED');
  expect(((await ok(call('GET', 'advances', one))).items as any[]).map((x) => x.name).sort()).toEqual(['Ali', 'Bilal']); const c = { employeeId: emp.Chand, amount: '1', date: '2026-10-01' };
  await code(call('GET', `advances/${emp.Chand}`, one), 404, 'NOT_FOUND'); await code(call('POST', 'advances', one, c), 404, 'NOT_FOUND'); await code(call('PUT', `advances/${emp.Chand}/plan`, one, { monthly: '1' }), 404, 'NOT_FOUND');
  const T2 = await provision(app, 'payadv2'); const O2 = as(T2.tenantId, T2.ownerUserId, { mfa: true }); expect((await ok(call('GET', 'advances', O2))).items).toEqual([]); await code(call('POST', 'advances', O2, c), 404, 'NOT_FOUND'); await code(call('POST', `advances/${(await adminDb.selectFrom('payroll_advance').select('id').where('tenant_id', '=', T.tenantId).limit(1).executeTakeFirstOrThrow()).id}/undo`, O2, { reason: 'Mine now' }), 404, 'NOT_FOUND');
  const t = (await sql<{ t: string }>`SELECT string_agg(coalesce(before::text, '') || coalesce(after::text, ''), ' ') AS t FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'payroll.%'`.execute(adminDb)).rows[0]!.t; expect(t).toContain('ADV-0001'); expect(t).not.toMatch(/10000|4000|22750|7000/);
});
