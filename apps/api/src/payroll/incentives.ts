import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FinanceService } from '../finance/finance.js';
import { FinanceScope, type Scope } from '../finance/scope.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { payrollLock } from './advances.js';
import { monthTotals } from './attendance.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');
const amount = z.string().trim().regex(/^\d{1,11}(\.\d{1,2})?$/, 'Use an amount like 5000');
const MEASURES = ['UPSELL', 'CLEANING', 'GUEST_SCORE', 'SALES', 'ATTENDANCE'] as const;
const CLEANS = ['CHECKOUT_CLEAN', 'STAYOVER', 'ARRIVAL_PREP', 'DEEP_CLEAN', 'ON_DEMAND'] as const;
export type Measure = (typeof MEASURES)[number];
export type Pays = 'PERCENT' | 'EACH' | 'FIXED';
/** What a measure is counted in: money, a number of rooms or upsells, a score out of five, or days missed. */
export type Unit = 'MONEY' | 'COUNT' | 'SCORE' | 'DAYS';
export const unitOf = (m: Measure, pays: Pays): Unit => (m === 'SALES' ? 'MONEY' : m === 'UPSELL' ? (pays === 'EACH' ? 'COUNT' : 'MONEY') : m === 'CLEANING' ? 'COUNT' : m === 'GUEST_SCORE' ? 'SCORE' : 'DAYS');

const RuleIn = z.object({
  name: z.string().trim().min(3).max(80), measure: z.enum(MEASURES), branchId: uuid.nullish(), jobTitles: z.array(z.string().trim().min(2).max(80)).max(30).default([]),
  pays: z.enum(['PERCENT', 'EACH', 'FIXED']), percent: z.string().trim().regex(/^\d{1,3}(\.\d{1,2})?$/, 'Use a percentage like 2.5').nullish(), amount: amount.nullish(), target: amount.nullish(), aboveOnly: z.boolean().default(false), cap: amount.nullish(),
  cleanMinutes: z.number().int().min(1).max(600).nullish(), cleanTypes: z.array(z.enum(CLEANS)).max(5).default([]), passedOnly: z.boolean().default(false),
  score: z.enum(['OVERALL', 'CLEANLINESS', 'STAFF']).nullish(), minCount: z.number().int().min(1).max(1000).nullish(), fromMonth: month, replaces: uuid.nullish(),
}).strict();
type RuleInput = z.infer<typeof RuleIn>;
const EndIn = z.object({ lastMonth: month }).strict();
const SendIn = z.object({ month, branchId: uuid, payMonth: month }).strict();
const MonthQ = z.object({ month, branchId: uuid.optional() }).strict();
const Decide = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }).strict();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
export const addMonths = (m: string, n: number) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1)).toISOString().slice(0, 7);

/** What one rule pays for what was reached, to the nearest whole unit of the currency. Money and its target are in minor units. */
export function pay(r: { measure: Measure; pays: Pays; percentBp: number | null; amount: bigint | null; target: number | null; aboveOnly: boolean; cap: bigint | null }, value: number, unit: bigint): { reached: boolean; amount: bigint } {
  const reached = r.target === null ? value > 0 : r.measure === 'ATTENDANCE' ? value <= r.target : value >= r.target;
  if (!reached) return { reached, amount: 0n };
  const counts = BigInt(Math.round(r.aboveOnly ? value - r.target! : value)); const by = 10_000n * unit;
  const a = r.pays === 'FIXED' ? r.amount! : r.pays === 'EACH' ? counts * r.amount! : ((counts * BigInt(r.percentBp!) + by / 2n) / by) * unit;
  return { reached, amount: r.cap !== null && a > r.cap ? r.cap : a };
}

/** The approved incentives each person gets in the pay run of a month. */
export async function incentivesFor(trx: Trx, ym: string, employeeIds: string[]): Promise<Map<string, bigint>> {
  if (!employeeIds.length) return new Map();
  const rows = await sql<{ e: string; n: string }>`SELECT l.employee_id AS e, sum(l.amount_minor)::text AS n FROM incentive_line l JOIN incentive_statement s ON s.tenant_id = l.tenant_id AND s.id = l.statement_id
    WHERE s.status = 'APPROVED' AND l.live AND s.pay_month = ${`${ym}-01`}::date AND l.employee_id IN (${sql.join(employeeIds)}) GROUP BY 1 HAVING sum(l.amount_minor) > 0`.execute(trx);
  return new Map(rows.rows.map((r) => [r.e, BigInt(r.n)]));
}

