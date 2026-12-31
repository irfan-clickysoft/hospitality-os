import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { AttendanceStatus, DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FinanceScope } from '../finance/scope.js';

type Trx = Transaction<DB>;
export const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
export const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
export const ANY = { anyScope: true } as const;

export const STATUSES = ['PRESENT', 'HALF_DAY', 'ABSENT', 'OFF', 'HOLIDAY', 'PAID_LEAVE', 'UNPAID_LEAVE'] as const;
/** The days someone came to work, which have times and overtime. */
const WORKED: ReadonlySet<string> = new Set(['PRESENT', 'HALF_DAY']);
/** What can be marked ahead: a weekly off, a public holiday, leave. Whether someone came or not is marked on the day or after it. */
const AHEAD: ReadonlySet<string> = new Set(['OFF', 'HOLIDAY', 'PAID_LEAVE', 'UNPAID_LEAVE']);
const AHEAD_DAYS = 60;
/** No shift read from the attendance machine runs longer than this from its first punch, so a night shift that ends after midnight is one day. */
const SHIFT_WINDOW = 20 * 60;
/** After someone has punched out, a gap this long means they went home: the next punch starts the next shift. */
const REST = 4 * 60;
/** A punch this soon after the one before is the same press again. */
const DOUBLE_PRESS = 5;

const realDate = (v: string) => { const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; };
export const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01').refine(realDate, 'That date does not exist');
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 09:00');
const DayIn = z.object({ status: z.enum(STATUSES), timeIn: time.nullish(), timeOut: time.nullish(), overtimeMinutes: z.number().int().min(0).max(960).nullish(), note: z.string().trim().max(200).nullish() }).strict();
const ClockIn = z.object({ employeeId: z.string().uuid(), action: z.enum(['IN', 'OUT']) }).strict();
const BulkIn = z.object({ date, status: z.enum(['PRESENT', 'OFF', 'HOLIDAY']) }).strict();
const DeviceIn = z.object({ text: z.string().min(1).max(900_000, 'The file is too large: load one month at a time') }).strict();
const CodeIn = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9-]{1,20}$/, 'Use the number the machine shows for this person').nullable() }).strict();
const SettingsIn = z.object({ workDayMinutes: z.number().int().min(60).max(960).nullable(), overtimePercent: z.number().int().min(50).max(400).nullable() }).strict();

export interface PayrollSettings { workDayMinutes: number | null; overtimePercent: number | null }
export async function payrollSettings(trx: Trx): Promise<PayrollSettings> {
  const s = await trx.selectFrom('payroll_setting').select(['work_day_minutes', 'overtime_percent']).executeTakeFirst();
  return { workDayMinutes: s?.work_day_minutes ?? null, overtimePercent: s?.overtime_percent ?? null };
}

const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
/** The minutes between a time in and a time out; a time out earlier than the time in is the next morning. */
export function workedMinutes(timeIn: string, timeOut: string): number { const d = mins(timeOut) - mins(timeIn); return d > 0 ? d : d + 24 * 60; }
/**
 * A day's overtime: the time beyond the normal working day, in whole quarters of an hour. None until the owner sets the working day. A break between
 * two shifts of the same day (read from the attendance machine) is not worked.
 */
export function overtimeOf(timeIn: string | null, timeOut: string | null, workDay: number | null, breakMinutes = 0): number {
  if (!timeIn || !timeOut || !workDay) return 0;
  const over = workedMinutes(timeIn, timeOut) - breakMinutes - workDay; return over > 0 ? Math.min(Math.floor(over / 15) * 15, 960) : 0;
}
/**
 * Pay counts every month as 30 days (as for joiners and leavers), so a month's days are weighed to make 30: each day counts once, except the last
 * day of the month, which counts for the days up to the 30th (three on 28 February) or for none (the 31st).
 */
export function payWeight(day: string): number {
  const len = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).getUTCDate();
  return Number(day.slice(8, 10)) === len ? 31 - len : 1;
}
/** Overtime pay: the hourly rate (the salary over 30 days of the working day) times the owner's rate, to the nearest whole unit. Nothing until both are set. */
export function overtimePay(salary: bigint, minutes: number, s: PayrollSettings, unit: bigint): bigint {
  if (minutes <= 0 || !s.workDayMinutes || !s.overtimePercent) return 0n;
  const by = 30n * BigInt(s.workDayMinutes) * 100n * unit;
  return ((salary * BigInt(minutes) * BigInt(s.overtimePercent) + by / 2n) / by) * unit;
}

export interface MonthTotals { present: number; half: number; absent: number; off: number; holiday: number; paidLeave: number; unpaidLeave: number; marked: number; overtimeMinutes: number; unpaidDays: number }
/**
 * What each person's attendance in a month comes to, counting only the days they worked here. Unpaid: days absent, unpaid leave, and half of each half
 * day, each weighed as pay counts the month (`payWeight`), so a month without a paid day leaves nothing to pay.
 */
