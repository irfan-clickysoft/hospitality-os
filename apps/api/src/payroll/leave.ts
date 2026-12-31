import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { AttendanceStatus, DB, LeaveStatus, ReplacedDay } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { ANY, P, addDays, closedBy, date, employed, err, leaveLock, leaveNo, locked, type Person } from './attendance.js';
import { FinanceScope } from '../finance/scope.js';

type Trx = Transaction<DB>;
/** The longest one request may run, and how far ahead leave can be asked for. */
const MAX_DAYS = 92; const AHEAD_DAYS = 366;
/** Days already on the sheet that leave does not replace or count: a weekly off, a holiday, a day at work. */
const NOT_LEAVE: ReadonlySet<string> = new Set(['OFF', 'HOLIDAY', 'PRESENT', 'HALF_DAY']);

const TypeIn = z.object({ name: z.string().trim().min(1).max(40), paid: z.boolean(), daysPerYear: z.number().int().min(1).max(365).nullable(), active: z.boolean().optional() }).strict();
const RequestIn = z.object({ employeeId: z.string().uuid(), typeId: z.string().uuid(), from: date, to: date, reason: z.string().trim().max(200).nullish() }).strict();
const DecideIn = z.object({ approve: z.boolean(), note: z.string().trim().max(200).nullish() }).strict();
const CancelIn = z.object({ from: date.nullish() }).strict();
const year = z.string().regex(/^20\d{2}$/, 'Use a year like 2027');

/**
 * A person's days of a paid kind of leave in a calendar year: the kind's days, or, in the year they joined, the share for the months left in it
 * (the month they joined counts), in whole days. Nothing before they joined. Days not taken do not carry over.
 */
export function entitled(daysPerYear: number, joinedOn: string, y: number): number {
  const jy = Number(joinedOn.slice(0, 4)); if (jy > y) return 0; if (jy < y) return daysPerYear;
  return Math.floor((daysPerYear * (13 - Number(joinedOn.slice(5, 7)))) / 12);
}

interface Kind { id: string; name: string; paid: boolean; days_per_year: number | null; active: boolean }
interface Req { id: string; seq: number; employee_id: string; property_id: string; leave_type_id: string; from_date: string; to_date: string; reason: string | null; status: LeaveStatus; paid_days: number; unpaid_days: number; requested_by: string; decided_by: string | null; decision_note: string | null }
/** What a request comes to: the days it would write on the sheet, which of them are paid, and the pay run that closes any of them. */
interface Plan { days: string[]; paid: string[]; unpaid: string[]; lockedBy: string | null }
const REQ = sql`id, seq, employee_id, property_id, leave_type_id, from_date::text, to_date::text, reason, status, paid_days, unpaid_days, requested_by, decided_by, decision_note`;

/**
 * Staff leave. The owner sets the kinds of leave and the days of each a year. Leave is asked for at the person's branch and decided by someone other
 * than whoever entered it. Approving it writes its days on the attendance sheet: paid while the person's balance for that year lasts, unpaid beyond
 * it, which the pay run then takes off. A balance is not stored; it is the year's days less the paid leave days on the sheet.
 */
