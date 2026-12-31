import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';
import { overtimeOf, overtimePay, payWeight, punchDays, readPunches, workedMinutes } from '../src/payroll/attendance.js';

// The hotels' business date in the tests is 20 October 2026, so pay runs go up to October; attendance goes by the branch's own clock, so September is past.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string;
let OM: Record<string, string>; let ACC: Record<string, string>; let GM: Record<string, string>; let DESK: Record<string, string>; const emp: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@attendance.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const hire = async (name: string, branchId: string, salary: string, joinedOn = '2026-01-01') => { emp[name] = (await ok(call('POST', 'payroll/employees', ACC, { fullName: name, jobTitle: 'Room attendant', branchId, joinedOn, payMethod: 'CASH', salary }), 201)).id; };
const day = (branch: string, name: string, date: string, body: object, h = GM) => call('PUT', `properties/${branch}/attendance/days/${emp[name]}/${date}`, h, body);
const sheet = (branch: string, month: string, h = GM) => ok(call('GET', `properties/${branch}/attendance?month=${month}`, h));
const person = (s: any, name: string) => s.people.find((p: any) => p.name === name);
const R = 'payroll/runs';
const run = (id: string) => ok(call('GET', `${R}/${id}`, ACC));
const line = (d: any, name: string) => d.lines.find((l: any) => l.name === name);

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'attend'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string];
  ACC = await user('acc', 'accountant'); GM = await user('gm', 'general_manager', A); DESK = await user('desk', 'front_desk_agent', A);
  await hire('Asma', A, '30000'); await hire('Bashir', A, '45000'); await hire('Late', A, '30000', '2026-09-20'); await hire('Chand', B, '60000');
});
afterAll(async () => { await app.close(); });

