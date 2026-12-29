import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { NOT_SPEND, ROOM_CODES } from '../guests/spend.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';

/**
 * Earning points and qualifying for tiers (Phase 2 D9 slice 2, docs/opera-gap-analysis/03-phase-2-plan.md#d9).
 *
 * The owner writes earning rules: points for each stay, each night, or each amount spent, on the room or on everything on the bill, at every branch or
 * at one. Once a night, for each business, a run counts the stays that have ended at a branch whose business day has closed (so a check-out can no
 * longer be undone): one loyalty_stay per member and booking, and a line on the member's points history for each rule that gave points. The booker
 * earns on the booking; someone who shared a room (D4) earns on their share and their own bill. Stays that end on or after the day the guest joined
 * earn, as do stays that end on or after the day the programme was last switched on: one that ended while it was off never does.
 *
 * The same run moves members between tiers by what they stayed and spent over the programme's look-back (12 months unless the owner sets another):
 * up as soon as they reach a better tier's nights, stays or spend; down only once they have held their tier for a full look-back without reaching it
 * again. A tier with no qualification is given by hand only, and the run never takes it away.
 */

type Trx = Transaction<DB>;
type Tier = Selectable<DB['loyalty_tier']>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
const me = () => currentTenant().actorId ?? null;
const DAY = 86_400_000;
const MAX_LINE = 10_000_000;
/** How far back a run looks for stays it has not counted: a run missed for a few weeks still counts them. */
const CATCH_UP_DAYS = 45;
const NOT_SPEND_HERE = [...NOT_SPEND, 'TAX', 'PAID_OUT'];   // tax is not spend, and money paid out for the guest is not the hotel's

export const money = (minor: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(minor), cur).toDecimalString(), currency: cur });
const amount = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'An amount like 500 or 500.50').refine((x) => Number(x) >= 1, 'At least 1');
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const optUr = (max: number) => z.string().trim().max(max).nullish().transform((x) => x || null);

export const AddRule = z.object({
  name: text(2, 60), nameUr: optUr(60), basis: z.enum(['STAY', 'NIGHT', 'SPEND']), points: z.number().int().min(1).max(100_000),
  perAmount: amount.optional(), spendOn: z.enum(['ROOM', 'ALL']).optional(), propertyId: z.string().uuid().nullish(),
}).strict().superRefine((x, ctx) => {
  if (x.basis === 'SPEND' && (!x.perAmount || !x.spendOn)) ctx.addIssue({ code: 'custom', path: ['perAmount'], message: 'Say how much spent earns the points, and on what' });
  if (x.basis !== 'SPEND' && (x.perAmount || x.spendOn)) ctx.addIssue({ code: 'custom', path: ['perAmount'], message: 'Only a rule on the amount spent has an amount' });
});
export const EditRule = z.object({
  name: text(2, 60).optional(), nameUr: optUr(60), points: z.number().int().min(1).max(100_000).optional(), perAmount: amount.optional(), spendOn: z.enum(['ROOM', 'ALL']).optional(),
  active: z.boolean().optional(), version: z.number().int().positive(),
}).strict();

