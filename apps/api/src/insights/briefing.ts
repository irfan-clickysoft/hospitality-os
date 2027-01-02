import { Controller, ForbiddenException, Get, HttpException, Inject, Injectable, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { UtilityService } from '../maintenance/utilities.js';
import { businessDate } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { Part } from './briefing-text.js';
import { monthFigures } from './budget.js';
import type { Trx } from './types.js';
import { addDays, dec, pctOf } from './util.js';

/**
 * The morning account (Phase 3 G6, 31.25): what changed on a day at each branch against the same day last week and the month's budget, and what stands out.
 * It is written by the rules below from the hotel's own records; nothing is sent to an outside service. Each sentence carries the address of the screen its figures are on,
 * and counts them as that screen does. The owners get it in their morning email (owner-digest.ts); the screen is Reports, What changed.
 */

/** A night is judged against the median of the same weekday in the weeks before: this many weeks at most, and not with fewer closed nights than this. */
export const USUAL_WEEKS = 8; export const USUAL_MIN = 4;
/** How far from its usual a night's revenue must be to stand out, in percent. */
export const REVENUE_OFF_PCT = 30;
/** Cancellations or complaints stand out when the last 7 days had at least this many, and this much more than the average week of the 4 weeks before. */
export const RISE_MIN = 3; export const RISE_TIMES = 1.5; export const RISE_WEEKS = 4;

/** One point of the account: its sentences, the address of the figures, and whether it is good news, bad news or neither. */
export interface Line { parts: Part[]; link: string; tone: 'PLAIN' | 'BAD' | 'GOOD' }
/** CLOSED: the night is closed. OPEN: the branch is still on that day. BEHIND: an earlier night is not closed, so the day has not begun there. NONE: the branch did not use Stay360 yet on that day. */
export interface BranchBrief { id: string; name: string; currency: string; state: 'CLOSED' | 'OPEN' | 'BEHIND' | 'NONE'; alerts: Line[]; lines: Line[] }
export interface Brief { date: string; latest: string; all: Line | null; branches: BranchBrief[] }
interface Prop { id: string; name: string; currency: string; timezone: string; bd: string }
/** A sentence about something the day review does not show is for those who may open that something: any one of these permissions. */
const NEEDS: Partial<Record<Part['code'], string[]>> = { COMP_0: ['case.view'], COMP_1: ['case.view'], COMP_N: ['case.view'], COMPLAINTS: ['case.view'], CANCEL: ['reservation.view'], DRAWER_SHORT: ['report.view', 'cashier.review'], DRAWER_OVER: ['report.view', 'cashier.review'],
  FIN_SHORT: ['finance.view'], FIN_OVER: ['finance.view'], METER: ['utility.view'] };
interface Night { sold: number; rev: bigint }

const abs = (v: bigint) => (v < 0n ? -v : v);
const change = (now: bigint, then: bigint) => Math.round(Number(((now - then) * 1000n) / then)) / 10;
export const median = (xs: bigint[]): bigint => { const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2n; };
export const rising = (week: number, before: number): boolean => week >= RISE_MIN && week >= RISE_TIMES * (before / RISE_WEEKS);

@Injectable()
export class BriefingService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(UtilityService) private readonly utilities: UtilityService) {}

  /** The account of a day for the branches this person manages: the last finished day when none is asked for. */
  async forUser(userId: string, q: { date?: string; branchId?: string }): Promise<Brief> {
    const may = async (permission: string, pid: string) => (await this.authz.check(userId, { permission, scope: { propertyId: pid } })).effect === 'ALLOW';
    if (q.branchId && !(await may('management.view', q.branchId))) throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'This action needs the "management.view" permission' });
    const mine: Prop[] = []; for (const p of await this.tdb.tx((trx) => this.props(trx))) if (q.branchId ? p.id === q.branchId : await may('management.view', p.id)) mine.push(p);
    if (!mine.length) return { date: q.date ?? '', latest: '', all: null, branches: [] };
    const days = mine.map((p) => p.bd).sort(); const latest = days.at(-1)!; const date = q.date ?? addDays(days[0]!, -1);
    if (date > latest) throw new HttpException({ code: 'FUTURE_DATE', message: `Pick ${latest} or an earlier day` }, 422);
    const out = await this.tdb.tx((trx) => this.write(trx, mine, date, latest));
    const known = new Map<string, boolean>(); const can = async (perm: string, pid: string) => { const k = `${perm} ${pid}`; if (!known.has(k)) known.set(k, await may(perm, pid)); return known.get(k)!; };
    const shown = async (ls: Line[], pid: string) => { const r: Line[] = []; for (const l of ls) { const need = NEEDS[l.parts[0]!.code]; let ok = !need; for (const n of need ?? []) ok ||= await can(n, pid); 
      // without the Reporting Center, the budget is on its own screen, and what only a report there shows is left out
      if (ok && l.link.startsWith('/reports?tab=center') && !(await can('report.center', pid))) { if (l.parts[0]!.code.startsWith('BUD_')) r.push({ ...l, link: `/reports?tab=budgets&at=${pid}` }); } else if (ok) r.push(l); } return r; };
    for (const b of out.branches) { b.alerts = await shown(b.alerts, b.id); b.lines = await shown(b.lines, b.id); }
    return out;
  }

  /** The account for every live branch, inside the caller's transaction: what the owners' email has. */
  async forOwners(trx: Trx, date: string): Promise<Brief> { const all = await this.props(trx); return this.write(trx, all, date, all.map((p) => p.bd).sort().at(-1) ?? date); }

  private async props(trx: Trx) { return (await sql<Prop>`SELECT id, name, currency, timezone, business_date::text AS bd FROM property WHERE tenant_id = ${currentTenant().tenantId} AND status = 'LIVE' ORDER BY name`.execute(trx)).rows; }

  private async write(trx: Trx, props: Prop[], date: string, latest: string): Promise<Brief> {
    const done: Array<BranchBrief & { now: Night; sell: number; then: Night | null }> = [];
    for (const p of props) done.push(await this.branch(trx, p, date));
    const on = done.filter((b) => b.state !== 'NONE'); const behind = on.some((b) => b.state === 'BEHIND'); let all: Line | null = null;
    if (on.length > 1 && !behind && new Set(on.map((b) => b.currency)).size === 1) {
      const sum = (f: (b: (typeof on)[number]) => bigint) => on.reduce((s, b) => s + f(b), 0n);
      // compared only when every branch has the day to compare with, so a branch that has just opened does not look like growth
      all = { parts: [{ code: 'ALL', v: { n: on.reduce((s, b) => s + b.now.sold, 0), of: on.reduce((s, b) => s + b.sell, 0), a: dec(sum((b) => b.now.rev)) } }, ...(on.every((b) => b.then) ? this.revenueVs(sum((b) => b.now.rev), sum((b) => b.then!.rev)) : [])],
        link: `/reports?tab=changed&date=${date}`, tone: 'PLAIN' };
    }
    return { date, latest, all, branches: done.map(({ now: _n, sell: _s, then: _t, ...b }) => b) };
  }

  private revenueVs(now: bigint, then: bigint): Part[] {
    if (then <= 0n) return now > 0n ? [{ code: 'REV_LW0', v: {} }] : [];
    const p = change(now, then);
    return [{ code: Math.abs(p) < 1 ? 'REV_SAME' : p > 0 ? 'REV_UP' : 'REV_DOWN', v: { p: Math.abs(p), b: dec(then) } }];
  }

  private async branch(trx: Trx, p: Prop, date: string) {
    const t = currentTenant().tenantId; const lw = addDays(date, -7); const at = `&at=${p.id}`; const center = (r: string, q: string) => `/reports?tab=center&r=${r}&${q}${at}`; const review = `/reports?tab=day&date=${date}${at}`;
    const earlier = Array.from({ length: USUAL_WEEKS }, (_, i) => addDays(date, -7 * (i + 1)));
    const closed = new Set((await sql<{ d: string }>`SELECT business_date::text AS d FROM daily_property_stats WHERE tenant_id = ${t} AND property_id = ${p.id} AND business_date = ANY(${[date, ...earlier]}::date[])`.execute(trx)).rows.map((x) => x.d));
    const state: BranchBrief['state'] = closed.has(date) ? 'CLOSED' : date > p.bd ? 'BEHIND' : date === p.bd ? 'OPEN' : 'NONE';
    const out = { id: p.id, name: p.name, currency: p.currency, state, alerts: [] as Line[], lines: [] as Line[] };
    if (state === 'BEHIND') out.lines.push({ parts: [{ code: 'BEHIND', v: { d: p.bd } }], link: `/reports?tab=nightaudit${at}`, tone: 'PLAIN' });
    if (state === 'NONE' || state === 'BEHIND') return { ...out, now: { sold: 0, rev: 0n }, sell: 0, then: null };
    // the nights guests were in house for, at the prices on their bookings, as the day review counts them
    const nights = new Map((await sql<{ d: string; sold: number; rev: string }>`SELECT n.business_date::text AS d, count(*)::int AS sold, coalesce(sum(n.total_minor), 0)::text AS rev FROM stay_night n JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id
      WHERE n.tenant_id = ${t} AND n.property_id = ${p.id} AND n.business_date = ANY(${[date, ...earlier]}::date[]) AND l.status IN ('CHECKED_IN','CHECKED_OUT') GROUP BY 1`.execute(trx)).rows.map((x) => [x.d, { sold: x.sold, rev: BigInt(x.rev) }]));
    const night = (d: string): Night => nights.get(d) ?? { sold: 0, rev: 0n };
    const rooms = new Map((await sql<{ d: string; sell: number }>`SELECT d::text AS d, greatest(0, (SELECT count(*) FROM room WHERE tenant_id = ${t} AND property_id = ${p.id} AND status = 'ACTIVE')
        - (SELECT count(DISTINCT room_id) FROM room_block WHERE tenant_id = ${t} AND property_id = ${p.id} AND cancelled_at IS NULL AND start_date <= d AND end_date > d))::int AS sell FROM unnest(${[date, lw]}::date[]) AS d`.execute(trx)).rows.map((x) => [x.d, x.sell]));
    const now = night(date); const sell = rooms.get(date) ?? 0;
    // a day still running is not set beside a finished one
    const then = state === 'CLOSED' && closed.has(lw) ? night(lw) : null;
    const line = (link: string, ...parts: Part[]) => { out.lines.push({ parts, link, tone: 'PLAIN' }); }; const alert = (link: string, tone: 'BAD' | 'GOOD', ...parts: Part[]) => { out.alerts.push({ parts, link, tone }); };
    if (state === 'OPEN') line(review, { code: 'OPEN', v: {} });

    // ── the account ──
    line(review, now.sold ? { code: 'OCC', v: { n: now.sold, of: sell, p: pctOf(now.sold, sell) } } : { code: 'NONE_SOLD', v: {} }, ...(then ? [{ code: 'OCC_LW' as const, v: { p: pctOf(then.sold, rooms.get(lw) ?? 0) } }] : []));
    if (now.sold) {
      const adr = now.rev / BigInt(now.sold); const was = then?.sold ? then.rev / BigInt(then.sold) : null; const by = was === null ? 0n : adr - was;
      line(review, { code: 'RATE', v: { a: dec(adr) } }, ...(was === null ? [] : [abs(by) < 100n ? { code: 'RATE_SAME' as const, v: {} } : { code: by > 0n ? 'RATE_UP' as const : 'RATE_DOWN' as const, v: { b: dec(abs(by)) } }]));
      line(review, { code: 'REV', v: { a: dec(now.rev) } }, ...(then ? this.revenueVs(now.rev, then.rev) : []));
    }
    const m = await monthFigures(trx, t, p.id, date, state === 'CLOSED'); const budget = center('budget-variance', `from=${date}&to=${date}`);
    if (!m.hasBudget) line(`/reports?tab=budgets${at}`, { code: 'NO_BUDGET', v: { m: m.month } });
    else {
      const b = (m.budget.room * BigInt(m.elapsed)) / BigInt(m.days);
      if (b > 0n) { const x = change(m.actual.room, b); line(budget, { code: Math.abs(x) < 1 ? 'BUD_ON' : x > 0 ? 'BUD_OVER' : 'BUD_UNDER', v: { m: m.month, a: dec(m.actual.room), p: Math.abs(x), b: dec(b) } }); }
      if (m.budget.occ !== null) line(budget, { code: 'BUD_OCC', v: { p: pctOf(m.actual.sold, m.actual.sell), q: m.budget.occ } });
    }
    const money = (await sql<{ d: string; net: string; cash: string }>`SELECT business_date::text AS d, sum(CASE WHEN kind = 'REFUND' THEN -amount_minor ELSE amount_minor END)::text AS net, coalesce(sum(amount_minor) FILTER (WHERE method = 'CASH' AND kind <> 'REFUND'), 0)::text AS cash
      FROM payment WHERE tenant_id = ${t} AND property_id = ${p.id} AND status = 'CAPTURED' AND business_date = ANY(${[date, lw]}::date[]) GROUP BY 1`.execute(trx)).rows;
    const took = (d: string) => money.find((x) => x.d === d);
    const got = took(date);
    line(review, got && (got.net !== '0' || got.cash !== '0') ? { code: 'CASH', v: { a: dec(got.net), b: dec(got.cash) } } : { code: 'CASH_0', v: {} }, ...(then ? [{ code: 'CASH_LW' as const, v: { a: dec(took(lw)?.net) } }] : []));

    // complaints by the day they were reported, and cancelled rooms by the day they were cancelled, as their reports count them; restricted cases are left out
    const from = addDays(date, -6); const start = addDays(from, -7 * RISE_WEEKS);
    const count = async (q: ReturnType<typeof sql<{ d: string; n: number }>>) => { const r = (await q.execute(trx)).rows; const between = (a: string, b: string) => r.filter((x) => x.d >= a && x.d <= b).reduce((s, x) => s + x.n, 0); return { on: between(date, date), lw: between(lw, lw), week: between(from, date), before: between(start, addDays(from, -1)) }; };
    const comp = await count(sql<{ d: string; n: number }>`SELECT (reported_at AT TIME ZONE ${p.timezone})::date::text AS d, count(*)::int AS n FROM case_record WHERE tenant_id = ${t} AND property_id = ${p.id} AND type IN ('GUEST_COMPLAINT','SERVICE_FAILURE') AND confidentiality = 'NORMAL'
      AND (reported_at AT TIME ZONE ${p.timezone})::date BETWEEN ${start}::date AND ${date}::date GROUP BY 1`);
    const canc = await count(sql<{ d: string; n: number }>`SELECT d::text AS d, count(*)::int AS n FROM (SELECT (coalesce((SELECT h.occurred_at FROM reservation_history h WHERE h.tenant_id = l.tenant_id AND h.reservation_room_id = l.id AND h.to_status IN ('CANCELLED','NO_SHOW') ORDER BY h.occurred_at DESC LIMIT 1), r.cancelled_at) AT TIME ZONE ${p.timezone})::date AS d
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id WHERE l.tenant_id = ${t} AND l.property_id = ${p.id} AND l.status = 'CANCELLED') x WHERE d BETWEEN ${start}::date AND ${date}::date GROUP BY 1`);
    const cases = (a: string) => center('complaints-incidents', `basis=reported&view=guest&from=${a}&to=${date}`);
    line(cases(date), { code: comp.on === 0 ? 'COMP_0' : comp.on === 1 ? 'COMP_1' : 'COMP_N', v: { n: comp.on } }, ...(then && comp.lw !== comp.on ? [{ code: 'COMP_LW' as const, v: { n: comp.lw } }] : []));

    // ── what stands out ──
    const past = earlier.filter((d) => closed.has(d)).map((d) => night(d).rev); const usual = past.length >= USUAL_MIN ? median(past) : 0n;
    if (state === 'CLOSED' && usual > 0n) {
      const x = change(now.rev, usual);
      if (Math.abs(x) >= REVENUE_OFF_PCT) alert(review, x < 0 ? 'BAD' : 'GOOD', { code: x < 0 ? 'REV_LOW' : 'REV_HIGH', v: { p: Math.abs(x), w: date, a: dec(now.rev), b: dec(usual) } });
    }
    // a rise is told on a day that added to it, and only once the branch has the weeks to compare with
    const since = (await sql<{ d: string | null }>`SELECT min(business_date)::text AS d FROM daily_property_stats WHERE tenant_id = ${t} AND property_id = ${p.id}`.execute(trx)).rows[0]?.d;
    const known = !!since && since <= start; const avg = (n: number) => Math.round((n / RISE_WEEKS) * 10) / 10;
    if (known && canc.on > 0 && rising(canc.week, canc.before)) alert(center('cancellations', `basis=cancelled&view=cancelled&from=${from}&to=${date}`), 'BAD', { code: 'CANCEL', v: { n: canc.week, u: avg(canc.before) } });
    if (known && comp.on > 0 && rising(comp.week, comp.before)) alert(cases(from), 'BAD', { code: 'COMPLAINTS', v: { n: comp.week, u: avg(comp.before) } });
    await this.cash(trx, p, date, at, alert);
    for (const j of await this.utilities.jumpsOn(trx, p.id, date)) alert(`/tasks?tab=utilities${at}`, 'BAD', { code: 'METER', v: { x: j.name, p: j.over } });
    return { ...out, now, sell, then };
  }

  /** Front desk drawers counted between the closing of the day before and of this one (a shift can end the next morning), and the counts in Finance for the day. */
  private async cash(trx: Trx, p: Prop, date: string, at: string, alert: (link: string, tone: 'BAD', ...parts: Part[]) => void) {
    const t = currentTenant().tenantId; const end = (d: string) => sql`(SELECT max(completed_at) FROM night_audit_run WHERE tenant_id = ${t} AND property_id = ${p.id} AND business_date = ${d}::date AND status = 'COMPLETED')`;
    const s = (await sql<{ short: string; over: string; a: string | null; z: string | null }>`SELECT coalesce(-sum(variance_minor) FILTER (WHERE variance_minor < 0), 0)::text AS short, coalesce(sum(variance_minor) FILTER (WHERE variance_minor > 0), 0)::text AS over, min(opened_business_date)::text AS a, max(opened_business_date)::text AS z
      FROM cashier_session WHERE tenant_id = ${t} AND property_id = ${p.id} AND status <> 'OPEN' AND variance_minor <> 0 AND opened_business_date <= ${date}::date
        AND CASE WHEN ${end(addDays(date, -1))} IS NULL THEN opened_business_date = ${date}::date ELSE closed_at > ${end(addDays(date, -1))} END AND closed_at <= coalesce(${end(date)}, now())`.execute(trx)).rows[0]!;
    const parts: Part[] = [...(s.short !== '0' ? [{ code: 'DRAWER_SHORT' as const, v: { a: dec(s.short) } }] : []), ...(s.over !== '0' ? [{ code: 'DRAWER_OVER' as const, v: { a: dec(s.over) } }] : [])];
    if (parts.length) alert(`/reports?tab=center&r=cashier&from=${s.a}&to=${s.z}${at}`, 'BAD', ...parts);
    for (const c of (await sql<{ name: string; v: string }>`SELECT d.name, c.variance_minor::text AS v FROM cash_closing c JOIN cash_drawer d ON d.tenant_id = c.tenant_id AND d.id = c.drawer_id
      WHERE c.tenant_id = ${t} AND d.property_id = ${p.id} AND c.business_date = ${date}::date AND c.variance_minor <> 0 AND c.status <> 'REJECTED' ORDER BY d.name`.execute(trx)).rows) {
      const v = BigInt(c.v); alert(`/finance?tab=cash${at}`, 'BAD', { code: v < 0n ? 'FIN_SHORT' : 'FIN_OVER', v: { x: c.name, a: dec(abs(v)) } });
    }
  }
}

const Q = z.object({ date: businessDate.optional(), branchId: z.string().uuid().optional() });
@Controller('v1/what-changed')
export class BriefingController {
  constructor(@Inject(BriefingService) private readonly svc: BriefingService) {}
  /** The account of a day for every branch the person manages, or for one; the last finished day when no day is given. */
  @Get() @RequirePermission('management.view', { anyScope: true }) get(@Query() q: unknown) { return this.svc.forUser(currentTenant().actorId!, parse(Q, q)); }
}
