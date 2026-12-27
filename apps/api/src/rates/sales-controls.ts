import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 1, work package A7 (docs/opera-gap-analysis/01-phase-1-plan.md): sell limits per rate plan and night, on every channel or one, and promotion codes
 * with dates, a limit on use and the plans they open. The quote checks both; a booking checks them again and uses up one use of the code.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const CHANNELS = ['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE', 'AGENT'] as const;
const addDays = (d: string, n: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

export const SellLimit = z.object({ from: businessDate, to: businessDate, maxRooms: z.number().int().min(0).max(1000), channel: z.enum(CHANNELS).nullish() }).strict()
  .refine((v) => v.to >= v.from, 'The last night must be on or after the first');
export const PromoCode = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,24}$/, '3 to 24 letters, digits, - or _'), name: z.string().trim().min(2).max(80),
  discountPct: z.number().min(0).max(100).multipleOf(0.01).default(0), planIds: z.array(uuid).min(1).max(50),
  stayFrom: businessDate, stayTo: businessDate, bookUntil: businessDate.nullish(), maxUses: z.number().int().min(1).max(100000).nullish(),
}).strict().refine((v) => v.stayTo >= v.stayFrom, 'The last night must be on or after the first');
export const PromoUpdate = z.object({ status: z.enum(['ACTIVE', 'PAUSED']).optional(), name: z.string().trim().min(2).max(80).optional(), bookUntil: businessDate.nullish(), maxUses: z.number().int().min(1).max(100000).nullish() }).strict();

export interface Promo { id: string; code: string; name: string; bp: number; planIds: Set<string> }