export async function monthTotals(trx: Trx, ym: string, employeeIds?: string[]): Promise<Map<string, MonthTotals>> {
  if (employeeIds && !employeeIds.length) return new Map();
  const len = new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
  const w = sql`(CASE WHEN extract(day FROM a.work_date)::int = ${len} THEN ${31 - len} ELSE 1 END)`;
  const rows = await sql<{ e: string; present: number; half: number; absent: number; off: number; holiday: number; paid: number; unpaid: number; marked: number; ot: number; days: number }>`
    SELECT a.employee_id AS e, count(*) FILTER (WHERE a.status = 'PRESENT')::int AS present, count(*) FILTER (WHERE a.status = 'HALF_DAY')::int AS half,
      count(*) FILTER (WHERE a.status = 'ABSENT')::int AS absent, count(*) FILTER (WHERE a.status = 'OFF')::int AS off, count(*) FILTER (WHERE a.status = 'HOLIDAY')::int AS holiday,
      count(*) FILTER (WHERE a.status = 'PAID_LEAVE')::int AS paid, count(*) FILTER (WHERE a.status = 'UNPAID_LEAVE')::int AS unpaid, count(*)::int AS marked, coalesce(sum(a.overtime_minutes), 0)::int AS ot,
      coalesce(sum(CASE WHEN a.status IN ('ABSENT','UNPAID_LEAVE') THEN ${w} WHEN a.status = 'HALF_DAY' THEN ${w} / 2.0 ELSE 0 END), 0)::float8 AS days
    FROM attendance_day a JOIN payroll_employee e ON e.tenant_id = a.tenant_id AND e.id = a.employee_id
    WHERE a.work_date >= ${`${ym}-01`}::date AND a.work_date < (${`${ym}-01`}::date + interval '1 month') AND a.work_date >= e.joined_on AND (e.left_on IS NULL OR a.work_date <= e.left_on)
      ${employeeIds ? sql`AND a.employee_id IN (${sql.join(employeeIds)})` : sql``}
    GROUP BY a.employee_id`.execute(trx);
  return new Map(rows.rows.map((r) => [r.e, { present: r.present, half: r.half, absent: r.absent, off: r.off, holiday: r.holiday, paidLeave: r.paid, unpaidLeave: r.unpaid, marked: r.marked, overtimeMinutes: r.ot, unpaidDays: r.days }]));
}

/**
 * A person's attendance for a month cannot change once their monthly pay run for it is submitted or approved. Their pay run's row is locked for the
 * change, so a submission waits for it and then finds the pay run out of date. Returns the reason it is closed, or null.
 */
export async function closedBy(trx: Trx, employeeId: string, day: string, lock = true): Promise<string | null> {
  const r = (await sql<{ status: string; seq: number }>`SELECT r.status, r.seq FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
    WHERE l.employee_id = ${employeeId} AND l.month = date_trunc('month', ${day}::date)::date AND l.live AND l.kind = 'MONTHLY' ${lock ? sql`FOR SHARE OF r` : sql``}`.execute(trx)).rows[0];
  return r && (r.status === 'SUBMITTED' || r.status === 'APPROVED') ? `PR-${String(r.seq).padStart(4, '0')}` : null;
}
export const locked = (run: string) => err(409, 'ATTENDANCE_LOCKED', `This person's pay for that month is in pay run ${run}, which is submitted or approved, so their attendance for the month cannot change. If it is wrong, the pay run is sent back or reversed first.`);

export interface Person { id: string; seq: number; full_name: string; job_title: string; joined_on: string; left_on: string | null; device_code: string | null }
interface Row { employee_id: string; work_date: string; status: AttendanceStatus; time_in: string | null; time_out: string | null; overtime_minutes: number; overtime_set: boolean; break_minutes: number; source: 'DESK' | 'CLOCK' | 'DEVICE' | 'LEAVE'; note: string | null }
const hm = (t: string | null) => (t ? t.slice(0, 5) : null);
export const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
export const employed = (p: Pick<Person, 'joined_on' | 'left_on'>, d: string) => p.joined_on <= d && (!p.left_on || p.left_on >= d);

