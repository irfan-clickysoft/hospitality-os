import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
// the books take today as up to 14 hours ahead of UTC (Pakistan's evening); the day after that is in the future, whenever this runs
const pastToday = () => new Date(testClock.now() + 14 * 3600_000 + 86_400_000).toISOString().slice(0, 10);
import { earned, outsideDays } from '../src/payroll/runs.js';

// the hotels' business date in the tests is 20 October 2026
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string; let bank: string;
let OM: Record<string, string>; let O: Record<string, string>; let ACC: Record<string, string>; let OTHER: Record<string, string>; let ACCM: Record<string, string>; const emp: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const R = 'payroll/runs';
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@runs.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const hire = async (name: string, branchId: string, salary: string, over: object = {}) => { emp[name] = (await ok(call('POST', 'payroll/employees', ACC, { fullName: name, jobTitle: 'Cleaner', branchId, joinedOn: '2026-01-01', payMethod: 'CASH', salary, ...over }), 201)).id; };
const run = (id: string, h = ACC) => ok(call('GET', `${R}/${id}`, h));
const line = (d: any, name: string) => d.lines.find((l: any) => l.name === name);
const zero = { unpaidDays: 0, overtime: '0', bonus: '0', salesBonus: '0', advance: '0', tax: '0' };
const change = async (id: string, name: string, v: object, h = ACC) => call('PUT', `${R}/${id}/lines/${line(await run(id), name).id}`, h, { ...zero, ...v });
const approved = async (month: string, branchId?: string) => { const { id } = await ok(call('POST', R, ACC, { month, branchId }), 201); await ok(call('POST', `${R}/${id}/submit`, ACC)); await ok(call('POST', `${R}/${id}/decide`, OM, { approve: true })); return id as string; };
/** What every account holds, by code and branch, in rupees. */
const books = async () => Object.fromEntries((await sql<{ k: string; n: string }>`SELECT a.code || ':' || CASE WHEN e.property_id = ${A}::uuid THEN 'A' WHEN e.property_id = ${B}::uuid THEN 'B' ELSE '-' END AS k, (sum(e.debit_minor - e.credit_minor) / 100)::text AS n
  FROM gl_entry e JOIN gl_account a ON a.tenant_id = e.tenant_id AND a.id = e.account_id WHERE e.tenant_id = ${T.tenantId} GROUP BY 1 HAVING sum(e.debit_minor - e.credit_minor) <> 0 ORDER BY 1`.execute(adminDb)).rows.map((r) => [r.k, Number(r.n)]));

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'payruns'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string];
  const acc = await addUser(T.tenantId, 'acc@runs.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); ACC = as(T.tenantId, acc); ACCM = as(T.tenantId, acc, { mfa: true }); OTHER = await user('acc2', 'accountant');
  bank = (await ok(call('POST', 'payment-accounts', OM, { kind: 'BANK', name: 'Meezan', bankName: 'Meezan Bank', accountTitle: 'Hotel', accountNumber: '0101-0102345678', ownerType: 'COMPANY' }), 201)).id;
  await hire('Ali', A, '30000'); await hire('Bilal', A, '45000'); await hire('Chand', B, '60000');
  await ok(call('POST', 'payroll/advances', ACC, { employeeId: emp.Ali, amount: '3000', date: '2026-07-01' }), 201);      // owed from before: a pay run can only take back what is owed
});
afterAll(async () => { await app.close(); });

