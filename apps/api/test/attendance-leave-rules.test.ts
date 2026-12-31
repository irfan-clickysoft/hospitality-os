import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

// How attendance and leave come to pay: days given back to a balance, hand marks that leave covers, the machine's punches, the 30-day month, and who
// may change what. Leave and attendance are on days of 2026 that are past whenever this runs; the hotels' business date is 20 October 2026, so pay
// runs go up to October.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string;
type H = Record<string, string>;
let OM: H; let ACC: H; let GM: H; let ADM: H; let GMB: H;
const emp: Record<string, string> = {}; const kind: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: H, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@att-rules.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u, { mfa: true }); };
const hire = async (name: string, branchId = A, joinedOn = '2025-01-01') => { emp[name] = (await ok(call('POST', 'payroll/employees', ACC, { fullName: name, jobTitle: 'Room attendant', branchId, joinedOn, payMethod: 'CASH', salary: '30000' }), 201)).id; };
const ask = (name: string, k: string, from: string, to: string, h = GM, branch = A) => call('POST', `properties/${branch}/leave/requests`, h, { employeeId: emp[name], typeId: kind[k], from, to });
const decide = (id: string, h = ADM) => call('POST', `properties/${A}/leave/requests/${id}/decide`, h, { approve: true });
const cancel = (id: string, from?: string) => call('POST', `properties/${A}/leave/requests/${id}/cancel`, ADM, from ? { from } : {});
const day = (name: string, date: string, body: object, h = GM) => call('PUT', `properties/${A}/attendance/days/${emp[name]}/${date}`, h, body);
const sheet = async (month: string, name: string) => (await ok(call('GET', `properties/${A}/attendance?month=${month}`, GM))).people.find((p: any) => p.name === name);
const row = async (name: string, date: string) => (await sql<{ status: string; source: string; note: string | null; replaced: unknown }>`SELECT status, source, note, to_jsonb(a) -> 'replaced' AS replaced
  FROM attendance_day a WHERE tenant_id = ${T.tenantId} AND employee_id = ${emp[name]} AND work_date = ${date}::date`.execute(adminDb)).rows[0];
/** A monthly pay run for branch A, and the line of each person named; the run is deleted again so the month stays open for the next test. */
const runLines = async (month: string, ...names: string[]) => {
  const id = (await ok(call('POST', 'payroll/runs', ACC, { month, branchId: A }), 201)).id; const d = await ok(call('GET', `payroll/runs/${id}`, ACC));
  await sql`DELETE FROM payroll_line WHERE run_id = ${id}`.execute(adminDb); await sql`DELETE FROM payroll_run WHERE id = ${id}`.execute(adminDb);
  return names.map((n) => d.lines.find((l: any) => l.name === n));
};

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'att-rules'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string];
  ACC = await user('acc', 'accountant'); GM = await user('gm', 'general_manager', A); ADM = await user('adm', 'property_admin', A); GMB = await user('gmb', 'general_manager', B);
  for (const [name, paid, days] of [['Annual', true, 5], ['Without pay', false, null]] as const) kind[name] = (await ok(call('POST', 'leave/types', OM, { name, paid, daysPerYear: days }), 201)).id;
});
afterAll(async () => { await app.close(); });