export const leaveNo = (seq: number) => `L-${String(seq).padStart(4, '0')}`;
/** A day that approved leave wrote is changed by cancelling the leave or ending it early, so the leave and the sheet never disagree. */
async function fromLeave(trx: Trx, employeeId: string, day: string) {
  const r = (await sql<{ seq: number }>`SELECT r.seq FROM attendance_day a JOIN leave_request r ON r.tenant_id = a.tenant_id AND r.id = a.leave_request_id WHERE a.employee_id = ${employeeId} AND a.work_date = ${day}::date`.execute(trx)).rows[0];
  return err(409, 'DAY_FROM_LEAVE', `This day is part of approved leave ${r ? leaveNo(r.seq) : ''}. To change it, cancel the leave or end it early.`);
}
/**
 * Once the owner has set a paid kind of leave, paid leave reaches the sheet only through an approved request, so every paid day is counted against a
 * balance. Switching the kind off stops new leave of it; it does not open the sheet to paid leave marked by hand.
 */
export async function paidLeaveByRequest(trx: Trx): Promise<boolean> { return !!(await trx.selectFrom('leave_type').select('id').where('paid', '=', true).limit(1).executeTakeFirst()); }
/** Leave and the attendance sheet change one at a time in a business, so a day marked by hand and leave approved over it cannot cross. */
export const leaveLock = (trx: Trx) => sql`SELECT pg_advisory_xact_lock(hashtext(${`leave:${currentTenant().tenantId}`}))`.execute(trx);

/** One punch read from an attendance machine's file: the person's number on the machine and the time, as the machine wrote it (the branch's own time). */
export interface Punch { code: string; at: string }     // at: 'YYYY-MM-DD HH:MM'
const STAMP = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$|^(\d{2})\/(\d{2})\/(\d{4})[ T](\d{2}):(\d{2})(?::\d{2})?$/;
/**
 * Reads the punches from a machine's export: one punch a line, the person's number first, then the date and time (2026-12-01 09:02 or 01/12/2026 09:02,
 * in one field or two), separated by tabs, commas or semicolons, as the common machines write them. Lines that are not a punch (a heading) are skipped.
 */
export function readPunches(text: string): { punches: Punch[]; skipped: number } {
  const punches: Punch[] = []; let skipped = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim(); if (!line) continue;
    const f = line.split(/[\t,;]+/).map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const code = f[0] && /^[A-Za-z0-9-]{1,20}$/.test(f[0]) ? f[0] : null; let at: string | null = null;
    for (let i = 1; i < f.length && !at; i++) {
      const m = STAMP.exec(f[i]!) ?? (f[i + 1] ? STAMP.exec(`${f[i]} ${f[i + 1]}`) : null); if (!m) continue;
      const [y, mo, d, h, mi] = m[1] ? [m[1], m[2], m[3], m[4], m[5]] : [m[8], m[7], m[6], m[9], m[10]];
      const day = `${y}-${mo}-${d}`; if (realDate(day) && Number(h) < 24 && Number(mi) < 60) at = `${day} ${h}:${mi}`;
    }
    if (code && at) punches.push({ code, at }); else skipped++;
  }
  return { punches, skipped };
}
const stampMinutes = (at: string) => Date.parse(`${at.slice(0, 10)}T${at.slice(11)}:00Z`) / 60_000;
const stampOf = (m: number) => new Date(m * 60_000).toISOString().slice(0, 16).replace('T', ' ');
/**
 * A person's punches as working days. The punches of a shift go in and out in turn. After an even number of punches (each in has its out), a gap of
 * four hours or more ends the shift: the person went home, and the next punch opens the next one. No shift runs past 20 hours from its first punch.
 * A second punch within five minutes of the one before is the same press again. The shifts that start on the same date are one working day (a split
 * shift): its time in is the first punch, its time out the last, and the time between an out and the next in is a break, which is not worked. A day
 * with an odd number of punches cannot be paired, so it runs from its first punch to its last, without a break.
 */
export function punchDays(ats: string[]): Array<{ date: string; timeIn: string; timeOut: string | null; breakMinutes: number }> {
  const shifts: number[][] = [];
  for (const m of [...new Set(ats.map(stampMinutes))].sort((a, b) => a - b)) {
    const s = shifts[shifts.length - 1]; const prev = s?.[s.length - 1];
    if (s && m - prev! < DOUBLE_PRESS) continue;
    if (s && m - s[0]! <= SHIFT_WINDOW && !(s.length % 2 === 0 && m - prev! >= REST)) s.push(m); else shifts.push([m]);
  }
  const days: Array<{ date: string; shifts: number[][] }> = [];
  for (const s of shifts) {
    const date = stampOf(s[0]!).slice(0, 10); const d = days[days.length - 1];
    if (d && d.date === date && s[s.length - 1]! - d.shifts[0]![0]! <= SHIFT_WINDOW) d.shifts.push(s); else days.push({ date, shifts: [s] });
  }
  return days.map(({ date: d, shifts: ss }) => {
    const all = ss.flat(); const first = all[0]!; const last = all[all.length - 1]!; const out = last > first ? stampOf(last).slice(11) : null;
    // in, out, in, out: the time between an out and the next in is a break. An odd number of punches cannot be paired: first to last, no break.
    const worked = all.length % 2 ? last - first : all.reduce((t, m, i) => (i % 2 ? t + m - all[i - 1]! : t), 0);
    return { date: d, timeIn: stampOf(first).slice(11), timeOut: out, breakMinutes: out ? last - first - worked : 0 };
  });
}

