import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';
import { entitled } from '../src/payroll/leave.js';

// Leave is asked for on fixed days of 2026 that are past whenever this runs (leave for days gone by is allowed until their pay run is submitted), so
// nothing here depends on today. The hotels' business date in the tests is 20 October 2026, so pay runs go up to October.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string;
let OM: Record<string, string>; let ACC: Record<string, string>; let GM: Record<string, string>; let ADM: Record<string, string>; let DESK: Record<string, string>;
const emp: Record<string, string> = {}; const kind: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const user = async (name: string, role: string, branch?: string, mfa = false) => { const u = await addUser(T.tenantId, `${name}@leave.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u, mfa ? { mfa: true } : undefined); };
const hire = async (name: string, branchId: string, salary: string, joinedOn: string) => { emp[name] = (await ok(call('POST', 'payroll/employees', ACC, { fullName: name, jobTitle: 'Room attendant', branchId, joinedOn, payMethod: 'CASH', salary }), 201)).id; };
const L = (branch = A) => `properties/${branch}/leave`;
const ask = (name: string, k: string, from: string, to: string, h = GM, branch = A) => call('POST', `${L(branch)}/requests`, h, { employeeId: emp[name], typeId: kind[k], from, to });
const decide = (id: string, approve: boolean, h = ADM, note?: string) => call('POST', `${L()}/requests/${id}/decide`, h, { approve, ...(note ? { note } : {}) });
const year = (h = GM, y = '2026') => ok(call('GET', `${L()}?year=${y}`, h));
const balance = async (name: string, k: string) => (await year()).people.find((p: any) => p.name === name).balances.find((b: any) => b.typeId === kind[k]);
const day = (name: string, date: string, body: object, h = GM) => call('PUT', `properties/${A}/attendance/days/${emp[name]}/${date}`, h, body);
const sheet = async (month: string, name: string) => (await ok(call('GET', `properties/${A}/attendance?month=${month}`, GM))).people.find((p: any) => p.name === name);
const waits = async (h: Record<string, string>) => ((await ok(call('GET', `properties/${A}/inbox`, h))).items as any[]).filter((i) => i.kind === 'LEAVE_TO_APPROVE').length;

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'leave'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string];
  ACC = await user('acc', 'accountant'); GM = await user('gm', 'general_manager', A); ADM = await user('adm', 'property_admin', A); DESK = await user('desk', 'front_desk_agent', A);
  await hire('Asma', A, '30000', '2025-03-01'); await hire('Bashir', A, '45000', '2026-07-10'); await hire('Chand', B, '60000', '2025-01-01');
});
afterAll(async () => { await app.close(); });

describe('leave: the owner’s kinds of leave', () => {
  it('gives the year’s days, and in the year someone joined the share for the months left', () => {
    expect([entitled(14, '2025-03-01', 2026), entitled(14, '2026-07-10', 2026), entitled(10, '2026-12-05', 2026), entitled(14, '2027-01-01', 2026), entitled(14, '2026-01-31', 2026)]).toEqual([14, 7, 0, 0, 14]);
  });
  it('is set only by whoever approves payroll: a paid kind has its days a year, an unpaid kind has none, and names are not repeated', async () => {
    const gm = await user('gm2', 'general_manager', A, true);
    await code(call('POST', 'leave/types', gm, { name: 'Annual', paid: true, daysPerYear: 14 }), 403, 'PERMISSION_DENIED');
    await code(call('POST', 'leave/types', OM, { name: 'Annual', paid: true, daysPerYear: null }), 400, 'LEAVE_DAYS_NEEDED');
    await code(call('POST', 'leave/types', OM, { name: 'Without pay', paid: false, daysPerYear: 5 }), 400, 'LEAVE_DAYS_NEEDED');
    // before any paid kind exists, paid leave can still be marked on the sheet by hand
    await ok(call('PUT', `properties/${B}/attendance/days/${emp.Chand}/2026-09-01`, OM, { status: 'PAID_LEAVE' }));
    kind.Annual = (await ok(call('POST', 'leave/types', OM, { name: 'Annual', paid: true, daysPerYear: 14 }), 201)).id;
    kind.Sick = (await ok(call('POST', 'leave/types', OM, { name: 'Sick', paid: true, daysPerYear: 8 }), 201)).id;
    kind.Unpaid = (await ok(call('POST', 'leave/types', OM, { name: 'Without pay', paid: false, daysPerYear: null }), 201)).id;
    await code(call('POST', 'leave/types', OM, { name: ' annual ', paid: true, daysPerYear: 10 }), 409, 'LEAVE_TYPE_EXISTS');
    expect((await ok(call('GET', 'leave/types', GM))).map((k: any) => [k.name, k.paid, k.daysPerYear, k.active])).toEqual([['Annual', true, 14, true], ['Sick', true, 8, true], ['Without pay', false, null, true]]);
    await code(call('GET', 'leave/types', DESK), 403, 'PERMISSION_DENIED');
  });
});

describe('leave: asking and deciding', () => {
  let first = '';
  it('is asked for by those who keep attendance at the branch, for someone who works there, on days that make sense', async () => {
    await code(ask('Asma', 'Annual', '2026-09-07', '2026-09-11', DESK), 403, 'PERMISSION_DENIED'); await code(ask('Asma', 'Annual', '2026-09-07', '2026-09-11', ACC), 403, 'PERMISSION_DENIED');
    await code(ask('Asma', 'Annual', '2026-09-11', '2026-09-07'), 400, 'LEAVE_BAD_DATES'); await code(ask('Asma', 'Annual', '2026-06-01', '2026-09-30'), 400, 'LEAVE_TOO_LONG');
    await code(ask('Chand', 'Annual', '2026-09-07', '2026-09-08'), 404, 'NOT_FOUND');                                     // works at the other branch
    await code(ask('Bashir', 'Annual', '2026-07-01', '2026-07-12'), 400, 'NOT_EMPLOYED_THEN');                           // joined on the 10th
    const far = new Date(Date.now() + 420 * 86_400_000).toISOString().slice(0, 10); await code(ask('Asma', 'Annual', far, far), 400, 'LEAVE_TOO_FAR_AHEAD');
    const r = await ok(ask('Asma', 'Annual', '2026-09-07', '2026-09-11'), 201); first = r.id;
    expect(r).toMatchObject({ number: 'L-0001', paidDays: 5, unpaidDays: 0 });
    await code(ask('Asma', 'Sick', '2026-09-11', '2026-09-12'), 409, 'LEAVE_OVERLAP');
    // it waits for someone else who approves leave here, not for the person who entered it
    expect([await waits(ADM), await waits(GM), await waits(DESK)]).toEqual([1, 0, 0]);
    expect(await balance('Asma', 'Annual')).toEqual({ typeId: kind.Annual, had: 14, taken: 0, left: 14, waiting: 5 });
    expect((await year()).requests[0]).toMatchObject({ number: 'L-0001', name: 'Asma', type: 'Annual', status: 'REQUESTED', mine: true, paidDays: 5, unpaidDays: 0, lockedBy: null });
  });

  it('is approved by someone other than the person who entered it, and the days appear on the sheet', async () => {
    await code(decide(first, true, GM), 403, 'LEAVE_SELF_APPROVAL'); await code(decide(first, true, DESK), 403, 'PERMISSION_DENIED');
    expect(await ok(decide(first, true))).toEqual({ status: 'APPROVED', paidDays: 5, unpaidDays: 0 });
    await code(decide(first, false, ADM, 'Too late'), 409, 'LEAVE_DECIDED'); expect(await waits(ADM)).toBe(0);
    const s = await sheet('2026-09', 'Asma');
    expect(Object.keys(s.days).sort()).toEqual(['2026-09-07', '2026-09-08', '2026-09-09', '2026-09-10', '2026-09-11']);
    expect(s.days['2026-09-08']).toMatchObject({ status: 'PAID_LEAVE', source: 'LEAVE', leave: { number: 'L-0001', kind: 'Annual' } }); expect(s.totals).toMatchObject({ paidLeave: 5, unpaidDays: 0 });
    expect(await balance('Asma', 'Annual')).toEqual({ typeId: kind.Annual, had: 14, taken: 5, left: 9, waiting: 0 });
    expect((await year(ADM)).requests[0]).toMatchObject({ status: 'APPROVED', mine: false, paidDays: 5 });
  });

  it('does not count a weekly off, a holiday or a day at work inside the leave; a day marked absent becomes leave', async () => {
    await ok(day('Asma', '2026-09-20', { status: 'OFF' })); await ok(day('Asma', '2026-09-22', { status: 'PRESENT', timeIn: '09:00', timeOut: '17:00' })); await ok(day('Asma', '2026-09-19', { status: 'ABSENT' }));
    const r = await ok(ask('Asma', 'Annual', '2026-09-18', '2026-09-23'), 201); expect(r).toMatchObject({ number: 'L-0002', paidDays: 4, unpaidDays: 0 });
    await ok(decide(r.id, true));
    const s = await sheet('2026-09', 'Asma');
    expect(['18', '19', '20', '21', '22', '23'].map((d) => s.days[`2026-09-${d}`].status)).toEqual(['PAID_LEAVE', 'PAID_LEAVE', 'OFF', 'PAID_LEAVE', 'PRESENT', 'PAID_LEAVE']);
    expect(await balance('Asma', 'Annual')).toMatchObject({ taken: 9, left: 5 });
    await ok(day('Asma', '2026-09-25', { status: 'HOLIDAY' })); await code(ask('Asma', 'Annual', '2026-09-25', '2026-09-25'), 400, 'NO_LEAVE_DAYS');
  });

  it('counts leave beyond the balance as unpaid, and the pay run takes those days off', async () => {
    const r = await ok(ask('Asma', 'Annual', '2026-10-01', '2026-10-08'), 201); expect(r).toMatchObject({ paidDays: 5, unpaidDays: 3 });
    expect(await ok(decide(r.id, true))).toEqual({ status: 'APPROVED', paidDays: 5, unpaidDays: 3 });
    const s = await sheet('2026-10', 'Asma');
    expect(['01', '05', '06', '08'].map((d) => s.days[`2026-10-${d}`].status)).toEqual(['PAID_LEAVE', 'PAID_LEAVE', 'UNPAID_LEAVE', 'UNPAID_LEAVE']); expect(s.totals).toMatchObject({ paidLeave: 5, unpaidLeave: 3, unpaidDays: 3 });
    expect(await balance('Asma', 'Annual')).toEqual({ typeId: kind.Annual, had: 14, taken: 14, left: 0, waiting: 0 });
    // sick leave has its own balance
    expect(await ok(ask('Asma', 'Sick', '2026-10-12', '2026-10-12'), 201)).toMatchObject({ paidDays: 1, unpaidDays: 0 });
  });

  it('gives someone who joined during the year their share, and an unpaid kind is always unpaid', async () => {
    expect(await balance('Bashir', 'Annual')).toMatchObject({ had: 7, taken: 0, left: 7 }); expect((await year()).people.find((p: any) => p.name === 'Bashir').balances.map((b: any) => b.typeId)).toEqual([kind.Annual, kind.Sick]);
    const r = await ok(ask('Bashir', 'Unpaid', '2026-09-14', '2026-09-15'), 201); expect(r).toMatchObject({ paidDays: 0, unpaidDays: 2 });
    await ok(decide(r.id, true)); expect((await sheet('2026-09', 'Bashir')).totals).toMatchObject({ unpaidLeave: 2, unpaidDays: 2 });
    expect((await year(GM, '2027')).people.find((p: any) => p.name === 'Bashir').balances[0]).toMatchObject({ had: 14, taken: 0, left: 14 });     // a full year from the next one
  });

  it('is refused with a reason, or withdrawn before anyone decides; neither is in the way of asking again', async () => {
    const r = await ok(ask('Bashir', 'Sick', '2026-09-21', '2026-09-21'), 201);
    await code(decide(r.id, false), 400, 'NOTE_REQUIRED'); expect(await ok(decide(r.id, false, ADM, 'No doctor’s note'))).toMatchObject({ status: 'REFUSED' });
    expect((await sheet('2026-09', 'Bashir')).days['2026-09-21']).toBeUndefined(); await code(call('POST', `${L()}/requests/${r.id}/withdraw`, GM), 409, 'LEAVE_DECIDED');
    const again = await ok(ask('Bashir', 'Sick', '2026-09-21', '2026-09-21'), 201);
    await code(call('POST', `${L()}/requests/${again.id}/cancel`, ADM, {}), 409, 'LEAVE_NOT_APPROVED'); await code(call('POST', `${L()}/requests/${again.id}/withdraw`, DESK), 403, 'PERMISSION_DENIED');
    expect(await ok(call('POST', `${L()}/requests/${again.id}/withdraw`, GM))).toEqual({ status: 'CANCELLED' });
    expect((await year()).requests.filter((x: any) => x.name === 'Bashir' && x.type === 'Sick').map((x: any) => [x.status, x.note])).toEqual([['CANCELLED', null], ['REFUSED', 'No doctor’s note']]);
  });
});

describe('leave: the sheet and the leave never disagree', () => {
  it('a day of approved leave is not changed on the sheet, and paid leave is no longer marked by hand', async () => {
    await code(day('Asma', '2026-09-08', { status: 'PRESENT' }), 409, 'DAY_FROM_LEAVE'); await code(call('DELETE', `properties/${A}/attendance/days/${emp.Asma}/2026-09-08`, GM), 409, 'DAY_FROM_LEAVE');
    await code(day('Asma', '2026-09-28', { status: 'PAID_LEAVE' }), 400, 'LEAVE_BY_REQUEST'); await ok(day('Asma', '2026-09-28', { status: 'UNPAID_LEAVE' }));
    expect((await ok(call('GET', `properties/${A}/attendance?month=2026-09`, GM))).leaveByRequest).toBe(true);
    // the attendance machine's file does not overwrite leave
    await ok(call('PUT', `properties/${A}/attendance/people/${emp.Asma}/device-code`, GM, { code: '7' }));
    expect(await ok(call('POST', `properties/${A}/attendance/device`, GM, { text: '7\t2026-09-09 09:00\n7\t2026-09-09 17:00' }))).toMatchObject({ days: 0, keptByHand: 1 });
    expect((await sheet('2026-09', 'Asma')).days['2026-09-09'].status).toBe('PAID_LEAVE');
  });

  it('is ended early from the day the person came back, or cancelled: the days leave the sheet and return to the balance', async () => {
    const id = (await year()).requests.find((x: any) => x.number === 'L-0001').id; const before = await balance('Asma', 'Annual');
    await code(call('POST', `${L()}/requests/${id}/cancel`, DESK, {}), 403, 'PERMISSION_DENIED'); await code(call('POST', `${L()}/requests/${id}/cancel`, ADM, { from: '2026-09-12' }), 400, 'LEAVE_BAD_DATES');
    // the two days given back pay the first two days of L-0003 that ran past the balance (6 and 7 October)
    expect(await ok(call('POST', `${L()}/requests/${id}/cancel`, ADM, { from: '2026-09-10' }))).toEqual({ status: 'APPROVED', daysRemoved: 2, paidDays: 3, unpaidDays: 0, markedAgain: 0, repaid: [{ number: 'L-0003', days: 2 }] });
    const s = await sheet('2026-09', 'Asma'); expect([s.days['2026-09-09']?.status, s.days['2026-09-10'], s.days['2026-09-11']]).toEqual(['PAID_LEAVE', undefined, undefined]);
    expect((await year()).requests.find((x: any) => x.number === 'L-0001')).toMatchObject({ status: 'APPROVED', from: '2026-09-07', to: '2026-09-09', paidDays: 3 });
    expect((await balance('Asma', 'Annual')).taken).toBe(before.taken);
    const oct = await sheet('2026-10', 'Asma'); expect(['06', '07', '08'].map((d) => oct.days[`2026-10-${d}`].status)).toEqual(['PAID_LEAVE', 'PAID_LEAVE', 'UNPAID_LEAVE']);
    expect((await year()).requests.find((x: any) => x.number === 'L-0003')).toMatchObject({ paidDays: 7, unpaidDays: 1 });
    await ok(day('Asma', '2026-09-10', { status: 'PRESENT' }));                                                           // she came back on the 10th
    // three days given back: one pays the last unpaid day of L-0003, two stay in the balance
    expect(await ok(call('POST', `${L()}/requests/${id}/cancel`, GM, {}))).toEqual({ status: 'CANCELLED', daysRemoved: 3, paidDays: 0, unpaidDays: 0, markedAgain: 0, repaid: [{ number: 'L-0003', days: 1 }] });
    expect((await balance('Asma', 'Annual')).taken).toBe(before.taken - 2); expect((await sheet('2026-09', 'Asma')).days['2026-09-07']).toBeUndefined();
    expect(await ok(ask('Asma', 'Annual', '2026-09-07', '2026-09-08'), 201)).toMatchObject({ paidDays: 2 });           // those days are free to ask for again
  });

  it('cannot touch a month whose pay run is submitted, until the pay run is sent back', async () => {
    const waiting = await ok(ask('Bashir', 'Sick', '2026-10-13', '2026-10-14'), 201); const october = (await year()).requests.find((x: any) => x.name === 'Asma' && x.from === '2026-10-01');
    // her annual leave in October is all paid now (the days given back above); two days without pay are not
    const unpaid = await ok(ask('Asma', 'Unpaid', '2026-10-15', '2026-10-16'), 201); await ok(decide(unpaid.id, true));
    const run = (await ok(call('POST', 'payroll/runs', ACC, { month: '2026-10', branchId: A }), 201)).id;
    const d = await ok(call('GET', `payroll/runs/${run}`, ACC)); expect(d.lines.find((l: any) => l.name === 'Asma')).toMatchObject({ unpaidDays: 2, earned: '28000.00' });
    await ok(call('POST', `payroll/runs/${run}/submit`, ACC));
    await code(ask('Bashir', 'Annual', '2026-10-19', '2026-10-20'), 409, 'ATTENDANCE_LOCKED'); await code(decide(waiting.id, true), 409, 'ATTENDANCE_LOCKED');
    await code(call('POST', `${L()}/requests/${october.id}/cancel`, ADM, {}), 409, 'ATTENDANCE_LOCKED');
    expect((await year()).requests.find((x: any) => x.id === waiting.id)).toMatchObject({ status: 'REQUESTED', lockedBy: 'PR-0001' });
    await ok(call('POST', `payroll/runs/${run}/decide`, OM, { approve: false, note: 'Leave still to decide' }));
    expect(await ok(decide(waiting.id, true))).toEqual({ status: 'APPROVED', paidDays: 2, unpaidDays: 0 });
    // cancelling unpaid leave while the pay run is prepared makes the pay run out of date
    await ok(call('POST', `${L()}/requests/${unpaid.id}/cancel`, ADM, {}));
    expect((await ok(call('GET', `payroll/runs/${run}`, ACC))).outOfDate).toBe(1);
  });

  it('keeps every step in the audit log, without anyone else’s business seeing it', async () => {
    const n = await sql<{ action: string }>`SELECT action FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'leave.%' GROUP BY action ORDER BY action`.execute(adminDb);
    expect(n.rows.map((r) => r.action)).toEqual(['leave.approve', 'leave.cancel', 'leave.end_early', 'leave.refuse', 'leave.repaid', 'leave.request', 'leave.type', 'leave.withdraw']);
    const other = await provision(app, 'leave-other'); const O2 = as(other.tenantId, other.ownerUserId, { mfa: true });
    expect([403, 404]).toContain((await call('GET', `${L()}?year=2026`, O2)).statusCode); expect(await ok(call('GET', 'leave/types', O2))).toEqual([]);
  });
});