interface RuleRow { id: string; name: string; measure: Measure; property_id: string | null; job_titles: string[]; pays: Pays; percent_bp: number | null; amount_minor: string | null; target: string | null; above_only: boolean; cap_minor: string | null; clean_minutes: number | null; clean_types: string[]; passed_only: boolean; score: 'OVERALL' | 'CLEANLINESS' | 'STAFF' | null; min_count: number | null; from_month: string; to_month: string | null }
interface Person { id: string; seq: number; name: string; job: string; user_id: string | null; login: string | null; joined_on: string; left_on: string | null }
type Why = 'NO_LOGIN' | 'PART_MONTH' | 'NOT_MARKED' | 'FEW_ANSWERS' | null;
interface Line { employeeId: string; ruleId: string; value: number | null; outOf: number; reached: boolean; reason: Why; amount: bigint }
interface Statement { id: string; property_id: string; month: string; pay_month: string; currency: string; status: string; submitted_by: string }
interface Branch { id: string; name: string; currency: string; timezone: string; business_date: string }

const ruleCols = sql`r.id, r.name, r.measure, r.property_id, r.job_titles, r.pays, r.percent_bp, r.amount_minor::text, r.target::text, r.above_only, r.cap_minor::text, r.clean_minutes, r.clean_types, r.passed_only, r.score, r.min_count, to_char(r.from_month, 'YYYY-MM') AS from_month, to_char(r.to_month, 'YYYY-MM') AS to_month`;

/**
 * Staff targets and incentives. The owner sets rules on what Stay360 already keeps; nobody types what a person reached. During a month the figures run;
 * once it is over, whoever prepares payroll sends the branch's statement, which is kept as it was. Someone else approves it, and the pay run of the
 * chosen month takes each person's sum as their sales bonus. A statement is never edited: it is sent back or reversed and a new one is sent.
 */