@Injectable()
export class SalesControlsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async plan(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('rate_plan').select(['id', 'name']).where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
    return r;
  }

  // ───────── sell limits ─────────
  async limits(propertyId: string, planId: string) {
    return this.tdb.tx(async (trx) => {
      await this.plan(trx, propertyId, planId);
      const rows = await trx.selectFrom('rate_plan_sell_limit').selectAll().where('property_id', '=', propertyId).where('rate_plan_id', '=', planId).orderBy('from_date').execute();
      const sold = await this.soldNights(trx, propertyId, [planId], rows.length ? rows[0]!.from_date : '2000-01-01', rows.length ? addDays(rows.reduce((m, r) => (r.to_date > m ? r.to_date : m), rows[0]!.to_date), 1) : '2000-01-02');
      return { items: rows.map((r) => {
        let most = 0;
        for (let d = r.from_date; d <= r.to_date; d = addDays(d, 1)) most = Math.max(most, sold.filter((s) => s.d === d && (!r.channel || s.channel === r.channel)).reduce((a, s) => a + s.n, 0));
        return { id: r.id, from: r.from_date, to: r.to_date, channel: r.channel, maxRooms: r.max_rooms, mostSold: most };
      }) };
    });
  }
  async addLimit(propertyId: string, planId: string, body: unknown) {
    const i = parse(SellLimit, body);
    if (addDays(i.from, 730) < i.to) throw fail(422, 'VALIDATION_FAILED', 'A sell limit covers at most two years');
    return this.tdb.tx(async (trx) => {
      const pl = await this.plan(trx, propertyId, planId);
      const row = await trx.insertInto('rate_plan_sell_limit').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, from_date: i.from, to_date: i.to, channel: i.channel ?? null, max_rooms: i.maxRooms, created_by: me() })
        .returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'rate_plan.sell_limit_set', resourceType: 'rate_plan', resourceId: planId, propertyId, after: { plan: pl.name, from: i.from, to: i.to, channel: i.channel ?? 'ALL', maxRooms: i.maxRooms } });
      return { id: row.id, from: row.from_date, to: row.to_date, channel: row.channel, maxRooms: row.max_rooms };
    });
  }
  async removeLimit(propertyId: string, planId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.deleteFrom('rate_plan_sell_limit').where('id', '=', id).where('property_id', '=', propertyId).where('rate_plan_id', '=', planId).returningAll().executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'Sell limit not found');
      await this.audit.record(trx, { action: 'rate_plan.sell_limit_removed', resourceType: 'rate_plan', resourceId: planId, propertyId, before: { from: r.from_date, to: r.to_date, channel: r.channel ?? 'ALL', maxRooms: r.max_rooms } });
      return { removed: true };
    });
  }

  /** Rooms sold on these plans, night by night and channel by channel (options, confirmed and in-house rooms), leaving out the room line `except`. */
  private async soldNights(trx: Trx, propertyId: string, planIds: string[], from: string, to: string, except: string | null = null) {
    if (!planIds.length) return [];
    return (await sql<{ plan: string; channel: string; d: string; n: number }>`SELECT rr.rate_plan_id AS plan, r.channel, (rr.arrival + g)::text AS d, count(*)::int AS n
      FROM reservation_room rr JOIN reservation r ON r.tenant_id = rr.tenant_id AND r.id = rr.reservation_id CROSS JOIN LATERAL generate_series(0, rr.departure - rr.arrival - 1) g
      WHERE rr.tenant_id = ${currentTenant().tenantId} AND rr.property_id = ${propertyId} AND rr.rate_plan_id = ANY(${planIds}::uuid[]) AND rr.status IN ('OPTION','CONFIRMED','CHECKED_IN')
        AND rr.arrival + g >= ${from}::date AND rr.arrival + g < ${to}::date AND rr.id IS DISTINCT FROM ${except}::uuid GROUP BY 1, 2, 3`.execute(trx)).rows;
  }

  /**
   * The plans that have sold all the rooms a limit allows on a night of this stay, for this channel. With `lock` (when a booking is being made) sales on a
   * limited plan are taken one at a time, so two desks cannot both sell the last room the limit allows. `o.line` is a room being changed: it does not count
   * against itself. `o.more` are rooms of the same request on the same plan already counted (one booking of several rooms): they count as sold.
   */
  async limitReasons(trx: Trx, propertyId: string, planIds: string[], channel: string, arrival: string, departure: string, lock = false,
    o: { line?: string; more?: Array<{ arrival: string; departure: string }> } = {}): Promise<Map<string, Array<{ code: string; message: string }>>> {
    const out = new Map<string, Array<{ code: string; message: string }>>();
    if (!planIds.length) return out;
    const lims = await trx.selectFrom('rate_plan_sell_limit').selectAll().where('property_id', '=', propertyId).where('rate_plan_id', 'in', planIds)
      .where('from_date', '<', departure).where('to_date', '>=', arrival).where((eb) => eb.or([eb('channel', 'is', null), eb('channel', '=', channel)])).execute();
    if (!lims.length) return out;
    const limited = [...new Set(lims.map((l) => l.rate_plan_id))].sort();
    if (lock) for (const id of limited) await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sell-limit:${id}`}, 0))`.execute(trx);
    const sold = await this.soldNights(trx, propertyId, limited, arrival, departure, o.line ?? null);
    for (const l of lims) {
      for (let d = arrival < l.from_date ? l.from_date : arrival; d < departure && d <= l.to_date; d = addDays(d, 1)) {
        const n = sold.filter((s) => s.plan === l.rate_plan_id && s.d === d && (!l.channel || s.channel === l.channel)).reduce((a, s) => a + s.n, 0)
          + (o.more ?? []).filter((m) => m.arrival <= d && d < m.departure).length;
        if (n >= l.max_rooms && !out.has(l.rate_plan_id)) out.set(l.rate_plan_id, [{ code: 'SELL_LIMIT_REACHED', message: `This rate has sold all the rooms it may sell on ${d}` }]);
      }
    }
    return out;
  }

  // ───────── promotion codes ─────────
  private promoDto(x: Selectable<DB['promo_code']>, plans: Map<string, string>) {
    return { id: x.id, code: x.code, name: x.name, discountPct: x.discount_bp / 100, plans: x.plan_ids.map((id) => ({ id, name: plans.get(id) ?? '?' })), stayFrom: x.stay_from, stayTo: x.stay_to,
      bookUntil: x.book_until, maxUses: x.max_uses, used: x.used, status: x.status };
  }
  async promos(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('promo_code').selectAll().where('property_id', '=', propertyId).orderBy('status').orderBy('code').execute();
      const plans = new Map((await trx.selectFrom('rate_plan').select(['id', 'name']).where('property_id', '=', propertyId).execute()).map((p) => [p.id, p.name]));
      return { items: rows.map((r) => this.promoDto(r, plans)) };
    });
  }
  async addPromo(propertyId: string, body: unknown) {
    const i = parse(PromoCode, body);
    return this.tdb.tx(async (trx) => {
      const plans = await trx.selectFrom('rate_plan').select(['id', 'name']).where('property_id', '=', propertyId).where('id', 'in', i.planIds).execute();
      if (plans.length !== new Set(i.planIds).size) throw fail(422, 'REFERENCE_INVALID', 'A rate plan of this code is not one of this branch');
      const taken = await trx.selectFrom('promo_code').select('id').where('property_id', '=', propertyId).where('code', '=', i.code).executeTakeFirst();
      if (taken) throw fail(409, 'PROMO_CODE_TAKEN', `There is already a promotion with the code ${i.code}`);
      const row = await trx.insertInto('promo_code').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, code: i.code, name: i.name, discount_bp: Math.round(i.discountPct * 100), plan_ids: [...new Set(i.planIds)],
        stay_from: i.stayFrom, stay_to: i.stayTo, book_until: i.bookUntil ?? null, max_uses: i.maxUses ?? null, created_by: me() }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'promo_code.create', resourceType: 'promo_code', resourceId: row.id, propertyId, after: { code: i.code, discountPct: i.discountPct, plans: plans.map((p) => p.name), stayFrom: i.stayFrom, stayTo: i.stayTo, maxUses: i.maxUses ?? null } });
      return this.promoDto(row, new Map(plans.map((p) => [p.id, p.name])));
    });
  }
  async updatePromo(propertyId: string, id: string, body: unknown) {
    const i = parse(PromoUpdate, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('promo_code').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!before) throw fail(404, 'NOT_FOUND', 'Promotion not found');
      if (i.maxUses != null && i.maxUses < before.used) throw fail(422, 'PROMO_LIMIT_BELOW_USED', `This code has already been used ${before.used} times`);
      const set: Record<string, unknown> = { updated_at: sql`now()` };
      if (i.status !== undefined) set.status = i.status;
      if (i.name !== undefined) set.name = i.name;
      if (i.bookUntil !== undefined) set.book_until = i.bookUntil;
      if (i.maxUses !== undefined) set.max_uses = i.maxUses;
      const row = await trx.updateTable('promo_code').set(set as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'promo_code.update', resourceType: 'promo_code', resourceId: id, propertyId, before: { status: before.status, maxUses: before.max_uses, bookUntil: before.book_until }, after: { status: row.status, maxUses: row.max_uses, bookUntil: row.book_until } });
      const plans = new Map((await trx.selectFrom('rate_plan').select(['id', 'name']).where('property_id', '=', propertyId).execute()).map((p) => [p.id, p.name]));
      return this.promoDto(row, plans);
    });
  }

  /** The promotion a quote asks for, checked: it is running, it may be booked today, every night of the stay is in its dates, and it is not used up. */
  async resolvePromo(trx: Trx, propertyId: string, code: string, today: string, arrival: string, departure: string): Promise<Promo> {
    const r = await trx.selectFrom('promo_code').selectAll().where('property_id', '=', propertyId).where('code', '=', code.trim().toUpperCase()).executeTakeFirst();
    if (!r || r.status !== 'ACTIVE') throw fail(422, 'PROMO_UNKNOWN', 'There is no running promotion with this code');
    if (r.book_until && today > r.book_until) throw fail(422, 'PROMO_ENDED', `This promotion could be booked until ${r.book_until}`);
    if (arrival < r.stay_from || addDays(departure, -1) > r.stay_to) throw fail(422, 'PROMO_DATES', `This promotion is for nights from ${r.stay_from} to ${r.stay_to}`);
    if (r.max_uses !== null && r.used >= r.max_uses) throw fail(422, 'PROMO_USED_UP', 'This promotion has been used as many times as it may be');
    return { id: r.id, code: r.code, name: r.name, bp: r.discount_bp, planIds: new Set(r.plan_ids) };
  }

  /** A booking uses the promotion once; refused if it ended or was used up since the quote. */
  async usePromo(trx: Trx, propertyId: string, id: string, today: string) {
    const r = await sql<{ code: string }>`UPDATE promo_code SET used = used + 1, updated_at = now() WHERE tenant_id = ${currentTenant().tenantId} AND id = ${id} AND property_id = ${propertyId} AND status = 'ACTIVE'
      AND (max_uses IS NULL OR used < max_uses) AND (book_until IS NULL OR book_until >= ${today}::date) RETURNING code`.execute(trx);
    if (!r.rows[0]) throw fail(409, 'PROMO_USED_UP', 'This promotion ended or was used up since the quote. Search again.');
    return { id, code: r.rows[0].code };
  }
}