/**
 * Staff attendance: each employee's day at their branch, marked by a supervisor, clocked on the screen or read from the attendance machine's file. The
 * monthly pay run takes each person's unpaid days and overtime from it. Those who keep attendance see names and job titles, not pay.
 */
@Injectable()
export class AttendanceService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The branch's own date and time now. */
  private async now(trx: Trx, pid: string): Promise<{ date: string; time: string }> {
    const r = (await sql<{ d: string; t: string }>`SELECT to_char(now() AT TIME ZONE timezone, 'YYYY-MM-DD') AS d, to_char(now() AT TIME ZONE timezone, 'HH24:MI') AS t FROM property WHERE id = ${pid}`.execute(trx)).rows[0];
    if (!r) throw err(404, 'NOT_FOUND', 'No such branch'); return { date: r.d, time: r.t };
  }
  private async person(trx: Trx, pid: string, employeeId: string): Promise<Person> {
    const p = await trx.selectFrom('payroll_employee').select(['id', 'seq', 'full_name', 'job_title', sql<string>`joined_on::text`.as('joined_on'), sql<string | null>`left_on::text`.as('left_on'), 'device_code'])
      .where('id', '=', employeeId).where('property_id', '=', pid).executeTakeFirst();
    if (!p) throw err(404, 'NOT_FOUND', 'That person does not work at this branch'); return p;
  }
  private async row(trx: Trx, employeeId: string, day: string): Promise<Row | undefined> {
    return (await sql<Row>`SELECT employee_id, work_date::text, status, time_in::text, time_out::text, overtime_minutes, overtime_set, break_minutes, source, note FROM attendance_day WHERE employee_id = ${employeeId} AND work_date = ${day}::date`.execute(trx)).rows[0];
  }
  private async put(trx: Trx, pid: string, userId: string, e: Person, day: string, v: Omit<Row, 'employee_id' | 'work_date'>, before: Row | undefined, action: string) {
    const values = { property_id: pid, status: v.status, time_in: v.time_in, time_out: v.time_out, overtime_minutes: v.overtime_minutes, overtime_set: v.overtime_set, break_minutes: v.break_minutes, source: v.source as Exclude<Row['source'], 'LEAVE'>, note: v.note, marked_by: userId, marked_at: new Date() };
    await trx.insertInto('attendance_day').values({ tenant_id: currentTenant().tenantId, employee_id: e.id, work_date: day, ...values })
      .onConflict((oc) => oc.columns(['tenant_id', 'employee_id', 'work_date']).doUpdateSet(values)).execute();
    const shown = (x: Pick<Row, 'status' | 'time_in' | 'time_out' | 'overtime_minutes' | 'break_minutes'>) => ({ status: x.status, in: hm(x.time_in), out: hm(x.time_out), overtime: x.overtime_minutes, ...(x.break_minutes ? { break: x.break_minutes } : {}) });
    await this.audit.record(trx, { action, resourceType: 'attendance_day', resourceId: `${e.id}:${day}`, propertyId: pid, ...(before ? { before: shown(before) } : {}), after: { employee: `EMP-${String(e.seq).padStart(4, '0')}`, date: day, ...shown(v) } });
  }

  async month(pid: string, ym: string) {
    return this.tdb.tx(async (trx) => {
      const { date: today } = await this.now(trx, pid); const first = `${ym}-01`; const last = addDays(addDays(first, 32).slice(0, 8) + '01', -1);
      const people = (await sql<Person>`SELECT id, seq, full_name, job_title, joined_on::text, left_on::text, device_code FROM payroll_employee
        WHERE property_id = ${pid} AND joined_on <= ${last}::date AND (left_on IS NULL OR left_on >= ${first}::date) ORDER BY full_name, seq`.execute(trx)).rows;
      const ids = people.map((p) => p.id);
      const rows = ids.length ? (await sql<Row>`SELECT employee_id, work_date::text, status, time_in::text, time_out::text, overtime_minutes, overtime_set, break_minutes, source, note FROM attendance_day
        WHERE employee_id IN (${sql.join(ids)}) AND work_date BETWEEN ${first}::date AND ${last}::date`.execute(trx)).rows : [];
      const runs = ids.length ? (await sql<{ e: string; status: string; seq: number }>`SELECT l.employee_id AS e, r.status, r.seq FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
        WHERE l.month = ${first}::date AND l.live AND l.kind = 'MONTHLY' AND l.employee_id IN (${sql.join(ids)})`.execute(trx)).rows : [];
      const run = new Map(runs.map((r) => [r.e, r])); const settings = await payrollSettings(trx);
      const leaves = ids.length ? (await sql<{ e: string; d: string; seq: number; kind: string }>`SELECT a.employee_id AS e, a.work_date::text AS d, r.seq, t.name AS kind FROM attendance_day a
        JOIN leave_request r ON r.tenant_id = a.tenant_id AND r.id = a.leave_request_id JOIN leave_type t ON t.tenant_id = r.tenant_id AND t.id = r.leave_type_id
        WHERE a.employee_id IN (${sql.join(ids)}) AND a.work_date BETWEEN ${first}::date AND ${last}::date`.execute(trx)).rows : [];
      const leave = new Map(leaves.map((l) => [`${l.e}:${l.d}`, { number: leaveNo(l.seq), kind: l.kind }]));
      const days: string[] = []; for (let d = first; d <= last; d = addDays(d, 1)) days.push(d);
      return {
        month: ym, today, days, settings, leaveByRequest: await paidLeaveByRequest(trx),
        people: people.map((p) => {
          const mine = rows.filter((r) => r.employee_id === p.id && employed(p, r.work_date)); const n = (s: string) => mine.filter((r) => r.status === s).length;
          const unmarked = days.filter((d) => d <= today && employed(p, d) && !mine.some((r) => r.work_date === d)).length; const r = run.get(p.id);
          return {
            employeeId: p.id, number: `EMP-${String(p.seq).padStart(4, '0')}`, name: p.full_name, jobTitle: p.job_title, joinedOn: p.joined_on, leftOn: p.left_on, deviceCode: p.device_code,
            payRun: r ? { number: `PR-${String(r.seq).padStart(4, '0')}`, status: r.status } : null, locked: !!r && (r.status === 'SUBMITTED' || r.status === 'APPROVED'),
            days: Object.fromEntries(mine.map((x) => [x.work_date, { status: x.status, timeIn: hm(x.time_in), timeOut: hm(x.time_out), breakMinutes: x.break_minutes, overtimeMinutes: x.overtime_minutes, source: x.source, note: x.note, leave: leave.get(`${p.id}:${x.work_date}`) ?? null }])),
            totals: { present: n('PRESENT'), half: n('HALF_DAY'), absent: n('ABSENT'), off: n('OFF'), holiday: n('HOLIDAY'), paidLeave: n('PAID_LEAVE'), unpaidLeave: n('UNPAID_LEAVE'), unmarked,
              overtimeMinutes: mine.reduce((t, x) => t + x.overtime_minutes, 0),
              unpaidDays: mine.reduce((t, x) => t + (x.status === 'ABSENT' || x.status === 'UNPAID_LEAVE' ? payWeight(x.work_date) : x.status === 'HALF_DAY' ? payWeight(x.work_date) / 2 : 0), 0) },
          };
        }),
      };
    });
  }

  /** Marks one person's day, or corrects it. Overtime is worked out from the times unless it is given. */
  async mark(pid: string, userId: string, employeeId: string, day: string, i: z.infer<typeof DayIn>) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx);
      const e = await this.person(trx, pid, employeeId); const { date: today } = await this.now(trx, pid);
      if (!employed(e, day)) throw err(400, 'NOT_EMPLOYED_THEN', 'This person did not work here on that day');
      if (day > today && !AHEAD.has(i.status)) throw err(400, 'NOT_YET', 'Whether someone came to work is marked on the day or after it. Only a weekly off, a holiday or leave can be marked ahead.');
      if (day > addDays(today, AHEAD_DAYS)) throw err(400, 'TOO_FAR_AHEAD', `Days can be marked up to ${AHEAD_DAYS} days ahead`);
      const worked = WORKED.has(i.status);
      if (!worked && (i.timeIn || i.timeOut || i.overtimeMinutes)) throw err(400, 'NO_TIMES', 'Times and overtime are only for a day at work');
      if (i.timeOut && !i.timeIn) throw err(400, 'TIME_IN_FIRST', 'Give the time in as well');
      if (i.timeIn && i.timeOut && i.timeIn === i.timeOut) throw err(400, 'SAME_TIMES', 'The time out must differ from the time in');
      const run = await closedBy(trx, e.id, day); if (run) throw locked(run);
      const before = await this.row(trx, e.id, day); const s = await payrollSettings(trx);
      if (before?.source === 'LEAVE') throw await fromLeave(trx, e.id, day);
      if (i.status === 'PAID_LEAVE' && before?.status !== 'PAID_LEAVE' && (await paidLeaveByRequest(trx))) throw err(400, 'LEAVE_BY_REQUEST', 'Paid leave is asked for and approved on the Leave screen, so it counts against the person’s balance');
      // a day read from the machine with a break keeps it while its times stay as they were (a note added, say)
      const br = worked && i.timeOut && before?.break_minutes && hm(before.time_in) === i.timeIn && hm(before.time_out) === i.timeOut ? before.break_minutes : 0;
      const ot = worked ? (i.overtimeMinutes ?? overtimeOf(i.timeIn ?? null, i.timeOut ?? null, s.workDayMinutes, br)) : 0;
      await this.put(trx, pid, userId, e, day, { status: i.status, time_in: worked ? (i.timeIn ?? null) : null, time_out: worked ? (i.timeOut ?? null) : null, overtime_minutes: ot, overtime_set: worked && i.overtimeMinutes != null, break_minutes: br, source: 'DESK', note: i.note ?? null }, before, 'attendance.mark');
      return { status: i.status, overtimeMinutes: ot };
    });
  }

  async clear(pid: string, employeeId: string, day: string) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx);
      const e = await this.person(trx, pid, employeeId); const run = await closedBy(trx, e.id, day); if (run) throw locked(run);
      const before = await this.row(trx, e.id, day); if (!before) throw err(404, 'NOT_FOUND', 'That day is not marked');
      if (before.source === 'LEAVE') throw await fromLeave(trx, e.id, day);
      await trx.deleteFrom('attendance_day').where('employee_id', '=', e.id).where('work_date', '=', day).execute();
      await this.audit.record(trx, { action: 'attendance.clear', resourceType: 'attendance_day', resourceId: `${e.id}:${day}`, propertyId: pid, before: { status: before.status, in: hm(before.time_in), out: hm(before.time_out) } });
      return { cleared: true };
    });
  }

  /** Clocks someone in or out now, at the branch's time. Clocking out closes the shift they clocked in to, even if it started yesterday evening. */
  async clock(pid: string, userId: string, i: z.infer<typeof ClockIn>) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx);
      const e = await this.person(trx, pid, i.employeeId); const now = await this.now(trx, pid); const s = await payrollSettings(trx);
      if (i.action === 'IN') {
        if (!employed(e, now.date)) throw err(400, 'NOT_EMPLOYED_THEN', 'This person does not work here today');
        const before = await this.row(trx, e.id, now.date);
        if (before?.source === 'LEAVE') throw await fromLeave(trx, e.id, now.date);
        if (before?.time_in) throw err(409, 'ALREADY_CLOCKED_IN', before.time_out ? 'This person has already clocked in and out today. Correct the day on the sheet instead.' : 'This person is already clocked in');
        const run = await closedBy(trx, e.id, now.date); if (run) throw locked(run);
        await this.put(trx, pid, userId, e, now.date, { status: 'PRESENT', time_in: now.time, time_out: null, overtime_minutes: 0, overtime_set: false, break_minutes: 0, source: 'CLOCK', note: before?.note ?? null }, before, 'attendance.clock_in');
        return { date: now.date, timeIn: now.time, timeOut: null, overtimeMinutes: 0 };
      }
      const yesterday = addDays(now.date, -1);
      const open = (await sql<Row>`SELECT employee_id, work_date::text, status, time_in::text, time_out::text, overtime_minutes, overtime_set, break_minutes, source, note FROM attendance_day
        WHERE employee_id = ${e.id} AND time_in IS NOT NULL AND time_out IS NULL AND (work_date = ${now.date}::date OR (work_date = ${yesterday}::date AND time_in > ${now.time}::time))
        ORDER BY work_date DESC LIMIT 1`.execute(trx)).rows[0];
      if (!open) throw err(409, 'NOT_CLOCKED_IN', 'This person has not clocked in');
      if (hm(open.time_in) === now.time) throw err(409, 'SAME_TIMES', 'Wait a minute after clocking in before clocking out');
      const run = await closedBy(trx, e.id, open.work_date); if (run) throw locked(run);
      const ot = overtimeOf(open.time_in, now.time, s.workDayMinutes);
      await this.put(trx, pid, userId, e, open.work_date, { ...open, time_out: now.time, overtime_minutes: ot, overtime_set: false, break_minutes: 0, source: open.source === 'DESK' ? 'DESK' : 'CLOCK' }, open, 'attendance.clock_out');
      return { date: open.work_date, timeIn: hm(open.time_in), timeOut: now.time, overtimeMinutes: ot };
    });
  }

  /** Marks everyone at the branch who has nothing for the day yet: all present, a weekly off, or a public holiday. */
  async bulk(pid: string, userId: string, i: z.infer<typeof BulkIn>) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx);
      const { date: today } = await this.now(trx, pid);
      if (i.date > today && i.status === 'PRESENT') throw err(400, 'NOT_YET', 'Whether someone came to work is marked on the day or after it');
      if (i.date > addDays(today, AHEAD_DAYS)) throw err(400, 'TOO_FAR_AHEAD', `Days can be marked up to ${AHEAD_DAYS} days ahead`);
      const people = (await sql<Person>`SELECT e.id, e.seq, e.full_name, e.job_title, e.joined_on::text, e.left_on::text, e.device_code FROM payroll_employee e
        WHERE e.property_id = ${pid} AND e.joined_on <= ${i.date}::date AND (e.left_on IS NULL OR e.left_on >= ${i.date}::date)
          AND NOT EXISTS (SELECT 1 FROM attendance_day a WHERE a.tenant_id = e.tenant_id AND a.employee_id = e.id AND a.work_date = ${i.date}::date) ORDER BY e.seq`.execute(trx)).rows;
      let marked = 0; let closed = 0;
      for (const e of people) {
        if (await closedBy(trx, e.id, i.date)) { closed++; continue; }
        await trx.insertInto('attendance_day').values({ tenant_id: currentTenant().tenantId, employee_id: e.id, work_date: i.date, property_id: pid, status: i.status, source: 'DESK', marked_by: userId }).execute(); marked++;
      }
      await this.audit.record(trx, { action: 'attendance.mark_all', resourceType: 'attendance_day', resourceId: `${pid}:${i.date}`, propertyId: pid, after: { date: i.date, status: i.status, marked, locked: closed } });
      return { marked, locked: closed };
    });
  }

  async setCode(pid: string, employeeId: string, code: string | null) {
    return this.tdb.tx(async (trx) => {
      const e = await this.person(trx, pid, employeeId); const v = code ? code.toUpperCase() : null;
      if (v && (await trx.selectFrom('payroll_employee').select('id').where('property_id', '=', pid).where('device_code', '=', v).where('id', '!=', e.id).executeTakeFirst())) throw err(409, 'DEVICE_CODE_TAKEN', 'Someone else at this branch has that number on the machine');
      await trx.updateTable('payroll_employee').set({ device_code: v }).where('id', '=', e.id).execute();
      await this.audit.record(trx, { action: 'attendance.device_code', resourceType: 'payroll_employee', resourceId: e.id, propertyId: pid, before: { code: e.device_code }, after: { code: v } });
      return { deviceCode: v };
    });
  }

  /**
   * Loads the attendance machine's file. Each person's punches become working days (time in, time out and overtime). A day marked by hand or clocked on
   * the screen is kept as it is; so is a day in a month whose pay run is submitted. Loading the same file again changes nothing.
   */
  async importDevice(pid: string, userId: string, text: string) {
    const { punches, skipped } = readPunches(text);
    if (!punches.length) throw err(400, 'NO_PUNCHES', 'No punches found. Each line needs the person’s number on the machine, then the date and time.');
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx); const { date: today } = await this.now(trx, pid); const s = await payrollSettings(trx);
      const people = (await sql<Person>`SELECT id, seq, full_name, job_title, joined_on::text, left_on::text, device_code FROM payroll_employee WHERE property_id = ${pid} AND device_code IS NOT NULL`.execute(trx)).rows;
      const byCode = new Map(people.map((p) => [p.device_code!, p])); const unknown = new Set<string>(); const at = new Map<string, string[]>();
      for (const p of punches) { const e = byCode.get(p.code.toUpperCase()); if (!e) { unknown.add(p.code); continue; } at.set(e.id, [...(at.get(e.id) ?? []), p.at]); }
      let days = 0; let kept = 0; let closed = 0; let outside = 0;
      for (const [id, ats] of at) {
        const e = people.find((p) => p.id === id)!;
        for (const d of punchDays(ats)) {
          if (!employed(e, d.date) || d.date > today) { outside++; continue; }
          const before = await this.row(trx, e.id, d.date);
          if (before && before.source !== 'DEVICE') { kept++; continue; }
          if (await closedBy(trx, e.id, d.date)) { closed++; continue; }
          const v = { status: (before?.status === 'HALF_DAY' ? 'HALF_DAY' : 'PRESENT') as AttendanceStatus, time_in: d.timeIn, time_out: d.timeOut, overtime_minutes: overtimeOf(d.timeIn, d.timeOut, s.workDayMinutes, d.breakMinutes), overtime_set: false, break_minutes: d.breakMinutes, source: 'DEVICE' as const, note: before?.note ?? null };
          if (before && before.status === v.status && hm(before.time_in) === v.time_in && hm(before.time_out) === v.time_out && before.break_minutes === v.break_minutes && before.overtime_minutes === v.overtime_minutes && !before.overtime_set) continue;
          const values = { property_id: pid, ...v, marked_by: userId, marked_at: new Date() };
          await trx.insertInto('attendance_day').values({ tenant_id: currentTenant().tenantId, employee_id: e.id, work_date: d.date, ...values }).onConflict((oc) => oc.columns(['tenant_id', 'employee_id', 'work_date']).doUpdateSet(values)).execute();
          days++;
        }
      }
      const result = { punches: punches.length, skippedLines: skipped, people: at.size, days, keptByHand: kept, locked: closed, outsideEmployment: outside, unknownNumbers: [...unknown].sort().slice(0, 20), unknownCount: unknown.size };
      await this.audit.record(trx, { action: 'attendance.import', resourceType: 'attendance_day', resourceId: pid, propertyId: pid, after: result });
      return result;
    });
  }

  async settings() { return this.tdb.tx((trx) => payrollSettings(trx)); }
  async saveSettings(userId: string, i: z.infer<typeof SettingsIn>) {
    return this.tdb.tx(async (trx) => {
      const before = await payrollSettings(trx); const v = { work_day_minutes: i.workDayMinutes, overtime_percent: i.overtimePercent, updated_by: userId, updated_at: new Date() };
      await trx.insertInto('payroll_setting').values({ tenant_id: currentTenant().tenantId, ...v }).onConflict((oc) => oc.column('tenant_id').doUpdateSet(v)).execute();
      // the overtime nobody typed, worked out again from the times with the new working day, except in months whose pay run is submitted or approved
      const w = i.workDayMinutes;
      const changed = before.workDayMinutes === w ? 0 : Number((await sql`UPDATE attendance_day a SET overtime_minutes = ${w === null ? sql`0` : sql`LEAST(960, GREATEST(0, floor((extract(epoch FROM a.time_out - a.time_in) / 60 + CASE WHEN a.time_out > a.time_in THEN 0 ELSE 1440 END - a.break_minutes - ${w}) / 15) * 15))::int`}
        WHERE NOT a.overtime_set AND a.time_out IS NOT NULL AND NOT EXISTS (SELECT 1 FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
          WHERE l.tenant_id = a.tenant_id AND l.employee_id = a.employee_id AND l.month = date_trunc('month', a.work_date)::date AND l.live AND l.kind = 'MONTHLY' AND r.status IN ('SUBMITTED','APPROVED'))`.execute(trx)).numAffectedRows ?? 0n);
      await this.audit.record(trx, { action: 'payroll.settings', resourceType: 'payroll_setting', resourceId: currentTenant().tenantId, before, after: { ...i, daysWorkedOutAgain: changed } });
      return i;
    });
  }
}