@Injectable()
export class IncentivesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}

  private dec(v: string | bigint, cur: string) { return Money.ofMinor(BigInt(v), cur.trim()).toDecimalString(); }
  private show(v: number | string | null, unit: Unit, cur: string): string | null { return v === null ? null : unit === 'MONEY' ? this.dec(BigInt(Math.round(Number(v))), cur) : String(Number(v)); }

  // ───────────── the rules ─────────────
  async rules() {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency.trim();
      const rows = (await sql<RuleRow & { branch: string | null; used: string | null }>`SELECT ${ruleCols}, p.name AS branch, (SELECT to_char(max(l.month), 'YYYY-MM') FROM incentive_line l WHERE l.tenant_id = r.tenant_id AND l.rule_id = r.id AND l.live) AS used
        FROM incentive_rule r LEFT JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id WHERE r.to_month IS NULL OR r.to_month >= r.from_month ORDER BY r.to_month IS NOT NULL, r.name, r.from_month`.execute(trx)).rows;
      const jobs = (await sql<{ j: string }>`SELECT DISTINCT ON (lower(btrim(job_title))) btrim(job_title) AS j FROM payroll_employee WHERE left_on IS NULL ORDER BY lower(btrim(job_title)), job_title`.execute(trx)).rows.map((x) => x.j);
      return { currency: cur, jobs, items: rows.filter((r) => r.property_id === null || this.scope.allows(sc, r.property_id)).map((r) => ({ ...this.ruleView(r, cur), branchId: r.property_id, branch: r.branch, usedUpTo: r.used })) };
    });
  }
  private ruleView(r: RuleRow, cur: string) {
    const unit = unitOf(r.measure, r.pays);
    return { id: r.id, name: r.name, measure: r.measure, pays: r.pays, unit, jobTitles: r.job_titles, percent: r.percent_bp === null ? null : String(r.percent_bp / 100), amount: r.amount_minor === null ? null : this.dec(r.amount_minor, cur), target: this.show(r.target, unit, cur), aboveOnly: r.above_only,
      cap: r.cap_minor === null ? null : this.dec(r.cap_minor, cur), cleanMinutes: r.clean_minutes, cleanTypes: r.clean_types, passedOnly: r.passed_only, score: r.score, minCount: r.min_count, fromMonth: r.from_month, toMonth: r.to_month };
  }

  /** A new rule, or one that takes the place of another from a month on. What a rule says never changes, so past statements keep their meaning. */
  async addRule(userId: string, i: RuleInput) {
    const may = async (b: string | null) => (b ? this.scope.assert('payroll.approve', [b]) : this.scope.requireAll('payroll.approve', 'A rule for every branch'));
    await may(i.branchId ?? null);
    const bad = (m: string) => err(400, 'INCENTIVE_RULE_INVALID', m); const { measure: m, pays } = i;
    if (pays === 'PERCENT' ? !(m === 'UPSELL' || m === 'SALES') : pays === 'EACH' ? !(m === 'UPSELL' || m === 'CLEANING') : false) throw bad('This measure cannot pay that way');
    if (pays === 'PERCENT' ? !i.percent || i.amount : !i.amount || i.percent) throw bad(pays === 'PERCENT' ? 'Give the percentage' : 'Give the amount');
    if (i.target == null && (pays === 'FIXED' || i.aboveOnly)) throw bad('Give the target');
    if (i.aboveOnly && pays === 'FIXED') throw bad('One amount for reaching the target cannot count only what is above it');
    if (m === 'CLEANING' ? !i.cleanMinutes || !i.cleanTypes.length : i.cleanMinutes != null || i.cleanTypes.length || i.passedOnly) throw bad('Give the minutes a clean may take, and which cleans count, for a cleaning rule only');
    if (m === 'GUEST_SCORE' ? !i.score || !i.minCount : i.score || i.minCount != null) throw bad('Give which score counts and the fewest answers, for a guest score rule only');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx);
      const cur = (await this.fin.settings(trx)).base_currency; const unit = unitOf(m, pays); const t = i.target == null ? null : unit === 'MONEY' ? Number(Money.parse(i.target, cur).minor) : Number(i.target);
      if (t !== null) {
        if (m !== 'ATTENDANCE' && t <= 0) throw bad('The target must be more than zero');
        if (unit === 'COUNT' && !Number.isInteger(t)) throw bad('Use a whole number for the target');
        if (unit === 'SCORE' && (t < 1 || t > 5)) throw bad('A score is between 1 and 5');
        if (unit === 'DAYS' && (t > 31 || !Number.isInteger(t * 2))) throw bad('Use days missed, in half days');
      }
      const percent = i.percent ? Math.round(Number(i.percent) * 100) : null; const money = (v: string | null | undefined, what: string) => { if (v == null) return null; const x = Money.parse(v, cur).minor; if (x <= 0n) throw bad(`${what} must be more than zero`); return x.toString(); };
      if (percent !== null && (percent < 1 || percent > 10_000)) throw bad('Use a percentage between 0.01 and 100');
      if (i.branchId && !(await trx.selectFrom('property').select('id').where('id', '=', i.branchId).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      if (i.replaces) { const old = await this.rule(trx, i.replaces); await may(old.property_id); await this.stop(trx, userId, old, addMonths(i.fromMonth, -1)); }
      const jobs = [...new Map(i.jobTitles.map((j) => [j.toLowerCase(), j])).values()];
      const r = await trx.insertInto('incentive_rule').values({ tenant_id: currentTenant().tenantId, name: i.name, measure: m, property_id: i.branchId ?? null, job_titles: sql`${jobs}::text[]` as never, pays, percent_bp: percent, amount_minor: money(i.amount, 'The amount'), target: t === null ? null : String(t), above_only: i.aboveOnly,
        cap_minor: money(i.cap, 'The most'), clean_minutes: i.cleanMinutes ?? null, clean_types: sql`${[...new Set(i.cleanTypes)]}::text[]` as never, passed_only: i.passedOnly, score: i.score ?? null, min_count: i.minCount ?? null, from_month: `${i.fromMonth}-01`, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'payroll.incentive.rule_add', resourceType: 'incentive_rule', resourceId: r.id, ...(i.branchId ? { propertyId: i.branchId } : {}), after: { name: i.name, measure: m, fromMonth: i.fromMonth, ...(i.replaces ? { replaces: i.replaces } : {}) } });
      return { id: r.id };
    });
  }
  /** A rule stops after a month; the month before it starts means it never counts. */
  async endRule(userId: string, id: string, last: string) {
    const sc = await this.scope.of('payroll.approve');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const r = await this.rule(trx, id); if (!this.scope.allows(sc, r.property_id)) throw err(403, 'BRANCH_NOT_ALLOWED', 'You do not have this permission for that branch.');
      await this.stop(trx, userId, r, last); return { toMonth: last };
    });
  }
  private async rule(trx: Trx, id: string) {
    const r = (await sql<RuleRow>`SELECT ${ruleCols} FROM incentive_rule r WHERE r.id = ${id} FOR UPDATE`.execute(trx)).rows[0]; if (!r) throw err(404, 'NOT_FOUND', 'No such rule'); return r;
  }
  private async stop(trx: Trx, userId: string, r: RuleRow, last: string) {
    if (last < addMonths(r.from_month, -1)) throw err(400, 'INCENTIVE_RULE_INVALID', `This rule starts in ${r.from_month}`);
    if (r.to_month && r.to_month <= last) throw err(409, 'INCENTIVE_RULE_ENDED', `This rule already ends after ${r.to_month}`);
    const used = (await sql<{ m: string | null }>`SELECT to_char(max(month), 'YYYY-MM') AS m FROM incentive_line WHERE rule_id = ${r.id} AND live`.execute(trx)).rows[0]!.m;
    if (used && used > last) throw err(409, 'INCENTIVE_RULE_USED', `This rule is in a statement for ${used} that is sent or approved. Send that back or reverse it first, or end the rule after that month.`);
    await trx.updateTable('incentive_rule').set({ to_month: `${last}-01`, ended_by: userId }).where('id', '=', r.id).execute();
    await this.audit.record(trx, { action: 'payroll.incentive.rule_end', resourceType: 'incentive_rule', resourceId: r.id, ...(r.property_id ? { propertyId: r.property_id } : {}), after: { name: r.name, lastMonth: last } });
  }

  // ───────────── what each person reached ─────────────
  /** The rules of a month against everyone who worked at the branch in it. Someone already in another branch's statement for the month with a rule is left out of it here. */
  private async compute(trx: Trx, b: Branch, ym: string, own: string | null) {
    const from = `${ym}-01`; const to = lastDay(ym);
    const cur = (await this.fin.settings(trx)).base_currency.trim(); const unit = Money.parse('1', cur).minor;
    const rules = (await sql<RuleRow>`SELECT ${ruleCols} FROM incentive_rule r WHERE r.from_month <= ${from}::date AND (r.to_month IS NULL OR r.to_month >= ${from}::date) AND (r.property_id IS NULL OR r.property_id = ${b.id}) ORDER BY r.name, r.created_at`.execute(trx)).rows;
    const people = (await sql<Person>`SELECT e.id, e.seq, e.full_name AS name, e.job_title AS job, e.user_id, u.full_name AS login, e.joined_on::text, e.left_on::text FROM payroll_employee e LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.user_id
      WHERE e.property_id = ${b.id} AND e.joined_on <= ${to}::date AND (e.left_on IS NULL OR e.left_on >= ${from}::date) ORDER BY e.full_name, e.seq`.execute(trx)).rows;
    const taken = new Set((await sql<{ k: string }>`SELECT employee_id::text || rule_id::text AS k FROM incentive_line WHERE month = ${from}::date AND live AND statement_id IS DISTINCT FROM ${own}::uuid`.execute(trx)).rows.map((x) => x.k));
    const lines: Line[] = []; const att = rules.some((r) => r.measure === 'ATTENDANCE') ? await monthTotals(trx, ym, people.map((p) => p.id)) : null;
    const due = b.business_date > to ? Number(to.slice(8)) : b.business_date > from ? Number(b.business_date.slice(8)) - 1 : 0;       // the days of the month that are over
    for (const r of rules) {
      const jobs = new Set(r.job_titles.map((j) => j.toLowerCase())); const who = people.filter((p) => (!jobs.size || jobs.has(p.job.trim().toLowerCase())) && !taken.has(p.id + r.id)); if (!who.length) continue;
      const by = await this.measured(trx, r, b, from, to, cur); const score = r.measure === 'GUEST_SCORE' ? by.get('') ?? { value: null, outOf: 0 } : null;
      const terms = { measure: r.measure, pays: r.pays, percentBp: r.percent_bp, amount: r.amount_minor === null ? null : BigInt(r.amount_minor), target: r.target === null ? null : Number(r.target), aboveOnly: r.above_only, cap: r.cap_minor === null ? null : BigInt(r.cap_minor) };
      for (const p of who) {
        let value: number | null; let outOf = 0; let reason: Why = null; const whole = p.joined_on <= from && (!p.left_on || p.left_on >= to);
        if (score) { value = score.value; outOf = score.outOf; if (outOf < r.min_count!) reason = 'FEW_ANSWERS'; else if (!whole) reason = 'PART_MONTH'; }
        else if (r.measure === 'ATTENDANCE') { const a = att!.get(p.id); value = a ? a.absent + a.unpaidLeave + a.half / 2 : null; outOf = a?.marked ?? 0; if (!whole) reason = 'PART_MONTH'; else if (!a || outOf < due) reason = 'NOT_MARKED'; }
        else if (!p.user_id) { value = null; reason = 'NO_LOGIN'; }
        else { const x = by.get(p.user_id); value = x?.value ?? 0; outOf = x?.outOf ?? 0; }
        const got = value === null || reason ? { reached: false, amount: 0n } : pay(terms, value, unit);
        lines.push({ employeeId: p.id, ruleId: r.id, value, outOf, reached: got.reached, reason, amount: got.amount });
      }
    }
    return { cur, rules, people, lines };
  }
  /** What a rule's measure comes to for each login in the month, at the rule's branch or at every branch; a guest score is the branch's, under ''. */
  private async measured(trx: Trx, r: RuleRow, b: Branch, from: string, to: string, cur: string): Promise<Map<string, { value: number | null; outOf: number }>> {
    const at = (col: string) => (r.property_id ? sql`AND ${sql.raw(col)} = ${r.property_id}` : sql``); let q;
    // what the desk sold and the guest had: counted on the day of the extra or the arrival of an upgrade, once the guest is here, unless it was cancelled
    if (r.measure === 'UPSELL') q = sql<{ u: string; v: string; n: number }>`SELECT e.created_by AS u, ${r.pays === 'EACH' ? sql`count(*)` : sql`sum(e.amount_minor)`}::text AS v, count(*)::int AS n FROM offer_event e JOIN property p ON p.tenant_id = e.tenant_id AND p.id = e.property_id
        JOIN reservation_room l ON l.tenant_id = e.tenant_id AND l.id = e.reservation_room_id LEFT JOIN stay_extra x ON x.tenant_id = e.tenant_id AND x.id = e.stay_extra_id LEFT JOIN fixed_charge f ON f.tenant_id = e.tenant_id AND f.id = e.fixed_charge_id
      WHERE e.kind = 'TAKEN' AND e.channel = 'DESK' AND e.created_by IS NOT NULL AND e.service_date BETWEEN ${from}::date AND ${to}::date AND l.status IN ('CHECKED_IN','CHECKED_OUT') AND x.cancelled_at IS NULL AND f.stopped_at IS NULL AND p.currency = ${cur} ${at('e.property_id')} GROUP BY 1`;
    // in time: started and finished in the app within the minutes, and not sent back by an inspection. A room finished without being started has no time
    else if (r.measure === 'CLEANING') q = sql<{ u: string; v: string; n: number }>`SELECT t.assigned_to AS u, count(*) FILTER (WHERE t.finished_at > t.started_at AND t.finished_at - t.started_at <= make_interval(mins => ${r.clean_minutes}) AND t.rework_count = 0 AND ${r.passed_only ? sql`t.inspection = 'PASSED'` : sql`t.inspection IS DISTINCT FROM 'FAILED'`})::text AS v, count(*)::int AS n
      FROM housekeeping_task t WHERE t.status = 'DONE' AND t.assigned_to IS NOT NULL AND t.business_date BETWEEN ${from}::date AND ${to}::date AND t.task_type = ANY(${r.clean_types}::text[]) ${at('t.property_id')} GROUP BY 1`;
    else if (r.measure === 'GUEST_SCORE') q = sql<{ u: string; v: string | null; n: number }>`SELECT '' AS u, round(avg(f.${sql.raw(r.score!.toLowerCase())}), 2)::text AS v, count(f.${sql.raw(r.score!.toLowerCase())})::int AS n FROM guest_feedback f
      WHERE f.property_id = ${b.id} AND (f.submitted_at AT TIME ZONE ${b.timezone})::date BETWEEN ${from}::date AND ${to}::date`;
    // the nights guests slept on bookings for the accounts a salesperson looks after, at the room rate before tax
    else if (r.measure === 'SALES') q = sql<{ u: string; v: string; n: number }>`SELECT co.sales_owner_id AS u, sum(n.total_minor)::text AS v, count(*)::int AS n FROM stay_night n JOIN property p ON p.tenant_id = n.tenant_id AND p.id = n.property_id JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id
        JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id LEFT JOIN reservation_group g ON g.tenant_id = r.tenant_id AND g.id = r.group_id JOIN company co ON co.tenant_id = r.tenant_id AND co.id = coalesce(r.company_id, g.company_id)
      WHERE co.sales_owner_id IS NOT NULL AND n.business_date BETWEEN ${from}::date AND ${to}::date AND n.business_date < p.business_date AND l.status IN ('CHECKED_IN','CHECKED_OUT') AND p.currency = ${cur} ${at('n.property_id')} GROUP BY 1`;
    else return new Map();
    const rows = (await (q as unknown as ReturnType<typeof sql<{ u: string; v: string | null; n: number }>>).execute(trx)).rows;
    return new Map(rows.map((x) => [x.u, { value: x.v === null ? null : Number(x.v), outOf: x.n }]));
  }

  // ───────────── the month ─────────────
  async month(q: z.infer<typeof MonthQ>) {
    const sc = await this.scope.of('payroll.view'); const me = currentTenant().actorId!;
    return this.tdb.tx(async (trx) => {
      const branches = (await this.branches(trx)).filter((b) => this.scope.allows(sc, b.id));
      if (q.branchId && !branches.some((b) => b.id === q.branchId)) throw err(404, 'NOT_FOUND', 'No such branch');
      const items = []; for (const b of branches.filter((x) => !q.branchId || x.id === q.branchId)) items.push(await this.sheet(trx, b, q.month, me));
      return { month: q.month, branches: items };
    });
  }
  private async sheet(trx: Trx, b: Branch, ym: string, me: string) {
    const s = (await sql<Statement & { by: string | null; at: Date; decider: string | null; decided_at: Date | null; note: string | null; reverse_reason: string | null }>`
      SELECT s.id, s.property_id, to_char(s.month, 'YYYY-MM') AS month, to_char(s.pay_month, 'YYYY-MM') AS pay_month, s.currency, s.status, s.submitted_by, a.full_name AS by, s.submitted_at AS at, c.full_name AS decider, s.decided_at, s.note, s.reverse_reason
      FROM incentive_statement s LEFT JOIN staff_user a ON a.tenant_id = s.tenant_id AND a.id = s.submitted_by LEFT JOIN staff_user c ON c.tenant_id = s.tenant_id AND c.id = s.decided_by
      WHERE s.property_id = ${b.id} AND s.month = ${`${ym}-01`}::date ORDER BY s.status IN ('SUBMITTED','APPROVED') DESC, s.submitted_at DESC LIMIT 1`.execute(trx)).rows[0];
    const live = s && (s.status === 'SUBMITTED' || s.status === 'APPROVED') ? s : null;
    const now = live?.status === 'APPROVED' ? null : await this.compute(trx, b, ym, live?.id ?? null); const kept = live ? await this.kept(trx, live.id) : null;
    const lines = kept?.lines ?? now!.lines; const cur = live?.currency.trim() ?? now!.cur; const rules = new Map((kept?.rules ?? now!.rules).map((r) => [r.id, r])); const people = kept?.people ?? now!.people.filter((p) => lines.some((l) => l.employeeId === p.id));
    const total = (xs: Line[]) => xs.reduce((t, l) => t + l.amount, 0n); const earners = people.filter((p) => total(lines.filter((l) => l.employeeId === p.id)) > 0n); const over = b.business_date > lastDay(ym);
    const payMonths = []; for (const n of [0, 1, 2]) { const m = addMonths(ym, n); payMonths.push({ month: m, closedBy: [...(await this.closed(trx, m, earners.map((p) => p.id), false)).values()][0] ?? null }); }
    const payMonth = live?.pay_month ?? payMonths.find((m) => !m.closedBy)?.month ?? null;
    return {
      branchId: b.id, branch: b.name, currency: cur, monthOver: over, payMonths, payMonth, total: this.dec(total(lines), cur),
      statement: s ? { id: s.id, status: s.status, submittedBy: s.by, submittedAt: new Date(s.at).toISOString(), decidedBy: s.decider, decidedAt: s.decided_at ? new Date(s.decided_at).toISOString() : null, note: s.status === 'REVERSED' ? s.reverse_reason : s.note, mine: s.submitted_by === me, earnsHere: people.some((p) => p.user_id === me && total(lines.filter((l) => l.employeeId === p.id)) > 0n),
        changed: live?.status === 'SUBMITTED' ? !this.same(kept!.lines, now!.lines) : false } : null,
      people: people.map((p) => { const own = lines.filter((l) => l.employeeId === p.id); return { employeeId: p.id, number: `EMP-${String(p.seq).padStart(4, '0')}`, name: p.name, jobTitle: p.job, login: p.login, total: this.dec(total(own), cur),
        gone: !!p.left_on && !!payMonth && p.left_on < `${payMonth}-01` && total(own) > 0n,
        lines: own.map((l) => { const r = rules.get(l.ruleId)!; const unit = unitOf(r.measure, r.pays); return { ...this.ruleView(r, cur), id: undefined, ruleId: l.ruleId, value: this.show(l.value, unit, cur), outOf: l.outOf, reached: l.reached, reason: l.reason, earned: this.dec(l.amount, cur) }; }) }; }),
    };
  }
  private async kept(trx: Trx, id: string) {
    const lines = (await sql<{ e: string; r: string; value: string | null; out_of: number; reached: boolean; reason: Why; amount: string }>`SELECT employee_id AS e, rule_id AS r, value::text, out_of, reached, reason, amount_minor::text AS amount FROM incentive_line WHERE statement_id = ${id}`.execute(trx)).rows
      .map((l): Line => ({ employeeId: l.e, ruleId: l.r, value: l.value === null ? null : Number(l.value), outOf: l.out_of, reached: l.reached, reason: l.reason, amount: BigInt(l.amount) }));
    const rules = (await sql<RuleRow>`SELECT ${ruleCols} FROM incentive_rule r WHERE r.id IN (SELECT rule_id FROM incentive_line WHERE statement_id = ${id}) ORDER BY r.name, r.created_at`.execute(trx)).rows; const order = rules.map((r) => r.id);
    const people = (await sql<Person>`SELECT e.id, e.seq, e.full_name AS name, e.job_title AS job, e.user_id, u.full_name AS login, e.joined_on::text, e.left_on::text FROM payroll_employee e LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.user_id WHERE e.id IN (SELECT employee_id FROM incentive_line WHERE statement_id = ${id}) ORDER BY e.full_name, e.seq`.execute(trx)).rows;
    return { lines: lines.sort((a, b) => order.indexOf(a.ruleId) - order.indexOf(b.ruleId)), rules, people };
  }
  private same(a: Line[], b: Line[]) { const key = (l: Line) => `${l.employeeId}|${l.ruleId}|${l.value}|${l.outOf}|${l.reached}|${l.reason}|${l.amount}`; const have = new Set(a.map(key)); return a.length === b.length && b.every((l) => have.has(key(l))); }
  private async branches(trx: Trx, id?: string): Promise<Branch[]> { return (await sql<Branch>`SELECT id, name, currency, timezone, business_date::text FROM property WHERE status <> 'ARCHIVED' AND business_date IS NOT NULL ${id ? sql`AND id = ${id}` : sql``} ORDER BY name`.execute(trx)).rows; }
  /** The people whose pay for a month is in a pay run that is sent or approved, and which one. The run is locked, so its own submission waits and then finds the change. */
  private async closed(trx: Trx, ym: string, ids: string[], lock = true): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await sql<{ e: string; status: string; seq: number }>`SELECT l.employee_id AS e, r.status, r.seq FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id WHERE l.live AND l.kind = 'MONTHLY' AND l.month = ${`${ym}-01`}::date AND l.employee_id IN (${sql.join(ids)}) ${lock ? sql`FOR SHARE OF r` : sql``}`.execute(trx);
    return new Map(rows.rows.filter((r) => r.status === 'SUBMITTED' || r.status === 'APPROVED').map((r) => [r.e, `PR-${String(r.seq).padStart(4, '0')}`]));
  }
  private async assertOpen(trx: Trx, ym: string, lines: Line[]) {
    const c = [...(await this.closed(trx, ym, [...new Set(lines.filter((l) => l.amount > 0n).map((l) => l.employeeId))])).values()];
    if (c.length) throw err(409, 'INCENTIVE_PAY_CLOSED', `Pay run ${c[0]} for ${ym} is already sent or approved. Pay these incentives with a later month, or send that pay run back first.`);
  }

  async send(userId: string, i: z.infer<typeof SendIn>) {
    await this.scope.assert('payroll.prepare', [i.branchId]);
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const b = (await this.branches(trx, i.branchId))[0]; if (!b) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      if (b.business_date <= lastDay(i.month)) throw err(409, 'MONTH_NOT_OVER', `${i.month} is not over yet at ${b.name}.`);
      if (i.payMonth < i.month || i.payMonth > addMonths(i.month, 2)) throw err(400, 'VALIDATION_FAILED', 'Incentives are paid with the same month or one of the two after it');
      if (await trx.selectFrom('incentive_statement').select('id').where('property_id', '=', b.id).where('month', '=', `${i.month}-01`).where('status', 'in', ['SUBMITTED', 'APPROVED']).executeTakeFirst()) throw err(409, 'INCENTIVE_EXISTS', `The statement for ${i.month} is already sent or approved.`);
      const c = await this.compute(trx, b, i.month, null); if (!c.lines.some((l) => l.amount > 0n)) throw err(409, 'INCENTIVE_NOTHING', 'Nobody earned an incentive in this month.');
      await this.assertOpen(trx, i.payMonth, c.lines);
      const s = await trx.insertInto('incentive_statement').values({ tenant_id: currentTenant().tenantId, property_id: b.id, month: `${i.month}-01`, pay_month: `${i.payMonth}-01`, currency: c.cur, submitted_by: userId }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('incentive_line').values(c.lines.map((l) => ({ tenant_id: currentTenant().tenantId, statement_id: s.id, employee_id: l.employeeId, rule_id: l.ruleId, month: `${i.month}-01`, value: l.value === null ? null : String(l.value), out_of: l.outOf, reached: l.reached, reason: l.reason, amount_minor: l.amount.toString() }))).execute();
      await this.log(trx, { id: s.id, property_id: b.id, month: i.month }, 'send', { payMonth: i.payMonth, people: new Set(c.lines.filter((l) => l.amount > 0n).map((l) => l.employeeId)).size });
      return { id: s.id, status: 'SUBMITTED' };
    });
  }
  /** Someone who did not send it, and earns nothing from it, approves it or sends it back with the reason. */
  async decide(userId: string, id: string, i: z.infer<typeof Decide>) {
    const sc = await this.scope.of('payroll.approve');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const s = await this.one(trx, id, sc, 'SUBMITTED'); if (s.submitted_by === userId) throw err(403, 'INCENTIVE_SELF_APPROVAL', 'You sent this statement, so someone else has to decide on it');
      if (!i.approve && !i.note) throw err(400, 'NOTE_REQUIRED', 'Say what needs correcting');
      if (i.approve) {
        const kept = await this.kept(trx, id); if (kept.people.some((p) => p.user_id === userId && kept.lines.some((l) => l.employeeId === p.id && l.amount > 0n))) throw err(403, 'INCENTIVE_SELF_APPROVAL', 'You earn from this statement, so someone else has to decide on it');
        const now = await this.compute(trx, (await this.branches(trx, s.property_id))[0]!, s.month, id); if (!this.same(kept.lines, now.lines)) throw err(409, 'INCENTIVE_CHANGED', 'What people reached has changed since this was sent. Send it back, so that it is sent again with the new figures.');
        await this.assertOpen(trx, s.pay_month, kept.lines);
      } else await trx.updateTable('incentive_line').set({ live: false }).where('statement_id', '=', id).execute();
      const status = i.approve ? 'APPROVED' : 'RETURNED'; await trx.updateTable('incentive_statement').set({ status, decided_by: userId, decided_at: new Date(), note: i.note || null }).where('id', '=', id).execute();
      await this.log(trx, s, i.approve ? 'approve' : 'return', i.approve ? { payMonth: s.pay_month } : { note: i.note }); return { status };
    });
  }
  /** An approved statement found to be wrong, as long as no pay run that is sent or approved has it. */
  async reverse(userId: string, id: string, reason: string) {
    const sc = await this.scope.of('payroll.approve');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const s = await this.one(trx, id, sc, 'APPROVED'); await this.assertOpen(trx, s.pay_month, (await this.kept(trx, id)).lines);
      await trx.updateTable('incentive_line').set({ live: false }).where('statement_id', '=', id).execute();
      await trx.updateTable('incentive_statement').set({ status: 'REVERSED', reversed_by: userId, reversed_at: new Date(), reverse_reason: reason }).where('id', '=', id).execute();
      await this.log(trx, s, 'reverse', { reason }); return { status: 'REVERSED' };
    });
  }
  private async one(trx: Trx, id: string, sc: Scope, status: string): Promise<Statement> {
    const s = (await sql<Statement>`SELECT id, property_id, to_char(month, 'YYYY-MM') AS month, to_char(pay_month, 'YYYY-MM') AS pay_month, currency, status, submitted_by FROM incentive_statement WHERE id = ${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!s || !this.scope.allows(sc, s.property_id)) throw err(404, 'NOT_FOUND', 'No such statement');
    if (s.status !== status) throw err(409, 'INCENTIVE_STATE', 'This statement has moved on since you opened it. Reload the page.'); return s;
  }
  private log(trx: Trx, s: { id: string; property_id: string; month: string }, what: string, after: Record<string, unknown>) {      // no amounts: more people read the audit trail than payroll
    return this.audit.record(trx, { action: `payroll.incentive.${what}`, resourceType: 'incentive_statement', resourceId: s.id, propertyId: s.property_id, after: { month: s.month, ...after } });
  }
}

@Controller('v1/payroll/incentives')
export class IncentivesController {
  constructor(@Inject(IncentivesService) private readonly svc: IncentivesService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('payroll.view', ANY) month(@Query() q: unknown) { return this.svc.month(parse(MonthQ, q)); }
  @Get('rules') @RequirePermission('payroll.view', ANY) rules() { return this.svc.rules(); }
  @Post('rules') @RequirePermission('payroll.approve', ANY) addRule(@Body() b: unknown) { return this.svc.addRule(this.me(), parse(RuleIn, b)); }
  @Post('rules/:id/end') @HttpCode(200) @RequirePermission('payroll.approve', ANY) endRule(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.endRule(this.me(), id, parse(EndIn, b).lastMonth); }
  @Post('statements') @RequirePermission('payroll.prepare', ANY) send(@Body() b: unknown) { return this.svc.send(this.me(), parse(SendIn, b)); }
  @Post('statements/:id/decide') @HttpCode(200) @RequirePermission('payroll.approve', ANY) decide(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.decide(this.me(), id, parse(Decide, b)); }
  @Post('statements/:id/reverse') @HttpCode(200) @RequirePermission('payroll.approve', ANY) reverse(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.reverse(this.me(), id, parse(Reason, b).reason); }
}