describe('leave given back to a balance', () => {
  it('pays the later leave that ran past the balance, earliest day first, and the pay run no longer takes those days off', async () => {
    await hire('Rafi');
    const first = await ok(ask('Rafi', 'Annual', '2026-09-01', '2026-09-05'), 201); await ok(decide(first.id));                 // the year's five days
    const later = await ok(ask('Rafi', 'Annual', '2026-10-05', '2026-10-07'), 201); expect(await ok(decide(later.id))).toMatchObject({ paidDays: 0, unpaidDays: 3 });
    // two days given back pay 5 and 6 October; then the other three pay 7 October and two stay in the balance
    expect(await ok(cancel(first.id, '2026-09-04'))).toMatchObject({ status: 'APPROVED', daysRemoved: 2, repaid: [{ number: later.number, days: 2 }] });
    const s = await sheet('2026-10', 'Rafi'); expect(['05', '06', '07'].map((d) => s.days[`2026-10-${d}`].status)).toEqual(['PAID_LEAVE', 'PAID_LEAVE', 'UNPAID_LEAVE']);
    expect(await ok(cancel(first.id))).toMatchObject({ status: 'CANCELLED', daysRemoved: 3, repaid: [{ number: later.number, days: 1 }] });
    const y = await ok(call('GET', `properties/${A}/leave?year=2026`, GM));
    expect(y.requests.find((r: any) => r.id === later.id)).toMatchObject({ paidDays: 3, unpaidDays: 0 });
    expect(y.people.find((p: any) => p.name === 'Rafi').balances[0]).toMatchObject({ had: 5, taken: 3, left: 2 });
    const [line] = await runLines('2026-10', 'Rafi'); expect(line).toMatchObject({ unpaidDays: 0, earned: '30000.00' });
    const audit = await sql<{ after: any }>`SELECT after FROM audit_log WHERE tenant_id = ${T.tenantId} AND action = 'leave.repaid' ORDER BY occurred_at`.execute(adminDb);
    expect(audit.rows.map((r) => r.after.nowPaid)).toEqual([['2026-10-05', '2026-10-06'], ['2026-10-07']]);
  });

  it('leaves a month whose pay run is submitted as it is', async () => {
    await hire('Sami');
    const first = await ok(ask('Sami', 'Annual', '2026-08-03', '2026-08-07'), 201); await ok(decide(first.id));
    const later = await ok(ask('Sami', 'Annual', '2026-09-07', '2026-09-08'), 201); await ok(decide(later.id));                      // both unpaid
    const run = (await ok(call('POST', 'payroll/runs', ACC, { month: '2026-09', branchId: A }), 201)).id; await ok(call('POST', `payroll/runs/${run}/submit`, ACC));
    expect(await ok(cancel(first.id))).toMatchObject({ status: 'CANCELLED', repaid: [] });
    expect((await row('Sami', '2026-09-07'))?.status).toBe('UNPAID_LEAVE');
    await ok(call('POST', `payroll/runs/${run}/decide`, OM, { approve: false, note: 'Checked again' }));
    await sql`DELETE FROM payroll_line WHERE run_id = ${run}`.execute(adminDb); await sql`DELETE FROM payroll_run WHERE id = ${run}`.execute(adminDb);
  });
});

describe('a day marked by hand that leave covers', () => {
  it('is kept, and put back when the leave is cancelled, so the pay run still takes the absence off', async () => {
    await hire('Bilal');
    await ok(day('Bilal', '2026-10-06', { status: 'ABSENT', note: 'did not come, no call' }));
    const r = await ok(ask('Bilal', 'Without pay', '2026-10-06', '2026-10-07'), 201); await ok(decide(r.id));
    expect(await row('Bilal', '2026-10-06')).toMatchObject({ status: 'UNPAID_LEAVE', source: 'LEAVE', replaced: { status: 'ABSENT', source: 'DESK', note: 'did not come, no call' } });
    expect(await ok(cancel(r.id))).toMatchObject({ status: 'CANCELLED', daysRemoved: 2, markedAgain: 1 });
    expect(await row('Bilal', '2026-10-06')).toMatchObject({ status: 'ABSENT', source: 'DESK', note: 'did not come, no call', replaced: null });
    expect(await row('Bilal', '2026-10-07')).toBeUndefined();
    const [line] = await runLines('2026-10', 'Bilal'); expect(line).toMatchObject({ unpaidDays: 1, earned: '29000.00' });
    const a = await sql<{ action: string; after: any }>`SELECT action, after FROM audit_log WHERE tenant_id = ${T.tenantId} AND resource_id = ${r.id} AND action IN ('leave.approve','leave.cancel') ORDER BY occurred_at`.execute(adminDb);
    expect(a.rows.map((x) => [x.action, x.after.replaced ?? x.after.markedAgain])).toEqual([['leave.approve', [{ date: '2026-10-06', status: 'ABSENT' }]], ['leave.cancel', [{ date: '2026-10-06', status: 'ABSENT' }]]]);
  });

  it('cannot be marked while leave over it is being approved: the mark either stands or is refused, never overwritten', async () => {
    const out: Array<{ mark: number; final: string }> = [];
    for (let i = 0; i < 6; i++) {
      const name = `Race${i}`; await hire(name); const r = await ok(ask(name, 'Without pay', '2026-05-01', '2026-06-29'), 201);
      const [ap, mk] = await Promise.all([decide(r.id), new Promise((res) => setTimeout(res, i * 4)).then(() => day(name, '2026-06-29', { status: 'PRESENT', timeIn: '09:00', timeOut: '17:00' }))]);
      expect(ap.statusCode, ap.body).toBe(200); const x = await row(name, '2026-06-29'); out.push({ mark: mk.statusCode, final: `${x?.status}/${x?.source}` });
      if (mk.statusCode !== 200) expect(mk.json().code).toBe('DAY_FROM_LEAVE');
    }
    expect(out.filter((o) => (o.mark === 200 ? o.final !== 'PRESENT/DESK' : o.final !== 'UNPAID_LEAVE/LEAVE'))).toEqual([]);
  });
});

