import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import type { PricingRule } from '@hos/rates';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2 D6 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): pricing rules that move a rate with the hotel's occupancy and with the length of the
 * stay. A rule moves the room charge of a night by a percentage or an amount; of the rules of one kind that are reached, the one with the highest
 * threshold applies, occupancy first and then length of stay (packages/rates applyRules). A rule is written as a draft and goes live only when a different
 * person with the right to approve rate changes approves it, as seasons do; a live rule is never edited, only switched off.
 */
type Trx = Transaction<DB>;
type Row = Selectable<DB['pricing_rule']>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };

/** A percentage up or down (−90 to +300, two decimals), or an amount per night up or down ("-500", "1500.50"). */
const signedMoney = z.string().regex(/^-?\d{1,9}(\.\d{1,2})?$/, 'an amount like 1500 or -500');
const shape = {
  name: z.string().trim().min(2).max(80), kind: z.enum(['OCCUPANCY', 'LENGTH_OF_STAY']), threshold: z.number().int().min(0).max(100),
  adjustPct: z.number().min(-90).max(300).refine((v) => v !== 0 && Math.round(v * 100) === v * 100, 'a percentage with at most two decimals, not 0').nullish(),
  adjustAmount: signedMoney.refine((v) => Number(v) !== 0, 'not 0').nullish(),
  planIds: z.array(uuid).max(50).default([]), validFrom: businessDate.nullish(), validTo: businessDate.nullish(),
};
const sane = (v: { kind?: string; threshold?: number; adjustPct?: number | null; adjustAmount?: string | null; validFrom?: string | null; validTo?: string | null }, ctx: z.RefinementCtx) => {
  if (v.kind === 'LENGTH_OF_STAY' && v.threshold !== undefined && (v.threshold < 2 || v.threshold > 90)) ctx.addIssue({ code: 'custom', path: ['threshold'], message: 'A length-of-stay rule starts at 2 to 90 nights' });
  if ((v.adjustPct == null) === (v.adjustAmount == null)) ctx.addIssue({ code: 'custom', path: ['adjustPct'], message: 'Give a percentage or an amount, not both' });
  if (v.validFrom && v.validTo && v.validTo < v.validFrom) ctx.addIssue({ code: 'custom', path: ['validTo'], message: 'The last night must be on or after the first' });
};
export const CreatePricingRule = z.object(shape).strict().superRefine(sane);
export const UpdatePricingRule = z.object({ ...shape, version: z.number().int() }).strict().superRefine(sane);
export const SwitchOffRule = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

/** The rules that are live at a property. */
export async function liveRules(trx: Trx, propertyId: string): Promise<Row[]> {
  return trx.selectFrom('pricing_rule').selectAll().where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('created_at').execute();
}

/** The live rules that move a plan, in the engine's terms: those that list it, and, with no plans listed, every public plan. Percentages round to the whole currency unit. */
export function rulesFor(rows: readonly Row[], plan: { id: string; audience: string }): PricingRule[] {
  return rows.filter((r) => (r.plan_ids.length ? r.plan_ids.includes(plan.id) : plan.audience === 'PUBLIC')).map((r) => ({
    id: r.id, name: r.name, kind: r.kind, threshold: r.threshold, adjustType: r.adjust_type,
    adjustValue: r.adjust_type === 'PERCENT' ? BigInt(r.adjust_bp!) : BigInt(r.adjust_minor!), validFrom: r.valid_from, validTo: r.valid_to, roundToMinor: 100n,
  }));
}

/**
 * The share of the hotel's rooms sold on each night from `from` to before `to`, in basis points (rounded down, so a threshold is reached only when it
 * truly is): rooms booked (confirmed and in house) and held in group blocks, over the rooms in service, all room types together. `exceptLineId` takes
 * a booking line's own nights out, so a booking that is priced again (dates or room changed) is not priced against itself.
 */