@Injectable()
export class LeaveService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async today(trx: Trx, pid: string): Promise<string> {
    const r = (await sql<{ d: string }>`SELECT to_char(now() AT TIME ZONE timezone, 'YYYY-MM-DD') AS d FROM property WHERE id = ${pid}`.execute(trx)).rows[0];
    if (!r) throw err(404, 'NOT_FOUND', 'No such branch'); return r.d;
  }
  private async kinds(trx: Trx): Promise<Kind[]> { return trx.selectFrom('leave_type').select(['id', 'name', 'paid', 'days_per_year', 'active']).orderBy('active', 'desc').orderBy('name').execute(); }
  private async person(trx: Trx, employeeId: string, pid?: string): Promise<Person> {
    const p = (await sql<Person>`SELECT id, seq, full_name, job_title, joined_on::text, left_on::text, device_code FROM payroll_employee WHERE id = ${employeeId} ${pid ? sql`AND property_id = ${pid}` : sql``}`.execute(trx)).rows[0];
    if (!p) throw err(404, 'NOT_FOUND', 'That person does not work at this branch'); return p;
  }
  /** The paid leave days already on the sheet, by person, kind and year. */
  private async taken(trx: Trx, ids: string[], from: string, to: string): Promise<Map<string, number>> {
    if (!ids.length) return new Map();
    const rows = (await sql<{ e: string; t: string; y: number; n: number }>`SELECT a.employee_id AS e, r.leave_type_id AS t, extract(year FROM a.work_date)::int AS y, count(*)::int AS n FROM attendance_day a
      JOIN leave_request r ON r.tenant_id = a.tenant_id AND r.id = a.leave_request_id WHERE a.status = 'PAID_LEAVE' AND a.employee_id IN (${sql.join(ids)}) AND a.work_date BETWEEN ${from}::date AND ${to}::date GROUP BY 1, 2, 3`.execute(trx)).rows;
    return new Map(rows.map((r) => [`${r.e}:${r.t}:${r.y}`, r.n]));
  }
  /** The days a request covers that would become leave: within the person's time here, and not already a weekly off, a holiday or a day at work. */
  private async plan(trx: Trx, e: Person, k: Kind, from: string, to: string, lock: boolean): Promise<Plan> {
    const have = new Map((await sql<{ d: string; status: string }>`SELECT work_date::text AS d, status FROM attendance_day WHERE employee_id = ${e.id} AND work_date BETWEEN ${from}::date AND ${to}::date`.execute(trx)).rows.map((r) => [r.d, r.status]));
    const days: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) if (employed(e, d) && !NOT_LEAVE.has(have.get(d) ?? '')) days.push(d);
    let lockedBy: string | null = null;
    for (const m of new Set(days.map((d) => d.slice(0, 7)))) { const run = await closedBy(trx, e.id, `${m}-01`, lock); if (run) { lockedBy = run; break; } }
    const paid: string[] = []; const unpaid: string[] = [];
    if (k.paid && days.length) {
      const taken = await this.taken(trx, [e.id], `${days[0]!.slice(0, 4)}-01-01`, `${days[days.length - 1]!.slice(0, 4)}-12-31`); const left = new Map<number, number>();
      for (const d of days) {
        const y = Number(d.slice(0, 4)); if (!left.has(y)) left.set(y, Math.max(0, entitled(k.days_per_year!, e.joined_on, y) - (taken.get(`${e.id}:${k.id}:${y}`) ?? 0)));
        if (left.get(y)! > 0) { paid.push(d); left.set(y, left.get(y)! - 1); } else unpaid.push(d);
      }
    } else unpaid.push(...days);
    return { days, paid, unpaid, lockedBy };
  }

  /** The year at a branch: each person's balance of every paid kind, and the requests of the year with everything still waiting. */
  async list(pid: string, y: string, me: string) {
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx, pid); const first = `${y}-01-01`; const last = `${y}-12-31`; const kinds = await this.kinds(trx);
      const people = (await sql<Person>`SELECT id, seq, full_name, job_title, joined_on::text, left_on::text, device_code FROM payroll_employee
        WHERE property_id = ${pid} AND joined_on <= ${last}::date AND (left_on IS NULL OR left_on >= ${first}::date) ORDER BY full_name, seq`.execute(trx)).rows;
      const taken = await this.taken(trx, people.map((p) => p.id), first, last);
      const reqs = (await sql<Req & { name: string; job: string; requested: string | null; decided: string | null; requested_at: Date; decided_at: Date | null }>`
        SELECT r.id, r.seq, r.employee_id, r.property_id, r.leave_type_id, r.from_date::text, r.to_date::text, r.reason, r.status, r.paid_days, r.unpaid_days, r.requested_by, r.decided_by, r.decision_note, r.requested_at, r.decided_at,
          e.full_name AS name, e.job_title AS job, a.full_name AS requested, b.full_name AS decided
        FROM leave_request r JOIN payroll_employee e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id LEFT JOIN staff_user a ON a.tenant_id = r.tenant_id AND a.id = r.requested_by LEFT JOIN staff_user b ON b.tenant_id = r.tenant_id AND b.id = r.decided_by
        WHERE r.property_id = ${pid} AND (r.status = 'REQUESTED' OR (r.from_date <= ${last}::date AND r.to_date >= ${first}::date)) ORDER BY (r.status = 'REQUESTED') DESC, r.from_date DESC, r.seq DESC LIMIT 300`.execute(trx)).rows;
      const kind = new Map(kinds.map((k) => [k.id, k])); const waiting = new Map<string, number>(); const out = [];
      for (const r of reqs) {
        const k = kind.get(r.leave_type_id)!; let would: Plan | null = null;
        if (r.status === 'REQUESTED') {
          would = await this.plan(trx, await this.person(trx, r.employee_id), k, r.from_date, r.to_date, false);
          const n = would.paid.filter((d) => d.startsWith(y)).length; waiting.set(`${r.employee_id}:${k.id}`, (waiting.get(`${r.employee_id}:${k.id}`) ?? 0) + n);
        }
        out.push({
          id: r.id, number: leaveNo(r.seq), employeeId: r.employee_id, name: r.name, jobTitle: r.job, typeId: k.id, type: k.name, paid: k.paid, from: r.from_date, to: r.to_date, reason: r.reason, status: r.status,
          paidDays: would ? would.paid.length : r.paid_days, unpaidDays: would ? would.unpaid.length : r.unpaid_days, lockedBy: would?.lockedBy ?? null,
          requestedBy: r.requested, requestedAt: r.requested_at.toISOString(), mine: r.requested_by === me, decidedBy: r.decided, decidedAt: r.decided_at?.toISOString() ?? null, note: r.decision_note,
        });
      }
      const yn = Number(y); const paidKinds = kinds.filter((k) => k.paid);
      return {
        year: y, today,
        types: kinds.map((k) => ({ id: k.id, name: k.name, paid: k.paid, daysPerYear: k.days_per_year, active: k.active })),
        people: people.map((p) => ({
          employeeId: p.id, number: `EMP-${String(p.seq).padStart(4, '0')}`, name: p.full_name, jobTitle: p.job_title, joinedOn: p.joined_on, leftOn: p.left_on,
          balances: paidKinds.map((k) => { const had = entitled(k.days_per_year!, p.joined_on, yn); const took = taken.get(`${p.id}:${k.id}:${yn}`) ?? 0; return { typeId: k.id, had, taken: took, left: Math.max(0, had - took), waiting: waiting.get(`${p.id}:${k.id}`) ?? 0 }; })
            .filter((b, i) => paidKinds[i]!.active || b.taken > 0),
        })),
        requests: out,
      };
    });
  }

  /** Asks for leave for someone at the branch. Whoever enters it cannot be the one who approves it. */
  async request(pid: string, userId: string, i: z.infer<typeof RequestIn>) {
    if (i.to < i.from) throw err(400, 'LEAVE_BAD_DATES', 'The last day of leave cannot be before the first');
    if (i.to > addDays(i.from, MAX_DAYS - 1)) throw err(400, 'LEAVE_TOO_LONG', `One request covers at most ${MAX_DAYS} days`);
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx); const e = await this.person(trx, i.employeeId, pid); const today = await this.today(trx, pid);
      const k = (await this.kinds(trx)).find((x) => x.id === i.typeId); if (!k) throw err(404, 'NOT_FOUND', 'No such kind of leave');
      if (!k.active) throw err(409, 'LEAVE_TYPE_OFF', 'This kind of leave is no longer offered');
      if (!employed(e, i.from) || !employed(e, i.to)) throw err(400, 'NOT_EMPLOYED_THEN', 'This person did not work here on that day');
      if (i.to > addDays(today, AHEAD_DAYS)) throw err(400, 'LEAVE_TOO_FAR_AHEAD', 'Leave can be asked for up to a year ahead');
      const other = (await sql<{ seq: number }>`SELECT seq FROM leave_request WHERE employee_id = ${e.id} AND status IN ('REQUESTED','APPROVED') AND from_date <= ${i.to}::date AND to_date >= ${i.from}::date ORDER BY seq LIMIT 1`.execute(trx)).rows[0];
      if (other) throw err(409, 'LEAVE_OVERLAP', `This person already has leave ${leaveNo(other.seq)} on some of these days`);
      const plan = await this.plan(trx, e, k, i.from, i.to, false);
      if (plan.lockedBy) throw locked(plan.lockedBy);
      if (!plan.days.length) throw err(400, 'NO_LEAVE_DAYS', 'Every one of these days is already a weekly off, a holiday or a day at work');
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM leave_request`.execute(trx)).rows[0]!.n;
      const r = await trx.insertInto('leave_request').values({ tenant_id: currentTenant().tenantId, seq, employee_id: e.id, property_id: pid, leave_type_id: k.id, from_date: i.from, to_date: i.to, reason: i.reason || null, requested_by: userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'leave.request', resourceType: 'leave_request', resourceId: r.id, propertyId: pid, after: { number: leaveNo(seq), employee: `EMP-${String(e.seq).padStart(4, '0')}`, kind: k.name, from: i.from, to: i.to, days: plan.days.length } });
      return { id: r.id, number: leaveNo(seq), paidDays: plan.paid.length, unpaidDays: plan.unpaid.length };
    });
  }

  private async load(trx: Trx, pid: string, id: string): Promise<Req> {
    const r = (await sql<Req>`SELECT ${REQ} FROM leave_request WHERE id = ${id} AND property_id = ${pid} FOR UPDATE`.execute(trx)).rows[0];
    if (!r) throw err(404, 'NOT_FOUND', 'No such leave request at this branch'); return r;
  }

  /** Approves leave, writing its days on the sheet, or refuses it with a note. Never by the person who entered it. */
  async decide(pid: string, userId: string, id: string, i: z.infer<typeof DecideIn>) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx); const r = await this.load(trx, pid, id);
      if (r.status !== 'REQUESTED') throw err(409, 'LEAVE_DECIDED', 'This request has already been decided or withdrawn');
      if (r.requested_by === userId) throw err(403, 'LEAVE_SELF_APPROVAL', 'Leave is approved by someone other than the person who entered it');
      const base = { decided_by: userId, decided_at: new Date(), decision_note: i.note || null };
      if (!i.approve) {
        if (!i.note) throw err(400, 'NOTE_REQUIRED', 'Say why the leave is refused');
        await trx.updateTable('leave_request').set({ status: 'REFUSED', ...base }).where('id', '=', r.id).execute();
        await this.audit.record(trx, { action: 'leave.refuse', resourceType: 'leave_request', resourceId: r.id, propertyId: pid, after: { number: leaveNo(r.seq), note: i.note } });
        return { status: 'REFUSED' as const, paidDays: 0, unpaidDays: 0 };
      }
      const e = await this.person(trx, r.employee_id); const k = (await this.kinds(trx)).find((x) => x.id === r.leave_type_id)!;
      const plan = await this.plan(trx, e, k, r.from_date, r.to_date, true);
      if (plan.lockedBy) throw locked(plan.lockedBy);
      if (!plan.days.length) throw err(409, 'NO_LEAVE_DAYS', 'Every one of these days is already a weekly off, a holiday or a day at work');
      const paid = new Set(plan.paid);
      // a day already marked by hand (absent, say) is kept with the leave day, to be put back if the leave is cancelled
      const prior = new Map((await sql<{ d: string; status: AttendanceStatus; source: 'DESK' | 'CLOCK' | 'DEVICE'; note: string | null; marked_by: string; marked_at: Date }>`
        SELECT work_date::text AS d, status, source, note, marked_by, marked_at FROM attendance_day WHERE employee_id = ${e.id} AND work_date IN (${sql.join(plan.days.map((d) => sql`${d}::date`))}) AND source <> 'LEAVE'`.execute(trx)).rows.map((x) => [x.d, x]));
      for (const d of plan.days) {
        const was = prior.get(d); const replaced: ReplacedDay | null = was ? { status: was.status, source: was.source, note: was.note, marked_by: was.marked_by, marked_at: was.marked_at.toISOString() } : null;
        const v = { property_id: r.property_id, status: paid.has(d) ? 'PAID_LEAVE' as const : 'UNPAID_LEAVE' as const, time_in: null, time_out: null, overtime_minutes: 0, overtime_set: false, break_minutes: 0, source: 'LEAVE' as const, note: null, marked_by: userId, marked_at: new Date(), leave_request_id: r.id, replaced: replaced ? JSON.stringify(replaced) : null };
        await trx.insertInto('attendance_day').values({ tenant_id: currentTenant().tenantId, employee_id: e.id, work_date: d, ...v }).onConflict((oc) => oc.columns(['tenant_id', 'employee_id', 'work_date']).doUpdateSet(v)).execute();
      }
      await trx.updateTable('leave_request').set({ status: 'APPROVED', paid_days: plan.paid.length, unpaid_days: plan.unpaid.length, ...base }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'leave.approve', resourceType: 'leave_request', resourceId: r.id, propertyId: pid, after: { number: leaveNo(r.seq), employee: `EMP-${String(e.seq).padStart(4, '0')}`, kind: k.name, from: r.from_date, to: r.to_date, paidDays: plan.paid.length, unpaidDays: plan.unpaid.length, ...(prior.size ? { replaced: [...prior.values()].map((x) => ({ date: x.d, status: x.status })) } : {}) } });
      return { status: 'APPROVED' as const, paidDays: plan.paid.length, unpaidDays: plan.unpaid.length };
    });
  }

  /** Takes back a request nobody has decided yet: only whoever entered it. Anyone else who decides leave refuses it, with a reason. */
  async withdraw(pid: string, userId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.load(trx, pid, id); if (r.status !== 'REQUESTED') throw err(409, 'LEAVE_DECIDED', 'This request has already been decided or withdrawn');
      if (r.requested_by !== userId) throw err(403, 'NOT_YOUR_REQUEST', 'Only the person who entered this request can withdraw it. To turn it down, refuse it and say why.');
      await trx.updateTable('leave_request').set({ status: 'CANCELLED', closed_by: userId, closed_at: new Date() }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'leave.withdraw', resourceType: 'leave_request', resourceId: r.id, propertyId: pid, after: { number: leaveNo(r.seq) } });
      return { status: 'CANCELLED' as const };
    });
  }

  /**
   * Cancels approved leave, or ends it early from the day the person came back: those days leave the sheet and the paid ones return to the balance.
   * Not for days in a month whose pay run is submitted or approved.
   */
  async cancel(pid: string, userId: string, id: string, from: string | null) {
    return this.tdb.tx(async (trx) => {
      await leaveLock(trx); const r = await this.load(trx, pid, id);
      if (r.status !== 'APPROVED') throw err(409, 'LEAVE_NOT_APPROVED', 'Only approved leave can be cancelled or ended early');
      const whole = !from || from <= r.from_date;
      if (from && from > r.to_date) throw err(400, 'LEAVE_BAD_DATES', 'That day is after the leave ends');
      const gone = (await sql<{ d: string; status: AttendanceStatus; replaced: ReplacedDay | null }>`SELECT work_date::text AS d, status, replaced FROM attendance_day WHERE leave_request_id = ${r.id} ${whole ? sql`` : sql`AND work_date >= ${from}::date`} ORDER BY work_date`.execute(trx)).rows;
      for (const m of new Set(gone.map((x) => x.d.slice(0, 7)))) { const run = await closedBy(trx, r.employee_id, `${m}-01`); if (run) throw locked(run); }
      // a day that was marked by hand before the leave covered it is marked so again; the rest leave the sheet
      const back = gone.filter((x) => x.replaced); const drop = gone.filter((x) => !x.replaced).map((x) => x.d);
      for (const x of back) {
        const w = x.replaced!;
        await trx.updateTable('attendance_day').set({ status: w.status, source: w.source, note: w.note, marked_by: w.marked_by, marked_at: w.marked_at, leave_request_id: null, replaced: null, time_in: null, time_out: null, overtime_minutes: 0, overtime_set: false, break_minutes: 0 })
          .where('employee_id', '=', r.employee_id).where('work_date', '=', x.d).execute();
      }
      if (drop.length) await trx.deleteFrom('attendance_day').where('leave_request_id', '=', r.id).where('work_date', 'in', drop).execute();
      const kept = (await sql<{ paid: number; unpaid: number }>`SELECT count(*) FILTER (WHERE status = 'PAID_LEAVE')::int AS paid, count(*) FILTER (WHERE status = 'UNPAID_LEAVE')::int AS unpaid FROM attendance_day WHERE leave_request_id = ${r.id}`.execute(trx)).rows[0]!;
      const ended = !whole && kept.paid + kept.unpaid > 0;     // nothing left of it: it is cancelled
      await trx.updateTable('leave_request').set({ status: ended ? 'APPROVED' : 'CANCELLED', ...(ended ? { to_date: addDays(from!, -1) } : {}), paid_days: kept.paid, unpaid_days: kept.unpaid, closed_by: userId, closed_at: new Date() }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: ended ? 'leave.end_early' : 'leave.cancel', resourceType: 'leave_request', resourceId: r.id, propertyId: pid, before: { to: r.to_date, paidDays: r.paid_days, unpaidDays: r.unpaid_days }, after: { number: leaveNo(r.seq), ...(ended ? { to: addDays(from!, -1) } : {}), daysRemoved: gone.length, paidDays: kept.paid, unpaidDays: kept.unpaid, ...(back.length ? { markedAgain: back.map((x) => ({ date: x.d, status: x.replaced!.status })) } : {}) } });
      // the paid days given back go to this person's later leave of the same kind that ran past the balance
      const years = [...new Set(gone.filter((x) => x.status === 'PAID_LEAVE').map((x) => Number(x.d.slice(0, 4))))];
      const repaid = await this.repay(trx, pid, r.employee_id, r.leave_type_id, years);
      return { status: ended ? 'APPROVED' as const : 'CANCELLED' as const, daysRemoved: gone.length, paidDays: kept.paid, unpaidDays: kept.unpaid, markedAgain: back.length, repaid };
    });
  }

  /**
   * Paid days given back to a balance (leave cancelled or ended early) are paid on the person's approved leave of the same kind that ran past the
   * balance that year, earliest day first, except in a month whose pay run is submitted or approved. Each request changed is in the audit log.
   */
  private async repay(trx: Trx, pid: string, employeeId: string, kindId: string, years: number[]): Promise<Array<{ number: string; days: number }>> {
    const k = (await this.kinds(trx)).find((x) => x.id === kindId); if (!k?.paid || !years.length) return [];
    const e = await this.person(trx, employeeId); const done = new Map<string, { seq: number; dates: string[] }>();
    for (const y of years.sort()) {
      const taken = (await this.taken(trx, [e.id], `${y}-01-01`, `${y}-12-31`)).get(`${e.id}:${k.id}:${y}`) ?? 0;
      let left = entitled(k.days_per_year!, e.joined_on, y) - taken; if (left <= 0) continue;
      const days = (await sql<{ d: string; r: string; seq: number }>`SELECT a.work_date::text AS d, r.id AS r, r.seq FROM attendance_day a JOIN leave_request r ON r.tenant_id = a.tenant_id AND r.id = a.leave_request_id
        WHERE a.employee_id = ${e.id} AND a.status = 'UNPAID_LEAVE' AND r.leave_type_id = ${k.id} AND r.status = 'APPROVED' AND a.work_date BETWEEN ${`${y}-01-01`}::date AND ${`${y}-12-31`}::date ORDER BY a.work_date`.execute(trx)).rows;
      const closed = new Map<string, boolean>();
      for (const x of days) {
        if (left <= 0) break; const m = x.d.slice(0, 7);
        if (!closed.has(m)) closed.set(m, !!(await closedBy(trx, e.id, `${m}-01`)));
        if (closed.get(m)) continue;
        await trx.updateTable('attendance_day').set({ status: 'PAID_LEAVE' }).where('employee_id', '=', e.id).where('work_date', '=', x.d).execute(); left--;
        const c = done.get(x.r) ?? { seq: x.seq, dates: [] }; c.dates.push(x.d); done.set(x.r, c);
      }
    }
    const out = [];
    for (const [rid, c] of done) {
      await sql`UPDATE leave_request SET paid_days = paid_days + ${c.dates.length}, unpaid_days = unpaid_days - ${c.dates.length} WHERE id = ${rid}`.execute(trx);
      await this.audit.record(trx, { action: 'leave.repaid', resourceType: 'leave_request', resourceId: rid, propertyId: pid, after: { number: leaveNo(c.seq), employee: `EMP-${String(e.seq).padStart(4, '0')}`, kind: k.name, nowPaid: c.dates } });
      out.push({ number: leaveNo(c.seq), days: c.dates.length });
    }
    return out;
  }

  async types() { return this.tdb.tx(async (trx) => (await this.kinds(trx)).map((k) => ({ id: k.id, name: k.name, paid: k.paid, daysPerYear: k.days_per_year, active: k.active }))); }
  /** Adds a kind of leave or changes one. A paid kind has its days a year; whether a kind is paid cannot change once leave of it has been asked for. */
  async saveType(userId: string, id: string | null, i: z.infer<typeof TypeIn>) {
    if (i.paid !== (i.daysPerYear !== null)) throw err(400, 'LEAVE_DAYS_NEEDED', i.paid ? 'A paid kind of leave needs its days a year' : 'An unpaid kind of leave has no days a year');
    return this.tdb.tx(async (trx) => {
      const before = id ? await trx.selectFrom('leave_type').select(['id', 'name', 'paid', 'days_per_year', 'active']).where('id', '=', id).executeTakeFirst() : undefined;
      if (id && !before) throw err(404, 'NOT_FOUND', 'No such kind of leave');
      const same = await sql<{ id: string }>`SELECT id FROM leave_type WHERE lower(btrim(name)) = lower(${i.name}) ${id ? sql`AND id <> ${id}` : sql``}`.execute(trx);
      if (same.rows.length) throw err(409, 'LEAVE_TYPE_EXISTS', 'There is already a kind of leave with that name');
      if (before && before.paid !== i.paid && (await trx.selectFrom('leave_request').select('id').where('leave_type_id', '=', before.id).limit(1).executeTakeFirst())) throw err(409, 'LEAVE_TYPE_USED', 'Leave of this kind has been asked for, so it stays paid or unpaid as it is. Add another kind instead.');
      const v = { name: i.name, paid: i.paid, days_per_year: i.daysPerYear, active: i.active ?? before?.active ?? true };
      const saved = before ? (await trx.updateTable('leave_type').set({ ...v, updated_by: userId, updated_at: new Date() }).where('id', '=', before.id).returning('id').executeTakeFirstOrThrow()).id
        : (await trx.insertInto('leave_type').values({ tenant_id: currentTenant().tenantId, ...v, created_by: userId }).returning('id').executeTakeFirstOrThrow()).id;
      await this.audit.record(trx, { action: 'leave.type', resourceType: 'leave_type', resourceId: saved, ...(before ? { before: { name: before.name, paid: before.paid, daysPerYear: before.days_per_year, active: before.active } } : {}), after: { name: v.name, paid: v.paid, daysPerYear: v.days_per_year, active: v.active } });
      return { id: saved, name: v.name, paid: v.paid, daysPerYear: v.days_per_year, active: v.active };
    });
  }
}

@Controller('v1/properties/:propertyId/leave')
export class LeaveController {
  constructor(@Inject(LeaveService) private readonly svc: LeaveService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('attendance.view', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('year') y: unknown) { return this.svc.list(pid, parse(year, y), this.me()); }
  @Post('requests') @RequirePermission('leave.request', P)
  request(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.request(pid, this.me(), parse(RequestIn, b)); }
  @Post('requests/:id/decide') @HttpCode(200) @RequirePermission('leave.approve', P)
  decide(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.decide(pid, this.me(), id, parse(DecideIn, b)); }
  @Post('requests/:id/withdraw') @HttpCode(200) @RequirePermission('leave.request', P)
  withdraw(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.withdraw(pid, this.me(), id); }
  @Post('requests/:id/cancel') @HttpCode(200) @RequirePermission('leave.approve', P)
  cancel(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.cancel(pid, this.me(), id, parse(CancelIn, b ?? {}).from ?? null); }
}

/** The business's kinds of leave: seen by whoever keeps attendance, set by whoever approves payroll (the owner). */
@Controller('v1/leave/types')
export class LeaveTypesController {
  constructor(@Inject(LeaveService) private readonly svc: LeaveService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}
  @Get() @RequirePermission('attendance.view', ANY) list() { return this.svc.types(); }
  // the kinds of leave hold at every branch, so they are set by someone who approves payroll everywhere
  @Post() @RequirePermission('payroll.approve', ANY) async add(@Body() b: unknown) { const i = parse(TypeIn, b); await this.scope.requireAll('payroll.approve', 'Setting the kinds of leave'); return this.svc.saveType(currentTenant().actorId!, null, i); }
  @Put(':id') @RequirePermission('payroll.approve', ANY) async change(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { const i = parse(TypeIn, b); await this.scope.requireAll('payroll.approve', 'Setting the kinds of leave'); return this.svc.saveType(currentTenant().actorId!, id, i); }
}