@Controller('v1/properties/:propertyId/attendance')
export class AttendanceController {
  constructor(@Inject(AttendanceService) private readonly svc: AttendanceService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('attendance.view', P)
  month(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('month') m: unknown) { return this.svc.month(pid, parse(month, m)); }
  @Put('days/:employeeId/:date') @RequirePermission('attendance.mark', P)
  mark(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('employeeId', new ParseUUIDPipe()) e: string, @Param('date') d: string, @Body() b: unknown) { return this.svc.mark(pid, this.me(), e, parse(date, d), parse(DayIn, b)); }
  @Delete('days/:employeeId/:date') @RequirePermission('attendance.mark', P)
  clear(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('employeeId', new ParseUUIDPipe()) e: string, @Param('date') d: string) { return this.svc.clear(pid, e, parse(date, d)); }
  @Post('clock') @HttpCode(200) @RequirePermission('attendance.mark', P)
  clock(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.clock(pid, this.me(), parse(ClockIn, b)); }
  @Post('mark-all') @HttpCode(200) @RequirePermission('attendance.mark', P)
  bulk(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.bulk(pid, this.me(), parse(BulkIn, b)); }
  @Post('device') @HttpCode(200) @RequirePermission('attendance.mark', P)
  device(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.importDevice(pid, this.me(), parse(DeviceIn, b).text); }
  @Put('people/:employeeId/device-code') @RequirePermission('attendance.mark', P)
  code(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('employeeId', new ParseUUIDPipe()) e: string, @Body() b: unknown) { return this.svc.setCode(pid, e, parse(CodeIn, b).code); }
}

@Controller('v1/payroll/settings')
export class PayrollSettingsController {
  constructor(@Inject(AttendanceService) private readonly svc: AttendanceService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}
  @Get() @RequirePermission('payroll.view', ANY) get() { return this.svc.settings(); }
  // the overtime rules hold at every branch and saving them works out overtime again everywhere, so they are set by someone who approves payroll everywhere
  @Put() @RequirePermission('payroll.approve', ANY) async save(@Body() b: unknown) { const i = parse(SettingsIn, b); await this.scope.requireAll('payroll.approve', 'Setting the overtime rules'); return this.svc.saveSettings(currentTenant().actorId!, i); }
}
