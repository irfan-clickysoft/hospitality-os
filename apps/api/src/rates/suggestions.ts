import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { booksNow, bucketOf, MIN_SAMPLES, sellable, typicalPickup } from '../insights/pace.js';
import { addDays } from '../insights/util.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { liveRules, rulesFor } from './pricing-rules.js';
import { RatesService } from './rates.service.js';

/**
 * Phase 3 G7 (docs/opera-gap-analysis/04-phase-3-plan.md), register 31.06: the revenue manager. For each room type and night of the next 90 days it suggests a
 * price from the forecast, the pace of bookings against last year, guests turned away and the budget, with its reasons. It is a set of fixed rules on the hotel's
 * own records: nothing is sent to an outside service. Suggestions are worked out when asked for; a price changes only when someone with the right to approve rate
 * changes accepts one, and every decision is kept. A suggestion is always measured from the hotel's own price for the night, not from a price an earlier
 * suggestion set, so accepting one every morning cannot walk a price up or down.
 */
type Trx = Transaction<DB>;
export const HORIZON = 90;
/** A suggestion, and a price a manager puts in its place, stay this close to the hotel's own price for the night. */
export const MAX_PCT = 20;
/** A price is lowered only this close to the night: further off an empty night is normal. */
export const CUT_WITHIN = 30;
const PACE_MIN = 3, PACE_PCT = 20, LOST_DAYS = 30, LOST_SOME = 2, LOST_MANY = 5, TYPE_PCT = 80, TYPE_ROOMS = 3, BUDGET_POINTS = 15;
const NEAR_PCT = 4n;                                                                // prices this close to each other, of the usual price, are the same suggestion

export type ReasonCode = 'FORECAST' | 'BOOKED' | 'TYPE' | 'PACE_UP' | 'PACE_DOWN' | 'LOST' | 'BUDGET_UP' | 'BUDGET_DOWN' | 'BACK';
export interface Reason { code: ReasonCode; /** Points of a percent it adds to or takes from the usual price. */ pct: number; v: Record<string, string | number> }
export interface Signals {
  lead: number;
  /** The share of the branch expected to be sold; null without enough history for a forecast. */ forecastPct: number | null;
  /** The share already booked or held for a group. */ bookedPct: number;
  typeSold: number; typeRooms: number;
  /** Nights booked for the week around the night, now and at the same time last year; null when no books were saved then. */ pace: { now: number; then: number } | null;
  lost: number;
  budget: { month: string; pct: number } | null;
  /** A live pricing rule already moves this rate with occupancy, so what rests on occupancy is left to it. */ occupancyRule: boolean;
}

/** What the figures of one night say about its price: a percentage of the usual price, and each reason with its share. 0: leave the price alone. */
export function weigh(s: Signals): { pct: number; reasons: Reason[] } {
  const r: Reason[] = []; const add = (code: ReasonCode, pct: number, v: Reason['v']) => r.push({ code, pct, v });
  if (!s.occupancyRule) {
    const f = s.forecastPct;
    if (f !== null) { const pct = f >= 90 ? 15 : f >= 75 ? 10 : f <= 30 ? -10 : f <= 50 ? -5 : 0; if (pct) add('FORECAST', pct, { p: f }); }
    else if (s.bookedPct >= 75) add('BOOKED', s.bookedPct >= 90 ? 15 : 10, { p: s.bookedPct });                              // with no forecast only what is really booked counts, and only to raise
    if (s.typeRooms >= TYPE_ROOMS && s.typeSold * 100 >= s.typeRooms * TYPE_PCT) add('TYPE', 5, { n: s.typeSold, of: s.typeRooms });
    if (s.budget && f !== null) { const d = f - s.budget.pct; if (Math.abs(d) >= BUDGET_POINTS) add(d > 0 ? 'BUDGET_UP' : 'BUDGET_DOWN', d > 0 ? 5 : -5, { m: s.budget.month, q: s.budget.pct, p: f }); }
  }
  if (s.pace) { const d = s.pace.now - s.pace.then; if (Math.abs(d) >= PACE_MIN && Math.abs(d) * 100 >= s.pace.then * PACE_PCT) add(d > 0 ? 'PACE_UP' : 'PACE_DOWN', d > 0 ? 5 : -5, { n: s.pace.now, u: s.pace.then }); }
  if (s.lost >= LOST_SOME) add('LOST', s.lost >= LOST_MANY ? 10 : 5, { n: s.lost });
  const sum = r.reduce((t, x) => t + x.pct, 0); const pct = Math.max(-MAX_PCT, Math.min(MAX_PCT, sum));
  return pct < 0 && s.lead > CUT_WITHIN ? { pct: 0, reasons: [] } : { pct, reasons: pct === 0 ? [] : r };
}