describe('payroll: the days that count', () => {
  it('counts every month as 30 days, for people who join or leave during it', () => {
    expect([outsideDays('2026-09', '2026-01-01', null), outsideDays('2026-09', '2026-09-01', '2026-09-30'), outsideDays('2027-02', '2026-01-01', '2027-02-28'), outsideDays('2026-10', '2026-01-01', '2026-10-31')]).toEqual([0, 0, 0, 0]);
    expect(outsideDays('2026-09', '2026-09-16', null)).toBe(15); expect(outsideDays('2026-09', '2026-01-01', '2026-09-10')).toBe(20); expect(outsideDays('2026-09', '2026-09-11', '2026-09-20')).toBe(20);
    expect([outsideDays('2026-10', '2026-10-31', null), outsideDays('2026-10', '2026-10-31', '2026-10-31')]).toEqual([29, 29]);          // the 31st is still a day's pay
  });
  it('pays the salary for those days, to the nearest rupee', () => {
    expect([earned(3_000_000n, 0, 100n), earned(3_000_000n, 1, 100n), earned(3_000_000n, 0.5, 100n), earned(3_000_000n, 30, 100n)]).toEqual([3_000_000n, 2_900_000n, 2_950_000n, 0n]);
    expect(earned(3_500_000n, 1, 100n)).toBe(3_383_300n); expect(earned(3_500_050n, 0, 100n)).toBe(3_500_050n);
  });
});