describe('the attendance machine', () => {
  it('pairs punches in and out: an evening shift and the next morning’s are two days, a split shift has a break that is not worked', async () => {
    await ok(call('PUT', 'payroll/settings', OM, { workDayMinutes: 480, overtimePercent: 200 }));
    await hire('Tahir'); await ok(call('PUT', `properties/${A}/attendance/people/${emp.Tahir}/device-code`, GM, { code: '41' }));
    const file = ['15:00', '23:00'].map((t) => `41\t2026-09-14 ${t}`).concat(['07:00', '15:00'].map((t) => `41\t2026-09-15 ${t}`), ['09:00', '13:00', '17:00', '21:00'].map((t) => `41\t2026-09-17 ${t}`)).join('\n');
    expect(await ok(call('POST', `properties/${A}/attendance/device`, GM, { text: file }))).toMatchObject({ days: 3 });
    const s = await sheet('2026-09', 'Tahir');
    expect(['14', '15', '17'].map((d) => { const x = s.days[`2026-09-${d}`]; return [x.timeIn, x.timeOut, x.breakMinutes, x.overtimeMinutes]; })).toEqual([['15:00', '23:00', 0, 0], ['07:00', '15:00', 0, 0], ['09:00', '21:00', 240, 0]]);
    // the break stays when the day is saved again with the same times (a note added); overtime is still worked out without it
    await ok(day('Tahir', '2026-09-17', { status: 'PRESENT', timeIn: '09:00', timeOut: '21:00', note: 'split shift' }));
    expect((await sheet('2026-09', 'Tahir')).days['2026-09-17']).toMatchObject({ breakMinutes: 240, overtimeMinutes: 0, note: 'split shift' });
    // a new working day re-works overtime with the break taken off
    await ok(call('PUT', 'payroll/settings', OM, { workDayMinutes: 420, overtimePercent: 200 }));
    expect((await sheet('2026-09', 'Tahir')).days['2026-09-17'].overtimeMinutes).toBe(60);
    await ok(call('PUT', 'payroll/settings', OM, { workDayMinutes: 480, overtimePercent: 200 }));
    const [line] = await runLines('2026-09', 'Tahir'); expect(line).toMatchObject({ overtime: '0.00', net: '30000.00' });
  });
});

describe('the 30-day month', () => {
  it('counts unpaid days as pay counts the month: all of February unpaid pays nothing, a day worked in October pays one day', async () => {
    await hire('Tariq'); await hire('Saba');
    await ok(decide((await ok(ask('Tariq', 'Without pay', '2026-02-01', '2026-02-28'), 201)).id));
    await ok(day('Saba', '2026-10-01', { status: 'PRESENT', timeIn: '09:00', timeOut: '17:00' })); await ok(decide((await ok(ask('Saba', 'Without pay', '2026-10-02', '2026-10-31'), 201)).id));
    expect((await sheet('2026-02', 'Tariq')).totals).toMatchObject({ unpaidLeave: 28, unpaidDays: 30 });
    expect((await sheet('2026-10', 'Saba')).totals).toMatchObject({ unpaidLeave: 30, unpaidDays: 29 });
    const [feb] = await runLines('2026-02', 'Tariq'); expect(feb).toMatchObject({ unpaidDays: 30, earned: '0.00' });
    const [oct] = await runLines('2026-10', 'Saba'); expect(oct).toMatchObject({ unpaidDays: 29, earned: '1000.00' });
  });
});