/** A percentage on a price, to a round figure: 100 on a price of 10,000 or more, 10 from 1,000, else 1. */
export function priced(usual: bigint, pct: number, unit: bigint): bigint {
  if (pct === 0) return usual;
  const step = usual >= 10_000n * unit ? 100n * unit : usual >= 1_000n * unit ? 10n * unit : unit; const v = usual * BigInt(100 + pct);
  const out = ((v + 50n * step) / (100n * step)) * step; return out > 0n ? out : usual;
}
const abs = (x: bigint) => (x < 0n ? -x : x);
const near = (a: bigint, b: bigint, usual: bigint) => abs(a - b) * 100n < usual * NEAR_PCT;

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'an amount like 12500');
const Ask = z.object({ planId: uuid.optional() });
export const DecideSuggestions = z.object({
  planId: uuid, decision: z.enum(['ACCEPT', 'CHANGE', 'TURN_DOWN']), note: z.string().trim().min(1).max(300).optional(),
  /** As they were on the screen: a figure that has moved since is refused, so nobody approves a price they did not see. */
  items: z.array(z.object({ roomTypeId: uuid, date: businessDate, current: amount, suggested: amount }).strict()).min(1).max(400),
  amount: amount.optional(),
}).strict().superRefine((v, ctx) => {
  if ((v.decision === 'CHANGE') !== (v.amount !== undefined)) ctx.addIssue({ code: 'custom', path: ['amount'], message: 'Give a price when you change a suggestion, and only then' });
  if (v.decision === 'CHANGE' && v.items.length !== 1) ctx.addIssue({ code: 'custom', path: ['items'], message: 'Change one suggestion at a time' });
  if (new Set(v.items.map((i) => `${i.roomTypeId}|${i.date}`)).size !== v.items.length) ctx.addIssue({ code: 'custom', path: ['items'], message: 'The same night is listed twice' });
});

interface Suggestion { roomTypeId: string; date: string; lead: number; usual: bigint; current: bigint; suggested: bigint; reasons: Reason[]; left: number; rooms: number }