/**
 * The nights a booking's promotion is for, when the discount on this room line came from it: a night moved or added outside them is not the promotion's to
 * discount. Null when the line's discount is not a promotion's.
 */
export async function promoNights(trx: Trx, promoCodeId: string | null, line: object): Promise<{ code: string; from: string; to: string } | null> {
  if (!promoCodeId || (line as { discount_code?: string | null }).discount_code !== 'PROMO') return null;
  const r = await trx.selectFrom('promo_code').select(['code', 'stay_from', 'stay_to']).where('id', '=', promoCodeId).executeTakeFirst();
  return r ? { code: r.code, from: r.stay_from, to: r.stay_to } : null;
}

@Controller('v1/properties/:propertyId')
export class SalesControlsController {
  constructor(@Inject(SalesControlsService) private readonly svc: SalesControlsService) {}
  @Get('rate-plans/:planId/sell-limits') @RequirePermission('reservation.view', P) limits(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('planId', new ParseUUIDPipe()) plan: string) { return this.svc.limits(pid, plan); }
  @Post('rate-plans/:planId/sell-limits') @RequirePermission('rate.manage', P) addLimit(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('planId', new ParseUUIDPipe()) plan: string, @Body() b: unknown) { return this.svc.addLimit(pid, plan, b); }
  @Delete('rate-plans/:planId/sell-limits/:id') @RequirePermission('rate.manage', P) @HttpCode(200)
  removeLimit(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('planId', new ParseUUIDPipe()) plan: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.removeLimit(pid, plan, id); }
  @Get('promo-codes') @RequirePermission('rate.manage', P) promos(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.promos(pid); }
  @Post('promo-codes') @RequirePermission('rate.manage', P) addPromo(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.addPromo(pid, b); }
  @Patch('promo-codes/:id') @RequirePermission('rate.manage', P) updatePromo(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.updatePromo(pid, id, b); }
}