describe('attendance: reading the machine and working out the day', () => {
  it('reads the common machine exports: tab-separated, CSV with a heading, and day-first dates in two fields', () => {
    const zk = '     7\t2026-09-01 08:58:12\t1\t0\t1\t0\n     7\t2026-09-01 17:31:40\t1\t1\t1\t0\n';
    expect(readPunches(zk)).toEqual({ punches: [{ code: '7', at: '2026-09-01 08:58' }, { code: '7', at: '2026-09-01 17:31' }], skipped: 0 });
    expect(readPunches('No,Name,Time\r\n12,"Asma",2026-09-02 09:00\r\n')).toEqual({ punches: [{ code: '12', at: '2026-09-02 09:00' }], skipped: 1 });
    expect(readPunches('12;02/09/2026;21:05:00\n12;31/02/2026;08:00\n')).toEqual({ punches: [{ code: '12', at: '2026-09-02 21:05' }], skipped: 1 });     // 31 February is no day
  });
  it('turns punches into working days: a night shift is one day, the last punch is the time out, one punch is a day without a time out', () => {
    expect(punchDays(['2026-09-01 22:00', '2026-09-02 06:30', '2026-09-02 22:05', '2026-09-03 06:00', '2026-09-05 09:00', '2026-09-05 13:00', '2026-09-05 18:15', '2026-09-07 09:00'])).toEqual([
      { date: '2026-09-01', timeIn: '22:00', timeOut: '06:30', breakMinutes: 0 }, { date: '2026-09-02', timeIn: '22:05', timeOut: '06:00', breakMinutes: 0 },
      { date: '2026-09-05', timeIn: '09:00', timeOut: '18:15', breakMinutes: 0 }, { date: '2026-09-07', timeIn: '09:00', timeOut: null, breakMinutes: 0 }]);
  });
  it('pairs punches in and out: an evening shift and the next morning’s are two days, a split shift has a break, a second press is the same punch', () => {
    // 15:00-23:00, then 07:00-15:00 the next morning: not one day from 15:00 to 07:00
    expect(punchDays(['2026-09-01 15:00', '2026-09-01 23:00', '2026-09-02 07:00', '2026-09-02 15:00'])).toEqual([
      { date: '2026-09-01', timeIn: '15:00', timeOut: '23:00', breakMinutes: 0 }, { date: '2026-09-02', timeIn: '07:00', timeOut: '15:00', breakMinutes: 0 }]);
    // 09:00-13:00 and 17:00-21:00: one day of eight hours with four hours off between
    expect(punchDays(['2026-09-03 09:00', '2026-09-03 13:00', '2026-09-03 17:00', '2026-09-03 21:00'])).toEqual([{ date: '2026-09-03', timeIn: '09:00', timeOut: '21:00', breakMinutes: 240 }]);
    // a break of more than four hours on the same date is still the same day; a press again two minutes later is ignored
    expect(punchDays(['2026-09-04 06:00', '2026-09-04 06:02', '2026-09-04 10:00', '2026-09-04 17:00', '2026-09-04 21:00'])).toEqual([{ date: '2026-09-04', timeIn: '06:00', timeOut: '21:00', breakMinutes: 420 }]);
    // a double shift with a short break, and a night shift followed by the evening one
    expect(punchDays(['2026-09-05 07:00', '2026-09-05 15:00', '2026-09-05 15:30', '2026-09-05 23:00'])).toEqual([{ date: '2026-09-05', timeIn: '07:00', timeOut: '23:00', breakMinutes: 30 }]);
    expect(punchDays(['2026-09-06 23:00', '2026-09-07 07:00', '2026-09-07 15:00', '2026-09-07 23:00'])).toEqual([
      { date: '2026-09-06', timeIn: '23:00', timeOut: '07:00', breakMinutes: 0 }, { date: '2026-09-07', timeIn: '15:00', timeOut: '23:00', breakMinutes: 0 }]);
    expect([overtimeOf('09:00', '21:00', 480, 240), overtimeOf('07:00', '23:00', 480, 30), overtimeOf('09:00', '21:00', 480)]).toEqual([0, 450, 240]);
  });
  it('weighs a month’s days to 30, as pay counts the month', () => {
    expect(['2026-02-27', '2026-02-28', '2026-04-29', '2026-04-30', '2026-10-30', '2026-10-31', '2028-02-29'].map(payWeight)).toEqual([1, 3, 1, 1, 1, 0, 2]);
  });
  it('counts overtime beyond the working day in quarters of an hour, and pays it at the owner’s rate', () => {
    expect([workedMinutes('09:00', '17:00'), workedMinutes('22:00', '06:30')]).toEqual([480, 510]);
    expect([overtimeOf('09:00', '18:29', 480), overtimeOf('09:00', '18:30', 480), overtimeOf('22:00', '07:00', 480), overtimeOf('09:00', '20:00', null), overtimeOf('09:00', null, 480)]).toEqual([75, 90, 60, 0, 0]);
    const s = { workDayMinutes: 480, overtimePercent: 200 };
    expect(overtimePay(3_000_000n, 120, s, 100n)).toBe(50_000n);                   // 30,000 a month: 125 an hour, two hours at double
    expect([overtimePay(3_000_000n, 120, { ...s, overtimePercent: null }, 100n), overtimePay(3_000_000n, 0, s, 100n)]).toEqual([0n, 0n]);
  });
});