@Injectable()
export class SuggestionsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(RatesService) private readonly rates: RatesService, @Inject(AuditService) private readonly audit: AuditService) {}

  private async prop(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['currency', 'business_date']).where('id', '=', id).executeTakeFirst();
    if (!p?.business_date) throw fail(404, 'NOT_FOUND', 'Property not found');
    return { cur: p.currency, bd: p.business_date };
  }
  /** The rates a suggestion can move: those priced by themselves and sold to everyone. Rates that follow one of them move with it. */
  private plans(trx: Trx, propertyId: string) {
    return trx.selectFrom('rate_plan').select(['id', 'name', 'audience']).where('property_id', '=', propertyId).where('kind', '=', 'BASE').where('audience', '=', 'PUBLIC').where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
  }

  private async work(trx: Trx, propertyId: string, plan: { id: string; audience: string }, bd: string, cur: string) {
    const t = currentTenant().tenantId; const end = addDays(bd, HORIZON); const last = addDays(end, -1); const span = { trx, tenantId: t, propertyId };
    const types = await trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
    const inv = (await sql<{ rt: string; d: string; rooms: number; sold: number; held: number; group: number }>`SELECT room_type_id AS rt, business_date::text AS d, (physical - out_of_order - out_of_service)::int AS rooms, (reserved + blocked)::int AS sold, held::int AS held, blocked::int AS "group"
      FROM inventory_day WHERE tenant_id = ${t} AND property_id = ${propertyId} AND business_date >= ${bd}::date AND business_date < ${end}::date`.execute(trx)).rows;
    const byType = new Map(inv.map((x) => [`${x.rt}|${x.d}`, x])); const group = new Map<string, number>(); for (const x of inv) group.set(x.d, (group.get(x.d) ?? 0) + x.group);
    const books = await booksNow({ ...span, from: bd, to: addDays(last, 3) }); const sell = await sellable({ ...span, from: bd, to: last }); const { stats } = await typicalPickup(trx, t, propertyId, bd);
    // last year's books as they stood 52 weeks ago, or up to a week before that when that night's were not saved
    const ly = addDays(bd, -364);
    const snap = (await sql<{ d: string }>`SELECT snapshot_date::text AS d FROM booking_snapshot_run WHERE tenant_id = ${t} AND property_id = ${propertyId} AND snapshot_date BETWEEN ${addDays(ly, -7)}::date AND ${ly}::date ORDER BY snapshot_date DESC LIMIT 1`.execute(trx)).rows[0]?.d;
    const then = new Map(!snap ? [] : (await sql<{ d: string; n: number }>`SELECT stay_date::text AS d, sum(rooms)::int AS n FROM booking_snapshot WHERE tenant_id = ${t} AND property_id = ${propertyId} AND snapshot_date = ${snap}::date AND stay_date BETWEEN ${ly}::date AND ${addDays(ly, HORIZON + 3)}::date GROUP BY 1`.execute(trx)).rows.map((x) => [x.d, x.n] as const));
    const lost = new Map((await sql<{ d: string; n: number }>`SELECT g.d::date::text AS d, count(DISTINCT (q.user_id, q.searched_on, q.arrival, q.departure))::int AS n FROM quote_denial q CROSS JOIN LATERAL generate_series(greatest(q.arrival, ${bd}::date), least(q.departure - 1, ${last}::date), '1 day') AS g(d)
      WHERE q.tenant_id = ${t} AND q.property_id = ${propertyId} AND q.searched_on >= ${addDays(bd, -LOST_DAYS)}::date AND q.departure > ${bd}::date AND q.arrival < ${end}::date GROUP BY 1`.execute(trx)).rows.map((x) => [x.d, x.n]));
    const budget = new Map((await sql<{ m: string; p: number }>`SELECT to_char(month, 'YYYY-MM') AS m, occupancy_pct::float AS p FROM budget_month WHERE tenant_id = ${t} AND property_id = ${propertyId} AND occupancy_pct IS NOT NULL AND month >= date_trunc('month', ${bd}::date) AND month < ${end}::date`.execute(trx)).rows.map((x) => [x.m, x.p]));
    const occRules = rulesFor(await liveRules(trx, propertyId), plan).filter((r) => r.kind === 'OCCUPANCY');
    const decided = new Map((await sql<{ rt: string; d: string; decision: string; usual: string; before: string; suggested: string; final: string | null }>`SELECT DISTINCT ON (room_type_id, business_date) room_type_id AS rt, business_date::text AS d, decision, usual_minor::text AS usual, before_minor::text AS before, suggested_minor::text AS suggested, final_minor::text AS final
      FROM rate_suggestion_decision WHERE tenant_id = ${t} AND property_id = ${propertyId} AND rate_plan_id = ${plan.id} AND business_date >= ${bd}::date ORDER BY room_type_id, business_date, decided_at DESC`.execute(trx)).rows.map((x) => [`${x.rt}|${x.d}`, x]));
    const night = (d: string) => {
      const lead = Math.round((Date.parse(d) - Date.parse(bd)) / 86_400_000); const cap = sell.get(d) ?? 0; const st = stats[bucketOf(lead)]; const on = (books.get(d)?.n ?? 0) + (group.get(d) ?? 0);
      const share = (n: number) => (cap > 0 ? Math.round((Math.min(cap, Math.max(0, n)) * 100) / cap) : 0); let pace: Signals['pace'] = null;
      if (snap) { pace = { now: 0, then: 0 }; for (let i = -3; i <= 3; i++) { const x = addDays(d, i); if (x < bd) continue; pace.now += books.get(x)?.n ?? 0; pace.then += then.get(addDays(x, -364)) ?? 0; } }
      const m = d.slice(0, 7); const b = budget.get(m);
      return { lead, forecastPct: st && st.n >= MIN_SAMPLES ? share(on + st.sum / st.n) : null, bookedPct: share(on), pace, lost: lost.get(d) ?? 0, budget: b === undefined ? null : { month: m, pct: b },
        occupancyRule: occRules.some((r) => (!r.validFrom || r.validFrom <= d) && (!r.validTo || d <= r.validTo)) };
    };
    const nights = new Map<string, ReturnType<typeof night>>(); const out: Suggestion[] = []; const unit = 10n ** BigInt(Money.exponent(cur));
    for (const n of await this.rates.nightPrices(trx, propertyId, plan.id, bd, end, types.map((x) => x.id))) {
      const i = byType.get(`${n.roomTypeId}|${n.date}`); if (!i || n.minor <= 0n || i.rooms - i.sold - i.held <= 0) continue;            // nothing left to sell, or no price to move
      const s = nights.get(n.date) ?? night(n.date); nights.set(n.date, s);
      const was = decided.get(`${n.roomTypeId}|${n.date}`); const stands = was && n.minor === BigInt(was.final ?? was.before);              // the price is still the one that decision left
      const usual = stands ? BigInt(was.usual) : n.minor; const w = weigh({ ...s, typeSold: i.sold, typeRooms: i.rooms }); const target = priced(usual, w.pct, unit);
      if (near(target, n.minor, usual) || (stands && near(target, BigInt(was.suggested), usual))) continue;                                 // already there, or already decided
      out.push({ roomTypeId: n.roomTypeId, date: n.date, lead: s.lead, usual, current: n.minor, suggested: target, reasons: w.pct === 0 ? [{ code: 'BACK', pct: 0, v: {} }] : w.reasons, left: i.rooms - i.sold - i.held, rooms: i.rooms });
    }
    const order = new Map(types.map((x, k) => [x.id, k])); out.sort((a, b) => a.date.localeCompare(b.date) || order.get(a.roomTypeId)! - order.get(b.roomTypeId)!);
    const all = [...nights.values()];
    return { types, out, basis: { forecast: all.some((x) => x.forecastPct !== null), lastYear: !!snap, budget: budget.size > 0, occupancyRule: all.some((x) => x.occupancyRule) } };
  }

  list(propertyId: string, q: unknown) {
    const i = parse(Ask, q);
    return this.tdb.tx(async (trx) => {
      const { cur, bd } = await this.prop(trx, propertyId); const plans = await this.plans(trx, propertyId); const plan = i.planId ? plans.find((p) => p.id === i.planId) : plans[0];
      if (i.planId && !plan) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
      const head = { businessDate: bd, currency: cur, horizonDays: HORIZON, maxPct: MAX_PCT, plans: plans.map((p) => ({ id: p.id, name: p.name })), planId: plan?.id ?? null };
      if (!plan) return { ...head, followers: [], basis: { forecast: false, lastYear: false, budget: false, occupancyRule: false }, items: [], decided: [] };
      const w = await this.work(trx, propertyId, plan, bd, cur); const name = new Map(w.types.map((x) => [x.id, x.name])); const m = (v: bigint | string) => Money.ofMinor(BigInt(v), cur).toDecimalString();
      const followers = await trx.selectFrom('rate_plan').select('name').where('parent_rate_plan_id', '=', plan.id).where('status', '=', 'ACTIVE').orderBy('name').execute();
      const past = await trx.selectFrom('rate_suggestion_decision as d').innerJoin('room_type as rt', (j) => j.onRef('rt.id', '=', 'd.room_type_id').onRef('rt.tenant_id', '=', 'd.tenant_id')).innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'd.decided_by').onRef('u.tenant_id', '=', 'd.tenant_id'))
        .select(['d.id', 'd.business_date', 'd.decision', 'd.before_minor', 'd.suggested_minor', 'd.final_minor', 'd.note', 'd.decided_at', 'rt.name as type', 'u.full_name as who']).where('d.property_id', '=', propertyId).where('d.rate_plan_id', '=', plan.id).orderBy('d.decided_at', 'desc').limit(30).execute();
      return { ...head, followers: followers.map((f) => f.name), basis: w.basis,
        items: w.out.map((s) => ({ roomTypeId: s.roomTypeId, roomType: name.get(s.roomTypeId)!, date: s.date, lead: s.lead, usual: m(s.usual), current: m(s.current), suggested: m(s.suggested), up: s.suggested > s.current,
          changePct: Math.round(Number(((s.suggested - s.current) * 1000n) / s.current)) / 10, left: s.left, rooms: s.rooms, reasons: s.reasons, ...this.range(s.usual, m) })),
        decided: past.map((d) => ({ id: d.id, date: d.business_date, roomType: d.type, decision: d.decision, before: m(d.before_minor), suggested: m(d.suggested_minor), final: d.final_minor === null ? null : m(d.final_minor), note: d.note, by: d.who, at: d.decided_at })) };
    });
  }
  private bounds(usual: bigint) { return { lo: (usual * BigInt(100 - MAX_PCT) + 99n) / 100n, hi: (usual * BigInt(100 + MAX_PCT)) / 100n }; }
  private range(usual: bigint, m: (v: bigint) => string) { const b = this.bounds(usual); return { lowest: m(b.lo), highest: m(b.hi) }; }

  /** Accepts, changes or turns down suggestions, all of them or none. An accepted price is a single-date price on the rate, as one set by hand and approved would be. */
  decide(propertyId: string, body: unknown) {
    const i = parse(DecideSuggestions, body); const t = currentTenant();
    return this.tdb.tx(async (trx) => {
      const { cur, bd } = await this.prop(trx, propertyId); const plan = (await this.plans(trx, propertyId)).find((p) => p.id === i.planId);
      if (!plan) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
      await trx.selectFrom('rate_plan').select('id').where('id', '=', plan.id).forNoKeyUpdate().execute();                                      // one person's decisions at a time on a rate
      const minor = (a: string) => { try { return Money.parse(a, cur).minor; } catch { throw fail(422, 'PRICE_INVALID', `${a} is not an amount in ${cur}`); } };
      const now = new Map((await this.work(trx, propertyId, plan, bd, cur)).out.map((s) => [`${s.roomTypeId}|${s.date}`, s]));
      const picked = i.items.map((x) => ({ x, s: now.get(`${x.roomTypeId}|${x.date}`) }));
      const moved = picked.filter(({ x, s }) => !s || s.current !== minor(x.current) || s.suggested !== minor(x.suggested));
      if (moved.length) throw fail(409, 'SUGGESTION_MOVED', 'Some of these suggestions have changed since you opened the list. Nothing was changed; look at them again.', { nights: moved.map(({ x }) => ({ roomTypeId: x.roomTypeId, date: x.date })) });
      const own = i.amount === undefined ? null : minor(i.amount);
      for (const { s } of picked as Array<{ s: Suggestion }>) {
        if (own !== null) {
          const b = this.bounds(s.usual); if (own < b.lo || own > b.hi) throw fail(422, 'PRICE_OUT_OF_RANGE', `Here a price stays within ${MAX_PCT}% of the usual one: ${Money.ofMinor(b.lo, cur).toDecimalString()} to ${Money.ofMinor(b.hi, cur).toDecimalString()}. For another price, send it for approval in Seasons and closures.`);
        }
        const final = i.decision === 'TURN_DOWN' ? null : own ?? s.suggested; const decision = final === null ? 'TURNED_DOWN' as const : final === s.suggested ? 'ACCEPTED' as const : 'CHANGED' as const;
        const d = await trx.insertInto('rate_suggestion_decision').values({ tenant_id: t.tenantId, property_id: propertyId, rate_plan_id: plan.id, room_type_id: s.roomTypeId, business_date: s.date, decision, usual_minor: s.usual.toString(), before_minor: s.current.toString(),
          suggested_minor: s.suggested.toString(), final_minor: final === null ? null : final.toString(), reasons: JSON.stringify(s.reasons), note: i.note ?? null, decided_by: t.actorId! }).returning('id').executeTakeFirstOrThrow();
        if (final !== null && final !== s.current) await this.rates.overridesIn(trx, propertyId, plan.id, { roomTypeId: s.roomTypeId, from: s.date, to: addDays(s.date, 1), amount: Money.ofMinor(final, cur).toDecimalString(), dryRun: false, confirmWarnings: true });
        await this.audit.record(trx, { action: `rate.suggestion_${decision.toLowerCase()}`, resourceType: 'rate_suggestion', resourceId: d.id, propertyId, before: { price: Money.ofMinor(s.current, cur).toDecimalString() },
          after: { planId: plan.id, roomTypeId: s.roomTypeId, date: s.date, suggested: Money.ofMinor(s.suggested, cur).toDecimalString(), price: final === null ? null : Money.ofMinor(final, cur).toDecimalString() }, note: i.note });
      }
      return { decided: picked.length };
    });
  }
}

@Controller('v1/properties/:propertyId/rate-suggestions')
export class SuggestionsController {
  constructor(@Inject(SuggestionsService) private readonly svc: SuggestionsService) {}
  @Get() @RequirePermission('rate.manage', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query() q: unknown) { return this.svc.list(pid, q); }
  @Post('decisions') @RequirePermission('rate.approve', P) @HttpCode(200) decide(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.decide(pid, b); }
}