describe('payroll: the monthly pay run', () => {
  it('before ledger posting is on: approved and paid without touching the ledger, and the payment is still in the Cash Book', async () => {
    const id = await approved('2026-08', B); let d = await run(id); expect(d).toMatchObject({ status: 'APPROVED', voucher: null, costDate: '2026-08-31' });
    expect((await ok(call('POST', `${R}/${id}/pay`, ACC, { lineIds: d.lines.map((l: any) => l.id), date: '2026-09-02', from: { book: 'CASH' } }))).entries).toEqual(['CB-0001']);
    d = await run(id); expect(d.totals.due).toBe('0.00'); expect(await books()).toEqual({});
    const cash = await ok(call('GET', `books/cash?branchId=${B}&from=2026-09-01&to=2026-09-30`, ACC)); expect(JSON.stringify(cash)).toContain('Salaries for 2026-08'); expect(JSON.stringify(cash)).not.toContain('Chand');
    await ok(call('POST', 'finance/accounts/starter', OM)); await ok(call('POST', 'finance/pms/enable', OM, { from: '2026-09-01' }));
  });

  let id = '';
  it('takes everyone who worked in the month, once, and adds up the changes', async () => {
    await hire('Dawood', A, '30000', { joinedOn: '2026-09-16' }); await hire('Later', A, '30000', { joinedOn: '2026-10-01' });
    const r = await ok(call('POST', R, ACC, { month: '2026-09' }), 201); id = r.id; expect(r.people).toBe(4);
    await code(call('POST', R, ACC, { month: '2026-09' }), 409, 'NOBODY_TO_PAY'); await code(call('POST', R, ACC, { month: '2026-11' }), 409, 'FUTURE_MONTH');
    let d = await run(id); expect(line(d, 'Dawood')).toMatchObject({ outsideDays: 15, earned: '15000.00', net: '15000.00' });
    await ok(change(id, 'Ali', { unpaidDays: 2, overtime: '1500', bonus: '1000', salesBonus: '500', advance: '3000', tax: '200', note: 'Two days off' }));
    d = await run(id); expect(line(d, 'Ali')).toMatchObject({ earned: '28000.00', net: '27800.00', unpaidDays: 2 });
    expect(d.totals).toEqual({ salaries: '149500.00', bonus: '1500.00', deductions: '3200.00', net: '147800.00', due: '147800.00' });
    await code(change(id, 'Bilal', { tax: '45001' }), 400, 'NET_BELOW_ZERO'); await code(change(id, 'Dawood', { unpaidDays: 16 }), 400, 'TOO_MANY_DAYS');
    for (const bad of [{ unpaidDays: 0.3 }, { unpaidDays: -1 }, { bonus: '-5' }, { bonus: 'x' }]) expect((await change(id, 'Bilal', bad)).statusCode, JSON.stringify(bad)).toBe(400);
  });

  it('notices a salary or an employee changed after it was prepared, and keeps what was typed when it is updated', async () => {
    await ok(call('POST', `payroll/employees/${emp.Bilal}/salaries`, ACC, { fromMonth: '2026-09', amount: '48000', reason: 'Raise' }), 201); await hire('Forgotten', B, '20000');
    expect(await run(id)).toMatchObject({ outOfDate: 1, notIncluded: 1 }); await code(call('POST', `${R}/${id}/submit`, ACC), 409, 'PAYROLL_CHANGED');
    await ok(call('POST', `${R}/${id}/refresh`, ACC)); const d = await run(id); expect([d.outOfDate, d.notIncluded, d.lines.length]).toEqual([0, 0, 5]); expect([line(d, 'Bilal').net, line(d, 'Ali').net]).toEqual(['48000.00', '27800.00']);
  });

  it('is decided by someone who had no hand in it, with a fresh second factor, and can be sent back', async () => {
    await code(call('POST', `${R}/${id}/decide`, OM, { approve: true }), 409, 'PAYROLL_STATE'); await ok(call('POST', `${R}/${id}/submit`, ACC));
    await code(change(id, 'Ali', {}), 409, 'PAYROLL_STATE'); await code(call('POST', `${R}/${id}/decide`, O, { approve: true }), 403, 'MFA_REQUIRED'); await code(call('POST', `${R}/${id}/decide`, ACCM, { approve: true }), 403, 'PERMISSION_DENIED');
    const waits = async (h: Record<string, string>, kind: string) => ((await ok(call('GET', `properties/${A}/inbox`, h))).items as any[]).filter((i) => i.kind === kind).length;
    expect([await waits(O, 'PAYROLL_TO_APPROVE'), await waits(ACC, 'PAYROLL_TO_APPROVE')]).toEqual([1, 0]);
    await code(call('POST', `${R}/${id}/decide`, OM, { approve: false }), 400, 'NOTE_REQUIRED'); await ok(call('POST', `${R}/${id}/decide`, OM, { approve: false, note: 'Check Ali' }));
    expect(await run(id)).toMatchObject({ status: 'DRAFT', note: 'Check Ali' }); expect([await waits(O, 'PAYROLL_TO_APPROVE'), await waits(ACC, 'PAYROLL_RETURNED')]).toEqual([0, 1]);
    // the owner changes one line, so the owner can no longer approve it
    await ok(change(id, 'Chand', { bonus: '100' }, O)); await ok(call('POST', `${R}/${id}/submit`, ACC)); await code(call('POST', `${R}/${id}/decide`, OM, { approve: true }), 403, 'PAYROLL_SELF_APPROVAL'); expect(await waits(O, 'PAYROLL_TO_APPROVE')).toBe(0);
    // as if the preparer had typed those lines, so the owner can approve (a line with typed figures always says who typed them)
    await adminDb.updateTable('payroll_line').set((eb) => ({ updated_by: eb.selectFrom('payroll_run').select('created_by').where('id', '=', id) })).where('run_id', '=', id).where('updated_by', 'is not', null).execute();
  });

  it('puts each branch’s cost and what is owed in the ledger once, and nothing is changed afterwards', async () => {
    const before = await books(); expect(before).toEqual({});
    const both = await Promise.all([1, 2].map(() => call('POST', `${R}/${id}/decide`, OM, { approve: true }))); expect(both.map((x) => x.statusCode).sort()).toEqual([200, 409]);
    const d = await run(id); expect(d).toMatchObject({ status: 'APPROVED', costDate: '2026-09-30' }); expect(d.voucher).toMatch(/JV/);
    expect(await books()).toEqual({ '5010:A': 92500, '5011:A': 1000, '5012:A': 500, '1320:A': -3000, '2140:A': -200, '2030:A': -90800, '5010:B': 80000, '5011:B': 100, '2030:B': -80100 });
    await code(call('POST', `${R}/${id}/refresh`, ACC), 409, 'PAYROLL_STATE'); await code(call('POST', `${R}/${id}/cancel`, ACC), 409, 'PAYROLL_STATE');
    // the month was paid at the old salary: a new one belongs to a later month
    await code(call('POST', `payroll/employees/${emp.Ali}/salaries`, ACC, { fromMonth: '2026-09', amount: '31000', reason: 'Late raise' }), 409, 'SALARY_MONTH_APPROVED'); await ok(call('POST', `payroll/employees/${emp.Ali}/salaries`, ACC, { fromMonth: '2026-10', amount: '31000', reason: 'Raise' }), 201);
    const v = await adminDb.selectFrom('voucher').select('id').where('tenant_id', '=', T.tenantId).where('source_module', '=', 'PAYROLL').executeTakeFirstOrThrow();
    await code(call('POST', `finance/vouchers/${v.id}/reverse`, OM, { date: '2026-10-01', reason: 'Wrong' }), 409, 'FROM_PAYROLL');
    const lines = await adminDb.selectFrom('voucher_line').select('description').where('voucher_id', '=', v.id).execute(); expect(JSON.stringify(lines)).not.toMatch(/Ali|Bilal|Chand/);
  });

  it('pays some by bank and some in cash: one entry per branch, the debt goes down, and nobody is paid twice', async () => {
    let d = await run(id); const of = (...n: string[]) => n.map((x) => line(d, x).id); const pay = (lineIds: string[], from: object, date = '2026-10-02', h = ACC) => call('POST', `${R}/${id}/pay`, h, { lineIds, date, from, reference: 'TRX-1' });
    await code(pay(of('Ali'), { book: 'CASH' }, '2026-09-29'), 400, 'PAID_BEFORE_COST'); await code(pay(of('Ali'), { book: 'CASH' }, pastToday()), 400, 'DATE_IN_FUTURE');
    const two = await Promise.all([1, 2].map(() => pay(of('Bilal', 'Dawood', 'Chand'), { book: 'BANK', accountId: bank }))); expect(two.map((x) => x.statusCode).sort()).toEqual([200, 409]);
    expect(two.find((x) => x.statusCode === 200)!.json()).toMatchObject({ people: 3, entries: ['BB-0001', 'BB-0002'] }); await code(pay(of('Bilal'), { book: 'CASH' }), 409, 'ALREADY_PAID');
    await ok(pay(of('Ali'), { book: 'CASH' })); d = await run(id); expect(d.totals.due).toBe('20000.00'); expect(d.payments.map((p: any) => p.amount).sort()).toEqual(['27800.00', '60100.00', '63000.00']);
    // a bank account with no ledger account yet: the payment stands, says it waits, and catches up
    expect(d.payments.filter((p: any) => p.waiting).length).toBe(2); await ok(call('POST', `finance/banks/${bank}/ledger-account`, OM)); await ok(call('POST', 'finance/pms/retry', OM)); expect((await run(id)).payments.some((p: any) => p.waiting)).toBe(false);
    expect(await books()).toMatchObject({ '2030:B': -20000, '1010:A': -27800 }); expect((await books())['2030:A']).toBeUndefined();
    const b = await ok(call('GET', `books/bank?accountId=${bank}&from=2026-10-01&to=2026-10-31`, ACC)); expect(JSON.stringify(b)).toContain('63000.00'); expect(JSON.stringify(b)).not.toMatch(/Bilal|Dawood/);
  });

  it('undoes a payment only from payroll, then reverses the whole run and lets the month be prepared again', async () => {
    let d = await run(id); const entry = await adminDb.selectFrom('payroll_payment').select('book_entry_id').where('run_id', '=', id).executeTakeFirstOrThrow();
    await code(call('POST', `books/entries/${entry.book_entry_id}/void`, ACC, { reason: 'Mistake' }), 409, 'PAYROLL_PAYMENT'); await code(call('POST', `${R}/${id}/reverse`, OM, { reason: 'Wrong month' }), 409, 'PAYROLL_HAS_PAYMENTS');
    for (const p of d.payments) await ok(call('POST', `${R}/${id}/payments/${p.id}/undo`, ACC, { reason: 'Bank returned it' })); await code(call('POST', `${R}/${id}/payments/${d.payments[0].id}/undo`, ACC, { reason: 'Again' }), 409, 'ALREADY_VOIDED');
    d = await run(id); expect([d.totals.due, d.payments.every((p: any) => p.undone)]).toEqual([d.totals.net, true]); expect(await books()).toMatchObject({ '2030:A': -90800, '2030:B': -80100 });
    await code(call('POST', `${R}/${id}/reverse`, O, { reason: 'Wrong' }), 403, 'MFA_REQUIRED'); await ok(call('POST', `${R}/${id}/reverse`, OM, { reason: 'Wrong month' }));
    // all that is left is August's payment, made before the ledger was on: it was caught up as salaries, as nothing was owed for it
    expect(await books()).toEqual({ '1010:B': -60000, '5010:B': 60000 });
    expect(await run(id)).toMatchObject({ status: 'REVERSED', closeReason: 'Wrong month' });
    const again = await ok(call('POST', R, ACC, { month: '2026-09' }), 201); expect(again.people).toBe(5); await ok(call('POST', `${R}/${again.id}/cancel`, ACC)); expect((await ok(call('POST', R, ACC, { month: '2026-09' }), 201)).people).toBe(5);
  });

  it('approves nothing when an account is missing, and puts a closed month’s cost in the next open one', async () => {
    const id = (await ok(call('GET', R, ACC))).items.find((x: any) => x.month === '2026-09' && x.status === 'DRAFT').id; await ok(call('POST', `${R}/${id}/submit`, ACC));
    await adminDb.updateTable('gl_account').set({ active: false }).where('tenant_id', '=', T.tenantId).where('code', '=', '2030').execute(); await code(call('POST', `${R}/${id}/decide`, OM, { approve: true }), 409, 'PAYROLL_ACCOUNTS_NOT_READY'); expect((await run(id)).status).toBe('SUBMITTED');
    await adminDb.updateTable('gl_account').set({ active: true }).where('tenant_id', '=', T.tenantId).where('code', '=', '2030').execute();
    await sql`INSERT INTO gl_period (tenant_id, month, status) VALUES (${T.tenantId}, '2026-09-01', 'CLOSED') ON CONFLICT DO NOTHING`.execute(adminDb); await ok(call('POST', `${R}/${id}/decide`, OM, { approve: true }));
    const v = await sql<{ d: string }>`SELECT v.posting_date::text AS d FROM voucher v JOIN payroll_run r ON r.voucher_id = v.id WHERE r.id = ${id}`.execute(adminDb); expect(v.rows[0]!.d).toBe('2026-10-01');
  });

  it('is only for the payroll right at one’s own branches, never another business, and leaves no amounts in the audit trail', async () => {
    const one = await user('one', 'accountant', A), gm = await user('gm', 'general_manager'); const all = (await ok(call('GET', R, ACC))).items as any[];
    await code(call('GET', R, gm), 403, 'PERMISSION_DENIED'); expect((await ok(call('GET', R, one))).items).toEqual([]); await code(call('GET', `${R}/${all[0].id}`, one), 404, 'NOT_FOUND');
    await code(call('POST', R, one, { month: '2026-10' }), 403, 'COMPANY_WIDE_ONLY'); await code(call('POST', R, one, { month: '2026-10', branchId: B }), 403, 'BRANCH_NOT_ALLOWED');
    const r = await ok(call('POST', R, one, { month: '2026-10', branchId: A }), 201); expect(new Set((await run(r.id, one)).lines.map((l: any) => l.branchId))).toEqual(new Set([A]));
    expect((await ok(call('POST', R, OTHER, { month: '2026-10' }), 201)).people).toBe(2);                                     // everyone else, and nobody twice
    const T2 = await provision(app, 'payruns2'); const O2 = as(T2.tenantId, T2.ownerUserId, { mfa: true }); expect((await ok(call('GET', R, O2))).items).toEqual([]); await code(call('GET', `${R}/${r.id}`, O2), 404, 'NOT_FOUND'); await code(call('POST', `${R}/${r.id}/reverse`, O2, { reason: 'Mine now' }), 404, 'NOT_FOUND');
    const t = (await sql<{ t: string }>`SELECT string_agg(coalesce(before::text, '') || coalesce(after::text, ''), ' ') AS t FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'payroll.run.%'`.execute(adminDb)).rows[0]!.t; expect(t).toContain('PR-0002'); expect(t).not.toMatch(/27800|63000|147800|48000/);
  });
});