describe('attendance: who may keep it', () => {
  it('is kept by the branch’s manager, seen by the accountant, and closed to the front desk and to other branches', async () => {
    await ok(day(A, 'Asma', '2026-09-01', { status: 'PRESENT', timeIn: '09:00', timeOut: '17:00' }));
    await sheet(A, '2026-09', ACC); await code(day(A, 'Asma', '2026-09-02', { status: 'PRESENT' }, ACC), 403, 'PERMISSION_DENIED');
    await code(call('GET', `properties/${A}/attendance?month=2026-09`, DESK), 403, 'PERMISSION_DENIED');
    await code(call('GET', `properties/${B}/attendance?month=2026-09`, GM), 403, 'PERMISSION_DENIED');
    await code(day(A, 'Chand', '2026-09-01', { status: 'PRESENT' }), 404, 'NOT_FOUND');            // Chand works at the other branch
  });
  it('shows names and job titles, never pay', async () => {
    const s = await sheet(A, '2026-09'); expect(s.people.map((p: any) => p.name)).toEqual(['Asma', 'Bashir', 'Late']); expect(JSON.stringify(s)).not.toMatch(/30000|45000|salary/i);
  });
  it('changes the owner’s overtime rules only with payroll approval and a fresh second factor', async () => {
    expect(await ok(call('GET', 'payroll/settings', ACC))).toEqual({ workDayMinutes: null, overtimePercent: null });
    const accM = await addUser(T.tenantId, 'accm@attendance.test'); await assignRole(T.tenantId, accM, 'accountant', 'TENANT', null);
    await code(call('PUT', 'payroll/settings', as(T.tenantId, accM, { mfa: true }), { workDayMinutes: 480, overtimePercent: 200 }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', 'payroll/settings', as(T.tenantId, T.ownerUserId), { workDayMinutes: 480, overtimePercent: 200 }), 403, 'MFA_REQUIRED');
  });
});

describe('attendance: marking the days', () => {
  it('marks a day only while the person works here, and only what can be known by then', async () => {
    await code(day(A, 'Late', '2026-09-10', { status: 'PRESENT' }), 400, 'NOT_EMPLOYED_THEN');
    await code(day(A, 'Asma', '2099-01-01', { status: 'OFF' }), 400, 'TOO_FAR_AHEAD');
    const later = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
    await code(day(A, 'Asma', later, { status: 'PRESENT' }), 400, 'NOT_YET'); await ok(day(A, 'Asma', later, { status: 'PAID_LEAVE' }));
    await code(day(A, 'Asma', '2026-09-02', { status: 'ABSENT', timeIn: '09:00' }), 400, 'NO_TIMES');
    await code(day(A, 'Asma', '2026-09-02', { status: 'PRESENT', timeOut: '17:00' }), 400, 'TIME_IN_FIRST');
    await ok(call('DELETE', `properties/${A}/attendance/days/${emp.Asma}/${later}`, GM));
  });

  it('works out overtime from the times once the owner sets the working day, and again for the days already marked', async () => {
    await ok(day(A, 'Asma', '2026-09-03', { status: 'PRESENT', timeIn: '09:00', timeOut: '19:00' }));
    await ok(day(A, 'Bashir', '2026-09-03', { status: 'PRESENT', timeIn: '09:00', timeOut: '19:00', overtimeMinutes: 60 }));    // typed: only an hour was agreed
    let s = await sheet(A, '2026-09'); expect([person(s, 'Asma').days['2026-09-03'].overtimeMinutes, person(s, 'Bashir').days['2026-09-03'].overtimeMinutes]).toEqual([0, 60]);
    await ok(call('PUT', 'payroll/settings', OM, { workDayMinutes: 480, overtimePercent: 200 }));
    s = await sheet(A, '2026-09'); expect([person(s, 'Asma').days['2026-09-03'].overtimeMinutes, person(s, 'Bashir').days['2026-09-03'].overtimeMinutes]).toEqual([120, 60]);
    expect(person(s, 'Asma').days['2026-09-01']).toMatchObject({ status: 'PRESENT', timeIn: '09:00', timeOut: '17:00', overtimeMinutes: 0, source: 'DESK' });
  });

  it('marks everyone with nothing for a day, and leaves the days already marked', async () => {
    await ok(day(A, 'Bashir', '2026-09-04', { status: 'ABSENT' }));
    expect(await ok(call('POST', `properties/${A}/attendance/mark-all`, GM, { date: '2026-09-04', status: 'PRESENT' }))).toEqual({ marked: 1, locked: 0 });   // Late had not joined yet
    const s = await sheet(A, '2026-09'); expect([person(s, 'Asma').days['2026-09-04'].status, person(s, 'Bashir').days['2026-09-04'].status, person(s, 'Late').days['2026-09-04']]).toEqual(['PRESENT', 'ABSENT', undefined]);
    expect(person(s, 'Late').totals.unmarked).toBe(11);      // 20 to 30 September
  });

  it('clocks people in and out at the branch’s time, closing the shift they started', async () => {
    await code(call('POST', `properties/${A}/attendance/clock`, GM, { employeeId: emp.Asma, action: 'OUT' }), 409, 'NOT_CLOCKED_IN');
    const i = await ok(call('POST', `properties/${A}/attendance/clock`, GM, { employeeId: emp.Asma, action: 'IN' })); expect(i.timeOut).toBeNull();
    await code(call('POST', `properties/${A}/attendance/clock`, GM, { employeeId: emp.Asma, action: 'IN' }), 409, 'ALREADY_CLOCKED_IN');
    // she came in three hours ago (perhaps yesterday evening)
    await sql`UPDATE attendance_day SET work_date = (now() AT TIME ZONE 'Asia/Karachi' - interval '3 hours')::date, time_in = date_trunc('minute', now() AT TIME ZONE 'Asia/Karachi' - interval '3 hours')::time
      WHERE tenant_id = ${T.tenantId} AND employee_id = ${emp.Asma} AND work_date = ${i.date}::date`.execute(adminDb);
    const o = await ok(call('POST', `properties/${A}/attendance/clock`, GM, { employeeId: emp.Asma, action: 'OUT' }));
    expect(workedMinutes(o.timeIn, o.timeOut)).toBe(180); expect(o.overtimeMinutes).toBe(0);
    await code(call('POST', `properties/${A}/attendance/clock`, GM, { employeeId: emp.Asma, action: 'OUT' }), 409, 'NOT_CLOCKED_IN');
  });
});

describe('attendance: the machine’s file', () => {
  it('needs each person’s number on the machine, once per branch', async () => {
    await ok(call('PUT', `properties/${A}/attendance/people/${emp.Asma}/device-code`, GM, { code: '7' }));
    await ok(call('PUT', `properties/${A}/attendance/people/${emp.Bashir}/device-code`, GM, { code: '12' }));
    await code(call('PUT', `properties/${A}/attendance/people/${emp.Late}/device-code`, GM, { code: '12' }), 409, 'DEVICE_CODE_TAKEN');
  });
  it('loads the punches as days, keeps the days marked by hand, lists numbers it does not know, and loads the same file again without change', async () => {
    const file = ['7\t2026-09-05 08:55', '7\t2026-09-05 18:25', '7\t2026-09-03 08:00', '7\t2026-09-03 20:00', '12\t2026-09-06 22:00', '12\t2026-09-07 07:10', '99\t2026-09-05 09:00', 'garbage'].join('\n');
    expect(await ok(call('POST', `properties/${A}/attendance/device`, GM, { text: file }))).toEqual({ punches: 7, skippedLines: 1, people: 2, days: 2, keptByHand: 1, locked: 0, outsideEmployment: 0, unknownNumbers: ['99'], unknownCount: 1 });
    const s = await sheet(A, '2026-09');
    expect(person(s, 'Asma').days['2026-09-05']).toMatchObject({ status: 'PRESENT', timeIn: '08:55', timeOut: '18:25', overtimeMinutes: 90, source: 'DEVICE' });
    expect(person(s, 'Asma').days['2026-09-03']).toMatchObject({ timeIn: '09:00', timeOut: '19:00', source: 'DESK' });            // marked by hand, kept
    expect(person(s, 'Bashir').days['2026-09-06']).toMatchObject({ timeIn: '22:00', timeOut: '07:10', overtimeMinutes: 60, source: 'DEVICE' });   // a night shift
    expect((await ok(call('POST', `properties/${A}/attendance/device`, GM, { text: file }))).days).toBe(0);
    await code(call('POST', `properties/${A}/attendance/device`, GM, { text: 'nothing here' }), 400, 'NO_PUNCHES');
  });
});

describe('attendance: the pay run', () => {
  let id = '';
  it('takes the unpaid days and overtime from attendance', async () => {
    await ok(day(A, 'Asma', '2026-09-08', { status: 'ABSENT' })); await ok(day(A, 'Asma', '2026-09-09', { status: 'HALF_DAY' })); await ok(day(A, 'Asma', '2026-09-10', { status: 'UNPAID_LEAVE' }));
    await ok(day(A, 'Asma', '2026-09-11', { status: 'PAID_LEAVE' })); await ok(day(A, 'Asma', '2026-09-12', { status: 'HOLIDAY' }));
    id = (await ok(call('POST', R, ACC, { month: '2026-09', branchId: A }), 201)).id; const d = await run(id);
    // Asma: 2.5 unpaid days of 30,000; overtime 2 h (the 3rd) + 1.5 h (the 5th) at double 125 an hour = 875
    expect(line(d, 'Asma')).toMatchObject({ unpaidDays: 2.5, earned: '27500.00', overtime: '875.00', net: '28375.00', typedByHand: false,
      attendance: { markedDays: 9, absent: 1, halfDays: 1, unpaidLeave: 1, unpaidDays: 2.5, overtimeMinutes: 210, overtimePay: '875.00' } });
    // Bashir: one day absent of 45,000; 1 h agreed on the 3rd and 1 h on the night of the 6th, at double 187.50 an hour
    expect(line(d, 'Bashir')).toMatchObject({ unpaidDays: 1, earned: '43500.00', overtime: '750.00' });
    expect(d.overtimeSettings).toEqual({ workDayMinutes: 480, overtimePercent: 200 });
  });

  it('is out of date when attendance changes while it is prepared, except for what was typed on it', async () => {
    await ok(call('PUT', `${R}/${id}/lines/${line(await run(id), 'Bashir').id}`, ACC, { unpaidDays: 0, overtime: '0', bonus: '0', salesBonus: '0', advance: '0', tax: '0' }));
    await ok(day(A, 'Bashir', '2026-09-13', { status: 'ABSENT' })); expect((await run(id)).outOfDate).toBe(0);         // typed by hand: it stands
    await ok(day(A, 'Asma', '2026-09-13', { status: 'ABSENT' })); expect((await run(id)).outOfDate).toBe(1);
    await code(call('POST', `${R}/${id}/submit`, ACC), 409, 'PAYROLL_CHANGED');
    await ok(call('POST', `${R}/${id}/refresh`, ACC)); const d = await run(id); expect([d.outOfDate, line(d, 'Asma').unpaidDays, line(d, 'Asma').earned, line(d, 'Bashir').unpaidDays]).toEqual([0, 3.5, '26500.00', 0]);
  });

  it('closes the month’s attendance once the pay run is submitted, and opens it again when it is sent back', async () => {
    await ok(call('POST', `${R}/${id}/submit`, ACC));
    await code(day(A, 'Asma', '2026-09-14', { status: 'ABSENT' }), 409, 'ATTENDANCE_LOCKED');
    await code(call('DELETE', `properties/${A}/attendance/days/${emp.Asma}/2026-09-13`, GM), 409, 'ATTENDANCE_LOCKED');
    expect((await ok(call('POST', `properties/${A}/attendance/device`, GM, { text: '7\t2026-09-15 09:00\n7\t2026-09-15 17:00' }))).locked).toBe(1);
    expect(await ok(call('POST', `properties/${A}/attendance/mark-all`, GM, { date: '2026-09-16', status: 'PRESENT' }))).toEqual({ marked: 0, locked: 2 });   // Late had not joined yet
    const s = await sheet(A, '2026-09'); expect(person(s, 'Asma')).toMatchObject({ locked: true, payRun: { status: 'SUBMITTED' } });
    await ok(call('POST', `${R}/${id}/decide`, OM, { approve: false, note: 'Check the absences' }));
    await ok(day(A, 'Asma', '2026-09-14', { status: 'PRESENT', timeIn: '09:00', timeOut: '17:00' }));
  });

  it('keeps every change in the audit log', async () => {
    const n = await sql<{ action: string }>`SELECT action FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'attendance.%' GROUP BY action ORDER BY action`.execute(adminDb);
    expect(n.rows.map((r) => r.action)).toEqual(['attendance.clear', 'attendance.clock_in', 'attendance.clock_out', 'attendance.device_code', 'attendance.import', 'attendance.mark', 'attendance.mark_all']);
  });
});