// ───────────── shared with the programme's screens (loyalty.ts) ─────────────
/** The money the programme counts in: the currency of the business's first branch. */
export async function programmeCurrency(trx: Trx): Promise<string> {
  const p = await trx.selectFrom('property').select('currency').orderBy('created_at').limit(1).executeTakeFirst();
  return p?.currency ?? 'PKR';
}
/** The business's day for qualification: the latest business date of its branches that are open. */
export async function programmeToday(trx: Trx, now: number): Promise<string> {
  const r = await trx.selectFrom('property').select(sql<string | null>`max(business_date)::text`.as('d')).where('status', '=', 'LIVE').executeTakeFirst();
  return r?.d ?? new Date(now).toISOString().slice(0, 10);
}
export const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** The same day `n` months earlier (the 31st becomes the month's last day). */
export function monthsBefore(d: string, n: number): string {
  const t = new Date(`${d}T00:00:00Z`); const day = t.getUTCDate();
  t.setUTCDate(1); t.setUTCMonth(t.getUTCMonth() - n);
  t.setUTCDate(Math.min(day, new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate()));
  return t.toISOString().slice(0, 10);
}
export interface Stats { stays: number; nights: number; spend: bigint }
/** What each member stayed and spent in the look-back: stays that ended after `from`, with those of memberships merged into theirs. Spend in the programme's money. */
export async function qualifyingStats(trx: Trx, from: string, cur: string, memberId?: string): Promise<Map<string, Stats>> {
  const rows = (await sql<{ member_id: string; stays: string; nights: string; spend: string }>`
    SELECT coalesce(m.merged_into, s.member_id) AS member_id, count(*)::text AS stays, coalesce(sum(s.nights), 0)::text AS nights,
      coalesce(sum(s.spend_minor) FILTER (WHERE s.currency = ${cur}), 0)::text AS spend
    FROM loyalty_stay s JOIN loyalty_member m ON m.tenant_id = s.tenant_id AND m.id = s.member_id
    WHERE s.tenant_id = ${currentTenant().tenantId} AND s.ended_on > ${from}::date ${memberId ? sql`AND coalesce(m.merged_into, s.member_id) = ${memberId}` : sql``}
    GROUP BY 1`.execute(trx)).rows;
  return new Map(rows.map((r) => [r.member_id, { stays: Number(r.stays), nights: Number(r.nights), spend: BigInt(r.spend) }]));
}
export const hasQualification = (t: Pick<Tier, 'qualify_nights' | 'qualify_stays' | 'qualify_spend_minor'>) => t.qualify_nights !== null || t.qualify_stays !== null || t.qualify_spend_minor !== null;
export const qualifies = (t: Pick<Tier, 'qualify_nights' | 'qualify_stays' | 'qualify_spend_minor'>, s: Stats) =>
  (t.qualify_nights !== null && s.nights >= t.qualify_nights) || (t.qualify_stays !== null && s.stays >= t.qualify_stays) || (t.qualify_spend_minor !== null && s.spend >= BigInt(t.qualify_spend_minor));
/** The best tier these figures reach; the first tier when they reach none. Tiers given by hand only are never reached. */
export function tierFor(active: Tier[], s: Stats): Tier {
  const byRank = [...active].sort((a, b) => b.rank - a.rank); const entry = byRank[byRank.length - 1]!;
  return byRank.find((t) => t.id !== entry.id && hasQualification(t) && qualifies(t, s)) ?? entry;
}

const ruleView = (r: Selectable<DB['loyalty_earn_rule']>, cur: string, branch: string | null) => ({
  id: r.id, name: r.name, nameUr: r.name_ur, basis: r.basis, points: r.points, perAmount: r.per_minor !== null ? money(r.per_minor, cur) : null, spendOn: r.spend_on,
  propertyId: r.property_id, branch, active: r.active, version: r.version,
});
type Programme = Selectable<DB['loyalty_programme']>;
export interface RunResult { stays: number; points: number; up: number; down: number }

@Injectable()
export class LoyaltyEarning {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  // ───────────── the rules ─────────────
  rules() {
    return this.tdb.tx(async (trx) => {
      const cur = await programmeCurrency(trx);
      const rows = await trx.selectFrom('loyalty_earn_rule as r').leftJoin('property as p', 'p.id', 'r.property_id').selectAll('r').select('p.name as branch').orderBy('r.active', 'desc').orderBy('r.created_at').execute();
      return { currency: cur, items: rows.map((r) => ruleView(r, cur, r.branch)) };
    });
  }

  addRule(body: unknown) {
    const i = parse(AddRule, body);
    return this.tdb.tx(async (trx) => {
      if (!(await trx.selectFrom('loyalty_programme').select('tenant_id').executeTakeFirst())) throw err(409, 'NO_PROGRAMME', 'Set up the programme first');
      const cur = await programmeCurrency(trx);
      const branch = i.propertyId ? await trx.selectFrom('property').select('name').where('id', '=', i.propertyId).executeTakeFirst() : null;
      if (i.propertyId && !branch) throw err(404, 'NOT_FOUND', 'No such branch');
      const r = await trx.insertInto('loyalty_earn_rule').values({
        tenant_id: currentTenant().tenantId, name: i.name, name_ur: i.nameUr, basis: i.basis, points: i.points, per_minor: i.perAmount ? Money.parse(i.perAmount, cur).minor.toString() : null,
        spend_on: i.spendOn ?? null, property_id: i.propertyId ?? null, created_by: me()!,
      }).returningAll().executeTakeFirstOrThrow();
      const view = ruleView(r, cur, branch?.name ?? null);
      await this.audit.record(trx, { action: 'loyalty.rule.add', resourceType: 'loyalty_earn_rule', resourceId: r.id, after: view });
      return view;
    });
  }

  editRule(id: string, body: unknown) {
    const i = parse(EditRule, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('loyalty_earn_rule').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such rule');
      if (before.version !== i.version) throw err(409, 'VERSION_CONFLICT', 'Someone else changed this rule: reload and try again');
      if ((i.perAmount || i.spendOn) && before.basis !== 'SPEND') throw err(422, 'NOT_A_SPEND_RULE', 'Only a rule on the amount spent has an amount');
      const cur = await programmeCurrency(trx);
      const m: Record<string, unknown> = { version: sql`version + 1` };
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr; if (i.points !== undefined) m.points = i.points;
      if (i.perAmount) m.per_minor = Money.parse(i.perAmount, cur).minor.toString(); if (i.spendOn) m.spend_on = i.spendOn; if (i.active !== undefined) m.active = i.active;
      const r = await trx.updateTable('loyalty_earn_rule').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      const branch = r.property_id ? (await trx.selectFrom('property').select('name').where('id', '=', r.property_id).executeTakeFirstOrThrow()).name : null;
      await this.audit.record(trx, { action: 'loyalty.rule.update', resourceType: 'loyalty_earn_rule', resourceId: id, before: ruleView(before, cur, branch), after: ruleView(r, cur, branch) });
      return ruleView(r, cur, branch);
    });
  }

  // ───────────── the nightly run ─────────────
  /** The run for the business in the current context: count the stays that ended, then move members between tiers. `day` marks a scheduled run. */
  run(day?: string): Promise<RunResult> {
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`loyalty-run:${t}`}))`.execute(trx);       // one run at a time, without holding up members joining
      const p = await trx.selectFrom('loyalty_programme').selectAll().executeTakeFirst();
      if (!p?.active) throw err(409, 'PROGRAMME_OFF', 'The loyalty programme is switched off');
      if (day && p.last_run_on && String(p.last_run_on) >= day) return (p.last_run ?? { stays: 0, points: 0, up: 0, down: 0 }) as RunResult;
      const cur = await programmeCurrency(trx);
      const earned = await this.earn(trx, p, cur);
      const moved = await this.qualify(trx, p, cur);
      const result: RunResult = { ...earned, ...moved };
      await trx.updateTable('loyalty_programme').set({ last_run_at: new Date(this.clock.now()), last_run: JSON.stringify(result), ...(day ? { last_run_on: day } : {}) }).execute();
      await this.audit.record(trx, { action: 'loyalty.run', resourceType: 'loyalty_programme', after: { ...result, scheduled: !!day } });
      return result;
    });
  }

  /** Counts each stay that ended once, for the booker and for each member who shared a room, with a points line per rule that gave points. */
  private async earn(trx: Trx, p: Programme, cur: string) {
    const t = currentTenant().tenantId;
    const catchUp = addDays(await programmeToday(trx, this.clock.now()), -CATCH_UP_DAYS);
    const from = p.earn_from! > catchUp ? p.earn_from! : catchUp;
    const ended = (await sql<{ reservation_id: string; property_id: string; guest_id: string; out_on: string }>`
      SELECT r.id AS reservation_id, r.property_id, r.guest_id, max(l.checked_out_business_date)::text AS out_on
      FROM reservation r
      JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id
      JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id
      WHERE r.tenant_id = ${t}
        AND r.id IN (SELECT x.reservation_id FROM reservation_room x WHERE x.tenant_id = ${t} AND x.checked_out_business_date >= ${from}::date)
        AND NOT EXISTS (SELECT 1 FROM loyalty_stay s WHERE s.tenant_id = r.tenant_id AND s.reservation_id = r.id)
        AND (EXISTS (SELECT 1 FROM loyalty_member m WHERE m.tenant_id = r.tenant_id AND m.guest_id = r.guest_id AND m.status = 'ACTIVE')
          OR EXISTS (SELECT 1 FROM room_share s JOIN loyalty_member m ON m.tenant_id = s.tenant_id AND m.guest_id = s.guest_id AND m.status = 'ACTIVE' WHERE s.tenant_id = r.tenant_id AND s.reservation_id = r.id))
      GROUP BY r.id, r.property_id, r.guest_id, p.business_date
      HAVING bool_and(l.status IN ('CHECKED_OUT','CANCELLED','NO_SHOW')) AND bool_or(l.status = 'CHECKED_OUT') AND max(l.checked_out_business_date) < p.business_date
      ORDER BY max(l.checked_out_business_date), r.id`.execute(trx)).rows;
    if (!ended.length) return { stays: 0, points: 0 };
    const rules = await trx.selectFrom('loyalty_earn_rule').selectAll().where('active', '=', true).orderBy('created_at').execute();
    let stays = 0, points = 0;
    for (const r of ended) {
      const shares = await trx.selectFrom('room_share as s').innerJoin('reservation_room as l', 'l.id', 's.reservation_room_id')
        .select(['s.guest_id', 's.folio_id', 's.reservation_room_id']).where('s.reservation_id', '=', r.reservation_id).where('l.status', '=', 'CHECKED_OUT').where('s.guest_id', '<>', r.guest_id).execute();
      const earners: Array<{ guestId: string; lines?: string[]; folios?: string[] }> = [{ guestId: r.guest_id }];
      for (const g of [...new Set(shares.map((s) => s.guest_id))]) earners.push({ guestId: g, lines: shares.filter((s) => s.guest_id === g).map((s) => s.reservation_room_id), folios: shares.filter((s) => s.guest_id === g).map((s) => s.folio_id) });
      for (const e of earners) {
        const m = await trx.selectFrom('loyalty_member').select(['id', 'joined_on']).where('guest_id', '=', e.guestId).where('status', '=', 'ACTIVE').executeTakeFirst();
        if (!m || m.joined_on > r.out_on) continue;   // joined after the stay ended
        const nights = await this.nights(trx, r.reservation_id, e.lines);
        const { spend, room } = await this.spend(trx, r.reservation_id, cur, e.folios);
        const lines = rules.filter((x) => x.property_id === null || x.property_id === r.property_id).map((x) => {
          const n = x.basis === 'STAY' ? x.points : x.basis === 'NIGHT' ? x.points * nights : Number((x.spend_on === 'ROOM' ? room : spend) / BigInt(x.per_minor!)) * x.points;
          return { rule: x, points: Math.min(n, MAX_LINE) };
        }).filter((x) => x.points > 0);
        const total = lines.reduce((a, x) => a + x.points, 0);
        const st = await trx.insertInto('loyalty_stay').values({ tenant_id: t, member_id: m.id, reservation_id: r.reservation_id, property_id: r.property_id, nights, spend_minor: spend.toString(), room_minor: room.toString(), currency: cur, ended_on: r.out_on, points: total })
          .onConflict((oc) => oc.columns(['tenant_id', 'member_id', 'reservation_id']).doNothing()).returning('id').executeTakeFirst();
        if (!st) continue;
        stays++;
        if (lines.length) {
          await trx.insertInto('loyalty_points').values(lines.map((x) => ({ tenant_id: t, member_id: m.id, kind: 'EARN' as const, points: x.points, property_id: r.property_id, reservation_id: r.reservation_id, stay_id: st.id, rule_id: x.rule.id }))).execute();
          points += total;
        }
      }
    }
    return { stays, points };
  }

  /** The nights of a stay: each date a checked-out room of it (or of the share) was slept in, once. A room used for the day only (D4) has none. */
  private async nights(trx: Trx, reservationId: string, lineIds?: string[]) {
    const r = await sql<{ n: number }>`SELECT count(DISTINCT d)::int AS n FROM reservation_room l
      CROSS JOIN LATERAL generate_series(l.arrival::timestamp, (l.departure - 1)::timestamp, interval '1 day') d
      WHERE l.tenant_id = ${currentTenant().tenantId} AND l.reservation_id = ${reservationId} AND l.status = 'CHECKED_OUT' AND l.departure > l.arrival AND l.day_use_from IS NULL
        ${lineIds ? sql`AND l.id = ANY(${lineIds}::uuid[])` : sql``}`.execute(trx);
    return r.rows[0]?.n ?? 0;
  }

  /** What was spent on a stay before tax, as the guest profile counts it: the booking's bills less the sharers' own, or a sharer's own bills. */
  private async spend(trx: Trx, reservationId: string, cur: string, folioIds?: string[]) {
    const t = currentTenant().tenantId;
    const which = folioIds ? sql`f.id = ANY(${folioIds}::uuid[])`
      : sql`f.reservation_id = ${reservationId} AND NOT EXISTS (SELECT 1 FROM room_share s WHERE s.tenant_id = f.tenant_id AND s.folio_id = f.id)`;
    const r = (await sql<{ spend: string; room: string }>`SELECT coalesce(sum(fp.amount_minor), 0)::text AS spend, coalesce(sum(fp.amount_minor) FILTER (WHERE fp.txn_code = ANY(${ROOM_CODES}::text[])), 0)::text AS room
      FROM folio_posting fp JOIN folio f ON f.tenant_id = fp.tenant_id AND f.id = fp.folio_id
      WHERE fp.tenant_id = ${t} AND ${which} AND fp.currency = ${cur}
        AND fp.posting_type IN ('CHARGE','DISCOUNT','ADJUSTMENT','REVERSAL') AND NOT (fp.txn_code = ANY(${NOT_SPEND_HERE}::text[])) AND fp.txn_code NOT LIKE 'PAY\\_%'`.execute(trx)).rows[0]!;
    const spend = BigInt(r.spend) > 0n ? BigInt(r.spend) : 0n;
    const room = BigInt(r.room) < 0n ? 0n : BigInt(r.room) > spend ? spend : BigInt(r.room);
    return { spend, room };
  }

  /** Up as soon as a better tier is reached; down only after a full look-back in the tier without reaching it again. Tiers given by hand stay. */
  private async qualify(trx: Trx, p: Programme, cur: string) {
    const tiers = await trx.selectFrom('loyalty_tier').selectAll().where('active', '=', true).execute();
    if (!tiers.some((x) => hasQualification(x) && x.rank !== Math.min(...tiers.map((y) => y.rank)))) return { up: 0, down: 0 };
    const today = await programmeToday(trx, this.clock.now()); const from = monthsBefore(today, p.qualify_months);
    const stats = await qualifyingStats(trx, from, cur);
    const members = await trx.selectFrom('loyalty_member').select(['id', 'tier_id', 'tier_since']).where('status', '=', 'ACTIVE').execute();
    let up = 0, down = 0;
    for (const m of members) {
      const now = tiers.find((x) => x.id === m.tier_id); if (!now) continue;
      const s = stats.get(m.id) ?? { stays: 0, nights: 0, spend: 0n };
      const to = tierFor(tiers, s);
      const moveDown = to.rank < now.rank && hasQualification(now) && String(m.tier_since) <= from;
      if (!(to.rank > now.rank || moveDown)) continue;
      await trx.updateTable('loyalty_member').set({ tier_id: to.id, tier_since: today, version: sql`version + 1` } as never).where('id', '=', m.id).execute();
      await trx.insertInto('loyalty_tier_change').values({ tenant_id: currentTenant().tenantId, member_id: m.id, from_tier_id: now.id, to_tier_id: to.id, source: 'QUALIFIED',
        basis: JSON.stringify({ nights: s.nights, stays: s.stays, spend: money(s.spend, cur), months: p.qualify_months }) }).execute();
      if (to.rank > now.rank) up++; else down++;
    }
    return { up, down };
  }
}

/** Every business with its programme on: the run once a day, from 04:00 at its first branch. A background job looks every half hour; off with LOYALTY_SCHEDULER=0. */
@Injectable()
export class LoyaltyScheduler {
  private readonly log = new Logger('Loyalty');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(LoyaltyEarning) private readonly earning: LoyaltyEarning,
    @Inject(CLOCK) private readonly clock: ClockLike) {}

  private local(tz: string) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date(this.clock.now())).map((x) => [x.type, x.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${String(Number(parts.hour) % 24).padStart(2, '0')}:${parts.minute}` };
  }

  async round() {
    const due = await this.admin!.selectFrom('loyalty_programme as l').innerJoin('tenant as t', 't.id', 'l.tenant_id').select(['l.tenant_id', 'l.last_run_on'])
      .where('l.active', '=', true).where('t.status', 'in', ['ACTIVE', 'TRIALING']).execute();
    const total = { businesses: 0, stays: 0, points: 0, moved: 0 };
    for (const b of due) {
      try {
        await runWithTenant({ tenantId: b.tenant_id, requestId: 'loyalty-nightly' }, async () => {
          const first = await this.tdb.tx((trx) => trx.selectFrom('property').select('timezone').where('status', '=', 'LIVE').orderBy('created_at').limit(1).executeTakeFirst());
          if (!first) return;
          const now = this.local(first.timezone);
          if (now.time < '04:00' || (b.last_run_on && String(b.last_run_on) >= now.date)) return;
          const r = await this.earning.run(now.date);
          total.businesses++; total.stays += r.stays; total.points += r.points; total.moved += r.up + r.down;
        });
      } catch (e) { this.log.warn(`business ${b.tenant_id}: ${(e as Error).message}`); }
    }
    return total;
  }
}

@Controller('v1')
export class LoyaltyEarningController {
  constructor(@Inject(LoyaltyEarning) private readonly svc: LoyaltyEarning) {}
  @Get('loyalty/rules') @RequirePermission('guest.view', ANY) rules() { return this.svc.rules(); }
  @Post('loyalty/rules') @RequirePermission('loyalty.manage') add(@Body() b: unknown) { return this.svc.addRule(b); }
  @Patch('loyalty/rules/:id') @RequirePermission('loyalty.manage') edit(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editRule(id, b); }
  /** The nightly run, now: what it counted and moved. The next scheduled run still happens. */
  @Post('loyalty/run') @RequirePermission('loyalty.manage') @HttpCode(200) run() { return this.svc.run(); }
}