export async function occupancyBp(trx: Trx, propertyId: string, from: string, to: string, exceptLineId?: string | null): Promise<Record<string, number>> {
  const t = currentTenant().tenantId;
  const rows = await sql<{ d: string; sold: number; rooms: number }>`SELECT i.business_date::text AS d, sum(i.reserved + i.blocked)::int AS sold, sum(i.physical - i.out_of_order - i.out_of_service)::int AS rooms
    FROM inventory_day i WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId} AND i.business_date >= ${from}::date AND i.business_date < ${to}::date GROUP BY 1`.execute(trx);
  const own = exceptLineId ? await trx.selectFrom('reservation_room').select(['arrival', 'departure', 'status']).where('id', '=', exceptLineId).where('property_id', '=', propertyId).executeTakeFirst() : null;
  const mine = own && (own.status === 'CONFIRMED' || own.status === 'CHECKED_IN') ? own : null;
  const out: Record<string, number> = {};
  for (const r of rows.rows) {
    const sold = r.sold - (mine && mine.arrival <= r.d && r.d < mine.departure ? 1 : 0);
    out[r.d] = r.rooms > 0 ? Math.max(0, Math.floor((sold * 10000) / r.rooms)) : 0;
  }
  return out;
}

@Injectable()
export class PricingRulesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async currency(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return p.currency;
  }
  private async names(trx: Trx, ids: readonly string[]) {
    const ids2 = [...new Set([...ids])];
    const u = ids2.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids2).execute() : [];
    return new Map(u.map((x) => [x.id, x.full_name]));
  }
  private async checkPlans(trx: Trx, propertyId: string, planIds: readonly string[]) {
    if (!planIds.length) return;
    const found = await trx.selectFrom('rate_plan').select('id').where('property_id', '=', propertyId).where('id', 'in', [...new Set(planIds)]).execute();
    if (found.length !== new Set(planIds).size) throw fail(422, 'NOT_FOUND', 'A rate plan listed is not one of this branch’s');
  }
  private values(i: z.infer<typeof CreatePricingRule>, cur: string) {
    return {
      name: i.name, kind: i.kind, threshold: i.threshold, adjust_type: i.adjustPct != null ? 'PERCENT' as const : 'FIXED' as const,
      adjust_bp: i.adjustPct != null ? Math.round(i.adjustPct * 100) : null,
      adjust_minor: i.adjustAmount != null ? (i.adjustAmount.startsWith('-') ? -Money.parse(i.adjustAmount.slice(1), cur).minor : Money.parse(i.adjustAmount, cur).minor).toString() : null,
      plan_ids: [...new Set(i.planIds)], valid_from: i.validFrom ?? null, valid_to: i.validTo ?? null,
    };
  }
  private dto(r: Row, cur: string, who: Map<string, string>, plans: Map<string, string>) {
    const amount = r.adjust_minor !== null ? BigInt(r.adjust_minor) : null;
    return {
      id: r.id, name: r.name, kind: r.kind, threshold: r.threshold, adjustPct: r.adjust_bp !== null ? r.adjust_bp / 100 : null,
      adjustAmount: amount !== null ? `${amount < 0n ? '-' : ''}${Money.ofMinor(amount < 0n ? -amount : amount, cur).toDecimalString()}` : null, currency: cur,
      plans: r.plan_ids.map((id) => ({ id, name: plans.get(id) ?? '?' })), validFrom: r.valid_from, validTo: r.valid_to, status: r.status,
      createdBy: { id: r.created_by, name: who.get(r.created_by) ?? null }, createdAt: r.created_at,
      approvedBy: r.approved_by ? { id: r.approved_by, name: who.get(r.approved_by) ?? null } : null, approvedAt: r.approved_at,
      offBy: r.off_by ? { id: r.off_by, name: who.get(r.off_by) ?? null } : null, offAt: r.off_at, offReason: r.off_reason, version: r.version,
    };
  }
  private async view(trx: Trx, propertyId: string, rows: Row[]) {
    const cur = await this.currency(trx, propertyId);
    const who = await this.names(trx, rows.flatMap((r) => [r.created_by, r.approved_by, r.off_by].filter((x): x is string => !!x)));
    const planIds = [...new Set(rows.flatMap((r) => r.plan_ids))];
    const plans = new Map((planIds.length ? await trx.selectFrom('rate_plan').select(['id', 'name']).where('id', 'in', planIds).execute() : []).map((p) => [p.id, p.name]));
    return rows.map((r) => this.dto(r, cur, who, plans));
  }
  private async row(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('pricing_rule').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Pricing rule not found');
    return r;
  }

  /** Live rules first, then drafts, then those switched off; occupancy rules before length of stay, as they apply. */
  list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('pricing_rule').selectAll().where('property_id', '=', propertyId)
        .orderBy(sql`CASE status WHEN 'ACTIVE' THEN 0 WHEN 'DRAFT' THEN 1 ELSE 2 END`).orderBy('kind', 'desc').orderBy('threshold').orderBy('created_at', 'desc').limit(200).execute();
      return { items: await this.view(trx, propertyId, rows) };
    });
  }

  create(propertyId: string, body: unknown) {
    const i = parse(CreatePricingRule, body);
    return this.tdb.tx(async (trx) => {
      const cur = await this.currency(trx, propertyId); await this.checkPlans(trx, propertyId, i.planIds);
      const r = await trx.insertInto('pricing_rule').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...this.values(i, cur), created_by: me() }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'pricing_rule.create', resourceType: 'pricing_rule', resourceId: r.id, propertyId, after: { name: r.name, kind: r.kind, threshold: r.threshold, adjustBp: r.adjust_bp, adjustMinor: r.adjust_minor } });
      return (await this.view(trx, propertyId, [r]))[0];
    });
  }

  update(propertyId: string, id: string, body: unknown) {
    const i = parse(UpdatePricingRule, body);
    return this.tdb.tx(async (trx) => {
      const cur = await this.currency(trx, propertyId); const r = await this.row(trx, propertyId, id);
      if (r.status !== 'DRAFT') throw fail(409, 'RULE_LIVE', 'Only a draft can be changed. Switch this rule off and write a new one.');
      if (r.version !== i.version) throw fail(409, 'STALE', 'Someone else changed this rule. Reload and try again.');
      await this.checkPlans(trx, propertyId, i.planIds);
      const n = await trx.updateTable('pricing_rule').set({ ...this.values(i, cur), version: r.version + 1, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'pricing_rule.update', resourceType: 'pricing_rule', resourceId: id, propertyId, before: { name: r.name, threshold: r.threshold, adjustBp: r.adjust_bp, adjustMinor: r.adjust_minor }, after: { name: n.name, threshold: n.threshold, adjustBp: n.adjust_bp, adjustMinor: n.adjust_minor } });
      return (await this.view(trx, propertyId, [n]))[0];
    });
  }

  /** A draft goes live. The person who wrote it cannot approve it. */
  approve(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.row(trx, propertyId, id);
      if (r.status !== 'DRAFT') throw fail(409, 'RULE_NOT_DRAFT', r.status === 'ACTIVE' ? 'This rule is already live.' : 'This rule was switched off.');
      if (r.created_by === me()) throw fail(403, 'SELF_APPROVAL', 'A different person must approve this rule');
      const n = await trx.updateTable('pricing_rule').set({ status: 'ACTIVE', approved_by: me(), approved_at: new Date(), version: r.version + 1, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'pricing_rule.approve', resourceType: 'pricing_rule', resourceId: id, propertyId, after: { name: n.name, status: 'ACTIVE' } });
      return (await this.view(trx, propertyId, [n]))[0];
    });
  }

  /** A draft or a live rule stops. Bookings already made keep the prices they were quoted. */
  switchOff(propertyId: string, id: string, body: unknown) {
    const i = parse(SwitchOffRule, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.row(trx, propertyId, id);
      if (r.status === 'OFF') throw fail(409, 'RULE_NOT_DRAFT', 'This rule was already switched off.');
      const n = await trx.updateTable('pricing_rule').set({ status: 'OFF', off_by: me(), off_at: new Date(), off_reason: i.reason, version: r.version + 1, updated_at: new Date() }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'pricing_rule.switch_off', resourceType: 'pricing_rule', resourceId: id, propertyId, before: { status: r.status }, after: { status: 'OFF', reason: i.reason } });
      return (await this.view(trx, propertyId, [n]))[0];
    });
  }
}

@Controller('v1/properties/:propertyId')
export class PricingRulesController {
  constructor(@Inject(PricingRulesService) private readonly svc: PricingRulesService) {}
  @Get('pricing-rules') @RequirePermission('reservation.view', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.list(pid); }
  @Post('pricing-rules') @RequirePermission('rate.manage', P) create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.create(pid, b); }
  @Patch('pricing-rules/:id') @RequirePermission('rate.manage', P) update(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.update(pid, id, b); }
  @Post('pricing-rules/:id/approve') @RequirePermission('rate.approve', P) @HttpCode(200) approve(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.approve(pid, id); }
  @Post('pricing-rules/:id/switch-off') @RequirePermission('rate.manage', P) @HttpCode(200) off(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.switchOff(pid, id, b); }
}