describe('who may change what', () => {
  it('needs payroll approval at every branch to set the kinds of leave or the overtime rules', async () => {
    const role = await adminDb.insertInto('role').values({ tenant_id: T.tenantId, key: 'branch_payroll_approver', name: 'Branch payroll approver', is_system: false }).returning('id').executeTakeFirstOrThrow();
    await adminDb.insertInto('role_permission').values(['payroll.view', 'payroll.approve'].map((p) => ({ tenant_id: T.tenantId, role_id: role.id, permission_key: p }))).execute();
    const u = await addUser(T.tenantId, 'bpa@att-rules.test');
    await adminDb.insertInto('role_assignment').values({ tenant_id: T.tenantId, user_id: u, role_id: role.id, scope_type: 'PROPERTY', scope_id: B, valid_to: null, limits: JSON.stringify({}) }).execute();
    const BPA = as(T.tenantId, u, { mfa: true });
    await code(call('POST', 'leave/types', BPA, { name: 'Extra', paid: true, daysPerYear: 365 }), 403, 'COMPANY_WIDE_ONLY');
    await code(call('PUT', `leave/types/${kind.Annual}`, BPA, { name: 'Annual', paid: true, daysPerYear: 60 }), 403, 'COMPANY_WIDE_ONLY');
    await code(call('PUT', 'payroll/settings', BPA, { workDayMinutes: 60, overtimePercent: 400 }), 403, 'COMPANY_WIDE_ONLY');
    expect(await ok(call('GET', 'payroll/settings', ACC))).toEqual({ workDayMinutes: 480, overtimePercent: 200 });
    expect((await ok(call('GET', 'leave/types', GM))).map((k: any) => [k.name, k.daysPerYear])).toEqual([['Annual', 5], ['Without pay', null]]);
  });

  it('lets only whoever entered a request withdraw it; an approver refuses it with a reason', async () => {
    await hire('Wali'); const r = await ok(ask('Wali', 'Without pay', '2026-07-01', '2026-07-01'), 201);
    await code(call('POST', `properties/${A}/leave/requests/${r.id}/withdraw`, ADM), 403, 'NOT_YOUR_REQUEST');
    expect(await ok(call('POST', `properties/${A}/leave/requests/${r.id}/withdraw`, GM))).toEqual({ status: 'CANCELLED' });
  });

  it('shows a branch’s waiting leave in its approver’s inbox however much waits at other branches', async () => {
    await hire('Chand', B); let d = '2026-03-01';
    for (let i = 0; i < 51; i++) { await ok(ask('Chand', 'Without pay', d, d, GMB, B), 201); const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); d = x.toISOString().slice(0, 10); }
    await hire('Yusuf'); const mine = await ok(ask('Yusuf', 'Without pay', '2026-07-06', '2026-07-06'), 201);
    const items = (await ok(call('GET', `properties/${A}/inbox`, ADM))).items.filter((i: any) => i.kind === 'LEAVE_TO_APPROVE').map((i: any) => i.id);
    expect(items).toContain(`LEAVE_TO_APPROVE:${mine.id}`);
  });

  it('keeps paid leave off the sheet by hand while every paid kind is switched off', async () => {
    await hire('Zara'); const paid = (await ok(call('GET', 'leave/types', GM))).filter((k: any) => k.paid && k.active);
    for (const k of paid) await ok(call('PUT', `leave/types/${k.id}`, OM, { name: k.name, paid: true, daysPerYear: k.daysPerYear, active: false }));
    await code(day('Zara', '2026-07-02', { status: 'PAID_LEAVE' }), 400, 'LEAVE_BY_REQUEST');
    expect((await ok(call('GET', `properties/${A}/attendance?month=2026-07`, GM))).leaveByRequest).toBe(true);
    for (const k of paid) await ok(call('PUT', `leave/types/${k.id}`, OM, { name: k.name, paid: true, daysPerYear: k.daysPerYear, active: true }));
  });
});
