import { canonical, sameRequest, usableApproval, type PricedRequest } from '../discounts/approval-store.js';
import { ForbiddenException, HttpException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import { decide } from '@hos/auth';
import type { DB } from '@hos/db';
import { Money, addDays, nightsOf } from '@hos/domain-types';
import { calendarNight, isCompanyRate, priceStay, soldThrough, type PriceBook, type RatePlanDef, type Restriction, type RoomTypeLimits } from '@hos/rates';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CompaniesService } from '../companies/companies.service.js';
import { TaxService } from '../tax/tax.service.js';
import { arrivalDay } from '../folio/leaving-date.js';
import { QuoteSigner } from './quote-signer.js';
import { SalesControlsService } from './sales-controls.js';
import { planPackageSnaps } from './packages.js';
import { liveRules, occupancyBp, rulesFor } from './pricing-rules.js';
import { fxOut, fxToday } from './currencies.js';
import { nightParts, nightTaxLines, type PackageSnap } from './package-split.js';
import { netNights } from './inclusive.js';
import { assertAgent } from '../reservations/agents.js';
import type { TaxVersionRule } from '../tax/engine.js';
import { nightBpFor, perNightDiscounts } from './night-discount.js';
import type * as S from './schemas.js';
import { isMember, memberByNumber } from '../loyalty/redemption.js';

type Trx = Transaction<DB>;
const stale = () => new HttpException({ code: 'VERSION_CONFLICT', message: 'This rate plan was changed by someone else. Reload and try again.' }, 412);
const minor = (amount: string, currency: string) => Money.parse(amount, currency).minor;
const fmt = (m: bigint | string, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
const WARN_CHANGE_PCT = 30n;

const noCommission = () => new UnprocessableEntityException({ code: 'NOT_COMMISSIONABLE', message: 'A rate that earns no commission has no commission percentage of its own.' });
const followsBase = () => new UnprocessableEntityException({ code: 'PRICES_FOLLOW_BASE', message: 'A derived plan’s prices come from its base plan: say on the base plan whether they include tax.' });
@Injectable()
export class RatesService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(SalesControlsService) private readonly sales: SalesControlsService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner,
    @Inject(TaxService) private readonly tax: TaxService,
    @Inject(CompaniesService) readonly companies: CompaniesService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async prop(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'currency', 'business_date', 'weekend_days', 'status', 'timezone']).where('id', '=', id).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }
  /**
   * The day a booking for `arrival` is made on, for its plan's booking-ahead limits: the branch's today. While last night's audit has not been run that is the
   * calendar's day (from 6 AM), not the business date still open; a guest who came in last night booked on that night, so its arrival counts as same-day.
   */
  private bookedOn(p: { business_date: string; timezone: string }, arrival: string): string {
    const today = arrivalDay({ businessDate: p.business_date, timezone: p.timezone, now: this.clock.now() });
    return arrival >= p.business_date && arrival < today ? arrival : today;
  }
  private async planRow(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('rate_plan').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Rate plan not found' });
    return r;
  }
  private toDef(r: Awaited<ReturnType<RatesService['planRow']>>, currency: string): RatePlanDef {
    return {
      id: r.id, code: r.code, name: r.name, kind: r.kind, mealPlan: r.meal_plan as RatePlanDef['mealPlan'], audience: r.audience, residency: r.residency,
      channels: r.channels as RatePlanDef['channels'], companyIds: r.company_ids, minLos: r.min_los, maxLos: r.max_los, minAdvanceDays: r.min_advance_days, maxAdvanceDays: r.max_advance_days,
      extraBedMinor: BigInt(r.extra_bed_minor), extraAdultMealMinor: BigInt(r.extra_adult_meal_minor), extraChildMealMinor: BigInt(r.extra_child_meal_minor),
      cancellationRule: r.cancellation_rule as RatePlanDef['cancellationRule'], noShowRule: r.no_show_rule as RatePlanDef['noShowRule'], depositRule: r.deposit_rule as RatePlanDef['depositRule'],
      validFrom: r.valid_from, validTo: r.valid_to, status: r.status, currency,
      derive: r.kind === 'DERIVED' ? { type: r.derive_type!, value: BigInt(r.derive_value!), roundToMinor: BigInt(r.derive_round_minor) } : undefined,
    };
  }
  private dto(r: Awaited<ReturnType<RatesService['planRow']>>, cur: string) {
    return {
      id: r.id, code: r.code, name: r.name, description: r.description, kind: r.kind, parentPlanId: r.parent_rate_plan_id,
      derive: r.kind === 'DERIVED' ? { type: r.derive_type, value: r.derive_type === 'PERCENT' ? Number(r.derive_value) : fmt(r.derive_value!, cur).amount, roundTo: fmt(BigInt(r.derive_round_minor), cur).amount } : null,
      mealPlan: r.meal_plan, audience: r.audience, residency: r.residency, channels: r.channels, companyIds: r.company_ids, minLos: r.min_los, maxLos: r.max_los,
      minAdvanceDays: r.min_advance_days, maxAdvanceDays: r.max_advance_days, extraBed: fmt(r.extra_bed_minor, cur), extraAdultMeal: fmt(r.extra_adult_meal_minor, cur), extraChildMeal: fmt(r.extra_child_meal_minor, cur),
      cancellationRule: r.cancellation_rule, noShowRule: r.no_show_rule, depositRule: r.deposit_rule, validFrom: r.valid_from, validTo: r.valid_to, status: r.status, sortOrder: r.sort_order, version: r.version, promoOnly: r.promo_only, pricesIncludeTax: r.prices_include_tax,
      commissionable: r.commissionable, commissionPct: r.commission_pct === null ? null : Number(r.commission_pct),
    };
  }

  // ───────── plans ─────────
  async createPlan(propertyId: string, i: z.infer<typeof S.CreatePlan>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const cur = p.currency;
      if (i.commissionable === false && i.commissionPct != null) throw noCommission();
      let kindCols: Record<string, unknown> = { kind: 'BASE', prices_include_tax: i.pricesIncludeTax ?? false };
      if (i.derive) {
        const parent = await this.planRow(trx, propertyId, i.derive.parentPlanId);
        if (parent.kind !== 'BASE') throw new UnprocessableEntityException({ code: 'DERIVE_DEPTH', message: 'A derived plan must derive from a base plan (no chains)' });
        if (i.pricesIncludeTax !== undefined && i.pricesIncludeTax !== parent.prices_include_tax) throw followsBase();
        const v = i.derive.type === 'PERCENT' ? BigInt(i.derive.value) : Money.parse(i.derive.value.replace(/^-/, ''), cur).minor * (i.derive.value.startsWith('-') ? -1n : 1n);
        kindCols = { kind: 'DERIVED', prices_include_tax: parent.prices_include_tax, parent_rate_plan_id: parent.id, derive_type: i.derive.type, derive_value: v.toString(), derive_round_minor: Number(minor(i.derive.roundTo, cur)) };
      }
      const row = await trx.insertInto('rate_plan').values({
        tenant_id: currentTenant().tenantId, property_id: propertyId, code: i.code, name: i.name, description: i.description ?? null, meal_plan: i.mealPlan, audience: i.audience, residency: i.residency,
        channels: i.channels, company_ids: i.companyIds, min_los: i.minLos, max_los: i.maxLos ?? null, min_advance_days: i.minAdvanceDays, max_advance_days: i.maxAdvanceDays ?? null,
        extra_bed_minor: minor(i.extraBed, cur).toString(), extra_adult_meal_minor: minor(i.extraAdultMeal, cur).toString(), extra_child_meal_minor: minor(i.extraChildMeal, cur).toString(),
        cancellation_rule: i.cancellationRule ? JSON.stringify(i.cancellationRule) : null, no_show_rule: i.noShowRule ? JSON.stringify(i.noShowRule) : null, deposit_rule: i.depositRule ? JSON.stringify(i.depositRule) : null,
        valid_from: i.validFrom ?? null, valid_to: i.validTo ?? null, sort_order: i.sortOrder, promo_only: i.promoOnly ?? false, ...kindCols,
        commissionable: i.commissionable ?? true, commission_pct: i.commissionable === false ? null : i.commissionPct == null ? null : String(i.commissionPct),
      } as never).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'rate_plan.create', resourceType: 'rate_plan', resourceId: row.id, propertyId, after: this.dto(row, cur) });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: row.id, eventType: 'RateChanged', propertyId, payload: { reason: 'plan_created' } });
      return this.dto(row, cur);
    });
  }

  async updatePlan(propertyId: string, id: string, i: z.infer<typeof S.UpdatePlan>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const before = await this.planRow(trx, propertyId, id);
      const cur = p.currency;
      const m: Record<string, unknown> = { version: sql`version + 1` };
      const direct: Record<string, string> = { name: 'name', description: 'description', mealPlan: 'meal_plan', audience: 'audience', residency: 'residency', minLos: 'min_los', maxLos: 'max_los',
        minAdvanceDays: 'min_advance_days', maxAdvanceDays: 'max_advance_days', validFrom: 'valid_from', validTo: 'valid_to', status: 'status', sortOrder: 'sort_order', promoOnly: 'promo_only' };
      for (const [k, col] of Object.entries(direct)) if ((i as Record<string, unknown>)[k] !== undefined) m[col] = (i as Record<string, unknown>)[k];
      if (i.channels !== undefined) m.channels = i.channels;
      if (i.companyIds !== undefined) m.company_ids = i.companyIds;
      if ((i.audience ?? before.audience) === 'MEMBER') {                             // a rate for loyalty members (D9) is open to every member, never tied to companies
        if (i.companyIds?.length) throw new UnprocessableEntityException({ code: 'VALIDATION_FAILED', message: 'A rate for loyalty members is not tied to companies or agents' });
        if (i.audience === 'MEMBER' && i.companyIds === undefined) m.company_ids = [];
      }
      if (i.extraBed !== undefined) m.extra_bed_minor = minor(i.extraBed, cur).toString();
      if (i.extraAdultMeal !== undefined) m.extra_adult_meal_minor = minor(i.extraAdultMeal, cur).toString();
      if (i.extraChildMeal !== undefined) m.extra_child_meal_minor = minor(i.extraChildMeal, cur).toString();
      for (const [k, col] of [['cancellationRule', 'cancellation_rule'], ['noShowRule', 'no_show_rule'], ['depositRule', 'deposit_rule']] as const) {
        if ((i as Record<string, unknown>)[k] !== undefined) m[col] = (i as Record<string, unknown>)[k] === null ? null : JSON.stringify((i as Record<string, unknown>)[k]);
      }
      if (i.commissionable === false) { if (i.commissionPct != null) throw noCommission(); m.commissionable = false; m.commission_pct = null; }     // a rate that earns none has no percentage of its own
      else { if (i.commissionable === true) m.commissionable = true; if (i.commissionPct !== undefined) { if (i.commissionPct !== null && i.commissionable === undefined && !before.commissionable) throw noCommission(); m.commission_pct = i.commissionPct === null ? null : String(i.commissionPct); } }
      if (i.derive !== undefined) throw new UnprocessableEntityException({ code: 'DERIVE_IMMUTABLE', message: 'Create a new derived plan instead of changing how one is derived' });
      const flip = i.pricesIncludeTax !== undefined && i.pricesIncludeTax !== before.prices_include_tax;
      if (flip && before.kind === 'DERIVED') throw followsBase();
      if (flip) m.prices_include_tax = i.pricesIncludeTax;
      const after = await trx.updateTable('rate_plan').set(m as never).where('id', '=', id).where('version', '=', i.version).returningAll().executeTakeFirst();
      if (!after) throw stale();
      if (flip) await trx.updateTable('rate_plan').set({ prices_include_tax: i.pricesIncludeTax! }).where('parent_rate_plan_id', '=', id).execute();     // its derived plans follow it
      await this.audit.record(trx, { action: 'rate_plan.update', resourceType: 'rate_plan', resourceId: id, propertyId, before: this.dto(before, cur), after: this.dto(after, cur) });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: id, eventType: 'RateChanged', propertyId, payload: { reason: 'plan_updated' } });
      return this.dto(after, cur);
    });
  }

  async listPlans(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const rows = await trx.selectFrom('rate_plan').selectAll().where('property_id', '=', propertyId).orderBy('sort_order').orderBy('code').execute();
      return rows.map((r) => this.dto(r, p.currency));
    });
  }

  async getPlan(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const r = await this.planRow(trx, propertyId, id);
      const cur = p.currency;
      const [base, seasons, values, restrictions] = await Promise.all([
        trx.selectFrom('rate_base').selectAll().where('rate_plan_id', '=', id).execute(),
        trx.selectFrom('rate_season').selectAll().where('rate_plan_id', '=', id).orderBy('start_date').execute(),
        trx.selectFrom('rate_season_value').selectAll().where('rate_plan_id', '=', id).execute(),
        trx.selectFrom('rate_restriction').selectAll().where('rate_plan_id', '=', id).orderBy('start_date').execute(),
      ]);
      return {
        ...this.dto(r, cur),
        baseRates: base.map((b) => ({ roomTypeId: b.room_type_id, amount: fmt(b.amount_minor, cur), weekendAmount: b.weekend_amount_minor === null ? null : fmt(b.weekend_amount_minor, cur), extraAdult: fmt(b.extra_adult_minor, cur), extraChild: fmt(b.extra_child_minor, cur) })),
        seasons: seasons.map((s) => ({ id: s.id, name: s.name, startDate: s.start_date, endDate: s.end_date, priority: s.priority,
          values: values.filter((v) => v.season_id === s.id).map((v) => ({ roomTypeId: v.room_type_id, amount: fmt(v.amount_minor, cur), weekendAmount: v.weekend_amount_minor === null ? null : fmt(v.weekend_amount_minor, cur) })) })),
        restrictions: restrictions.map((x) => ({ id: x.id, roomTypeId: x.room_type_id, startDate: x.start_date, endDate: x.end_date, minLos: x.min_los, maxLos: x.max_los, closedToArrival: x.closed_to_arrival,
          closedToDeparture: x.closed_to_departure, stopSell: x.stop_sell, minAdvanceDays: x.min_advance_days, maxAdvanceDays: x.max_advance_days, note: x.note })),
      };
    });
  }

  // ───────── prices ─────────
  private async requireBasePlan(trx: Trx, propertyId: string, id: string) {
    const r = await this.planRow(trx, propertyId, id);
    if (r.kind !== 'BASE') throw new UnprocessableEntityException({ code: 'DERIVED_PLAN', message: 'Derived plans take their prices from the parent plan; edit the parent' });
    return r;
  }

  async setBaseRates(propertyId: string, planId: string, i: z.infer<typeof S.SetBaseRates>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const cur = p.currency;
      await this.requireBasePlan(trx, propertyId, planId);
      const before = await trx.selectFrom('rate_base').selectAll().where('rate_plan_id', '=', planId).execute();
      for (const it of i.items) {
        const amount = minor(it.amount, cur), weekend = it.weekendAmount ? minor(it.weekendAmount, cur) : null;
        if (weekend !== null && weekend < amount / 2n) throw new UnprocessableEntityException({ code: 'PRICE_SUSPICIOUS', message: 'Weekend price is less than half the weekday price — check the amounts' });
        await trx.insertInto('rate_base').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, room_type_id: it.roomTypeId, amount_minor: amount.toString(),
          weekend_amount_minor: weekend === null ? null : weekend.toString(), extra_adult_minor: minor(it.extraAdult, cur).toString(), extra_child_minor: minor(it.extraChild, cur).toString() })
          .onConflict((oc) => oc.columns(['tenant_id', 'rate_plan_id', 'room_type_id']).doUpdateSet((eb) => ({ amount_minor: eb.ref('excluded.amount_minor'), weekend_amount_minor: eb.ref('excluded.weekend_amount_minor'),
            extra_adult_minor: eb.ref('excluded.extra_adult_minor'), extra_child_minor: eb.ref('excluded.extra_child_minor') }))).execute();
      }
      await this.audit.record(trx, { action: 'rate.base_set', resourceType: 'rate_plan', resourceId: planId, propertyId,
        before: before.map((b) => ({ roomTypeId: b.room_type_id, amount: fmt(b.amount_minor, cur).amount, weekend: b.weekend_amount_minor === null ? null : fmt(b.weekend_amount_minor, cur).amount })), after: i.items });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RateChanged', propertyId, payload: { reason: 'base_rates' } });
      return { updated: i.items.length };
    });
  }

  async createSeason(propertyId: string, planId: string, i: z.infer<typeof S.CreateSeason>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const cur = p.currency;
      await this.requireBasePlan(trx, propertyId, planId);
      const s = await trx.insertInto('rate_season').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, name: i.name, start_date: i.startDate, end_date: i.endDate, priority: i.priority }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('rate_season_value').values(i.values.map((v) => ({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, season_id: s.id, room_type_id: v.roomTypeId,
        amount_minor: minor(v.amount, cur).toString(), weekend_amount_minor: v.weekendAmount ? minor(v.weekendAmount, cur).toString() : null }))).execute();
      await this.audit.record(trx, { action: 'rate.season_create', resourceType: 'rate_plan', resourceId: planId, propertyId, after: i });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RateChanged', propertyId, payload: { reason: 'season', from: i.startDate, to: i.endDate } });
      return { id: s.id };
    });
  }
  async deleteSeason(propertyId: string, planId: string, seasonId: string) {
    return this.tdb.tx(async (trx) => {
      await this.requireBasePlan(trx, propertyId, planId);
      const s = await trx.deleteFrom('rate_season').where('id', '=', seasonId).where('rate_plan_id', '=', planId).returning(['name', 'start_date', 'end_date']).executeTakeFirst();
      if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Season not found' });
      await this.audit.record(trx, { action: 'rate.season_delete', resourceType: 'rate_plan', resourceId: planId, propertyId, before: s });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RateChanged', propertyId, payload: { reason: 'season_removed' } });
    });
  }

  /** Range price edit with guard rails: dry-run preview, and changes of more than 30% against the current price need explicit confirmation. */
  async setOverrides(propertyId: string, planId: string, i: z.infer<typeof S.SetOverrides>) { return this.tdb.tx((trx) => this.overridesIn(trx, propertyId, planId, i)); }
  /** The same inside the caller's transaction, so a decision and the price it sets are written together or not at all. */
  async overridesIn(trx: Trx, propertyId: string, planId: string, i: z.infer<typeof S.SetOverrides>) {
    const p = await this.prop(trx, propertyId); const cur = p.currency;
    await this.requireBasePlan(trx, propertyId, planId);
    const plan = this.toDef(await this.planRow(trx, propertyId, planId), cur);
    const amount = minor(i.amount, cur);
    if (amount <= 0n) throw new UnprocessableEntityException({ code: 'PRICE_INVALID', message: 'Price must be greater than zero (use a complimentary rate plan for free stays)' });
    const dates = nightsOf(i.from, i.to, 800);
    const book = (await this.loadBooks(trx, propertyId, [planId])).get(planId)!;
    const preview = dates.map((d) => {
      const now = calendarNight(plan, book, i.roomTypeId, d, p.weekend_days);
      return { date: d, from: now ? now.amount : null, to: amount, source: now?.source ?? 'NONE' };
    });
    const warnings = preview.filter((r) => r.from !== null && r.from > 0n && ((r.to > r.from! ? r.to - r.from! : r.from! - r.to) * 100n) / r.from! > WARN_CHANGE_PCT).map((r) => ({ date: r.date, code: 'LARGE_CHANGE', message: `Changes the price by more than ${WARN_CHANGE_PCT}% (${fmt(r.from!, cur).amount} → ${fmt(r.to, cur).amount})` }));
    const out = { nights: preview.length, warnings: warnings.slice(0, 20), warningCount: warnings.length,
      preview: preview.slice(0, 31).map((r) => ({ date: r.date, current: r.from === null ? null : fmt(r.from, cur).amount, new: fmt(r.to, cur).amount, source: r.source })) };
    if (i.dryRun) return { applied: false, ...out };
    if (warnings.length && !i.confirmWarnings) throw new HttpException({ code: 'CONFIRMATION_REQUIRED', message: `${warnings.length} night(s) change by more than ${WARN_CHANGE_PCT}%. Review and confirm.`, warnings: out.warnings }, 409);
    await trx.insertInto('rate_override').values(dates.map((d) => ({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, room_type_id: i.roomTypeId, business_date: d, amount_minor: amount.toString() })))
      .onConflict((oc) => oc.columns(['tenant_id', 'rate_plan_id', 'room_type_id', 'business_date']).doUpdateSet((eb) => ({ amount_minor: eb.ref('excluded.amount_minor') }))).execute();
    await this.audit.record(trx, { action: 'rate.override_set', resourceType: 'rate_plan', resourceId: planId, propertyId, before: preview.slice(0, 60).map((r) => ({ date: r.date, price: r.from === null ? null : fmt(r.from, cur).amount })),
      after: { roomTypeId: i.roomTypeId, from: i.from, to: i.to, price: i.amount, nights: dates.length }, reasonCode: warnings.length ? 'LARGE_CHANGE_CONFIRMED' : undefined });
    await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RateChanged', propertyId, payload: { reason: 'override', roomTypeId: i.roomTypeId, from: i.from, to: i.to } });
    return { applied: true, ...out };
  }

  async createRestriction(propertyId: string, planId: string, i: z.infer<typeof S.CreateRestriction>) {
    return this.tdb.tx(async (trx) => {
      await this.prop(trx, propertyId); await this.planRow(trx, propertyId, planId);
      const r = await trx.insertInto('rate_restriction').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, room_type_id: i.roomTypeId ?? null, start_date: i.startDate, end_date: i.endDate,
        min_los: i.minLos ?? null, max_los: i.maxLos ?? null, closed_to_arrival: i.closedToArrival, closed_to_departure: i.closedToDeparture, stop_sell: i.stopSell, min_advance_days: i.minAdvanceDays ?? null,
        max_advance_days: i.maxAdvanceDays ?? null, note: i.note ?? null }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'rate.restriction_create', resourceType: 'rate_plan', resourceId: planId, propertyId, after: { id: r.id, ...i } });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RestrictionChanged', propertyId, payload: { from: i.startDate, to: i.endDate } });
      return { id: r.id };
    });
  }
  async deleteRestriction(propertyId: string, planId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.deleteFrom('rate_restriction').where('id', '=', id).where('rate_plan_id', '=', planId).where('property_id', '=', propertyId).returningAll().executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Restriction not found' });
      await this.audit.record(trx, { action: 'rate.restriction_delete', resourceType: 'rate_plan', resourceId: planId, propertyId, before: r });
      await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RestrictionChanged', propertyId, payload: { from: r.start_date, to: r.end_date } });
    });
  }

  // ───────── loading for the engine ─────────
  /** Loads the price book of the given BASE plans. */
  private async loadBooks(trx: Trx, propertyId: string, baseIds: string[]): Promise<Map<string, PriceBook>> {
    const out = new Map<string, PriceBook>(baseIds.map((id) => [id, { base: {}, seasons: [], overrides: {} }]));
    if (!baseIds.length) return out;
    const [base, seasons, values, overrides] = await Promise.all([
      trx.selectFrom('rate_base').selectAll().where('rate_plan_id', 'in', baseIds).execute(),
      trx.selectFrom('rate_season').selectAll().where('rate_plan_id', 'in', baseIds).execute(),
      trx.selectFrom('rate_season_value').selectAll().where('rate_plan_id', 'in', baseIds).execute(),
      trx.selectFrom('rate_override').selectAll().where('rate_plan_id', 'in', baseIds).execute(),
    ]);
    for (const b of base) out.get(b.rate_plan_id)!.base[b.room_type_id] = { amount: BigInt(b.amount_minor), weekendAmount: b.weekend_amount_minor === null ? null : BigInt(b.weekend_amount_minor), extraAdult: BigInt(b.extra_adult_minor), extraChild: BigInt(b.extra_child_minor) };
    for (const s of seasons) out.get(s.rate_plan_id)!.seasons.push({ id: s.id, name: s.name, start: s.start_date, end: s.end_date, priority: s.priority, values: {} });
    for (const v of values) { const s = out.get(v.rate_plan_id)!.seasons.find((x) => x.id === v.season_id); if (s) s.values[v.room_type_id] = { amount: BigInt(v.amount_minor), weekendAmount: v.weekend_amount_minor === null ? null : BigInt(v.weekend_amount_minor) }; }
    for (const o of overrides) out.get(o.rate_plan_id)!.overrides[`${o.room_type_id}|${o.business_date}`] = BigInt(o.amount_minor);
    return out;
  }
  private async loadRestrictions(trx: Trx, planIds: string[], from: string, to: string): Promise<Map<string, Restriction[]>> {
    const m = new Map<string, Restriction[]>(planIds.map((id) => [id, []]));
    if (!planIds.length) return m;
    const rows = await trx.selectFrom('rate_restriction').selectAll().where('rate_plan_id', 'in', planIds).where('end_date', '>', from).where('start_date', '<=', to).execute();
    for (const r of rows) m.get(r.rate_plan_id)!.push({ roomTypeId: r.room_type_id, start: r.start_date, end: r.end_date, minLos: r.min_los, maxLos: r.max_los, closedToArrival: r.closed_to_arrival,
      closedToDeparture: r.closed_to_departure, stopSell: r.stop_sell, minAdvanceDays: r.min_advance_days, maxAdvanceDays: r.max_advance_days });
    return m;
  }

  /** The base plans (of those given) whose prices include tax. A derived plan follows its base, since its prices come from the base's. */
  private async inclusiveBases(trx: Trx, baseIds: readonly string[]): Promise<Set<string>> {
    if (!baseIds.length) return new Set();
    return new Set((await trx.selectFrom('rate_plan').select('id').where('id', 'in', [...baseIds]).where('prices_include_tax', '=', true).execute()).map((r) => r.id));
  }
  /** A stay priced on a plan whose prices include tax, turned into amounts before tax (D1 slice 4); any other stay as it is. */
  private beforeTax<Q extends ReturnType<typeof priceStay>>(q: Q, rules: TaxVersionRule[] | null, stay: { adults: number; children: number; arrival: string; residency: 'RESIDENT' | 'NON_RESIDENT' }, snap: PackageSnap | null | undefined): Q {
    if (!rules?.length) return q;
    const nights = netNights(q.nights, rules, stay, snap);
    const roomTotalMinor = nights.reduce((a, n) => a + n.roomMinor, 0n), subtotalMinor = nights.reduce((a, n) => a + n.totalMinor, 0n);
    return { ...q, nights, roomTotalMinor, extrasTotalMinor: subtotalMinor - roomTotalMinor, subtotalMinor };
  }

  /** Prices one stay on one plan with the CURRENT rates. Used by reservations to re-verify a quote at booking/modification time. */
  async priceOne(trx: Trx, propertyId: string, planId: string, r: { roomTypeId: string; arrival: string; departure: string; adults: number; children: number; extraBeds: number;
    channel: string; residency: 'RESIDENT' | 'NON_RESIDENT'; companyId: string | null; agentId?: string | null;
    /** The guest the stay is for: a rate sold to members only (D9) is priced for them only while they are a member. */
    guestId?: string | null;
    /** A booking line priced again (its dates or room changed): its own nights are not counted in the occupancy its pricing rules read (D6). */
    exceptLineId?: string | null;
    /** for a sell limit: the room being changed, and rooms of the same request on this plan */
    sell?: { line?: string; more?: Array<{ arrival: string; departure: string }> } }) {
    const p = await this.prop(trx, propertyId);
    const row = await this.planRow(trx, propertyId, planId);
    const baseId = row.kind === 'DERIVED' ? row.parent_rate_plan_id! : row.id;
    const rt = await trx.selectFrom('room_type').selectAll().where('id', '=', r.roomTypeId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!rt) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room type not found' });
    const [books, restr] = await Promise.all([this.loadBooks(trx, propertyId, [baseId]), this.loadRestrictions(trx, [planId], r.arrival, r.departure)]);
    const incl = (await this.inclusiveBases(trx, [baseId])).has(baseId);
    const rules = rulesFor(await liveRules(trx, propertyId), row);                                        // pricing rules (D6)
    const occ = rules.some((x) => x.kind === 'OCCUPANCY') ? await occupancyBp(trx, propertyId, r.arrival, r.departure, r.exceptLineId) : undefined;
    const quote = this.beforeTax(priceStay({ plan: this.toDef(row, p.currency), book: books.get(baseId)!, restrictions: restr.get(planId) ?? [], rules,
      limits: { maxAdults: rt.max_adults, maxChildren: rt.max_children, maxOccupancy: rt.max_occupancy, baseOccupancy: rt.base_occupancy },
      req: { roomTypeId: r.roomTypeId, arrival: r.arrival, departure: r.departure, adults: r.adults, children: r.children, extraBeds: r.extraBeds, channel: r.channel as never, residency: r.residency,
        companyId: r.companyId, agentId: r.agentId ?? null, member: row.audience === 'MEMBER' && (await isMember(trx, r.guestId)), occupancyBp: occ, today: this.bookedOn(p, r.arrival), weekendDays: p.weekend_days } }),
      incl ? await this.tax.rulesFor(trx, propertyId) : null, { adults: r.adults, children: r.children, arrival: r.arrival, residency: r.residency },
      incl ? (await planPackageSnaps(trx, [planId], p.business_date)).get(planId) : null);
    const limit = (await this.sales.limitReasons(trx, propertyId, [planId], r.channel, r.arrival, r.departure, true, r.sell ?? {})).get(planId);       // a sell limit reached since the quote (A7)
    if (limit?.length) { quote.reasons.push(...(limit as typeof quote.reasons)); (quote as { sellable: boolean }).sellable = false; }
    return { quote, currency: p.currency, businessDate: p.business_date };
  }

  /**
   * The plan a stay goes on when none was chosen: the first one of its kind, in the house order, that can be sold for these nights. 'COMPANY' looks at the
   * rates contracted with the company, 'PUBLIC' at those anyone may have. `ignore` names rules that do not apply (a guest already in the house), and a
   * plan with the meals the stay has now comes first. Null when none can be sold.
   */
  async firstPlan(trx: Trx, propertyId: string, kind: 'COMPANY' | 'PUBLIC', r: Parameters<RatesService['priceOne']>[3], o: { ignore?: readonly string[]; meal?: string } = {}) {
    const rows = await trx.selectFrom('rate_plan').select(['id', 'name', 'meal_plan', 'audience', 'residency', 'channels', 'company_ids']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('promo_only', '=', false)
      .where('audience', '=', kind === 'COMPANY' ? 'CORPORATE' : 'PUBLIC').orderBy('sort_order').orderBy('code').execute();                 // never a plan only a promotion code opens
    const fits = rows.filter((x) => (kind === 'PUBLIC' || (!!r.companyId && x.company_ids.includes(r.companyId))) && (x.residency === 'ANY' || x.residency === r.residency)
      && soldThrough({ audience: x.audience, companyIds: x.company_ids, channels: x.channels as never }, r.channel, r.companyId));
    if (o.meal) fits.sort((a, b) => Number(b.meal_plan === o.meal) - Number(a.meal_plan === o.meal));
    for (const x of fits) {
      const { quote } = await this.priceOne(trx, propertyId, x.id, r);
      if (!quote.reasons.some((y) => !o.ignore?.includes(y.code))) return { id: x.id, name: x.name, mealPlan: x.meal_plan, quote };
    }
    return null;
  }

  /** The claims of a signed quote (its signature and expiry are checked). */
  verifyQuote(token: string) { return this.signer.verify(token, this.clock.now()); }

  /** A signed quote for exactly one room/plan with no discount — used by flows that price and book in one step (walk-ins). */
  async issueQuoteToken(trx: Trx, propertyId: string, planId: string, r: Parameters<RatesService['priceOne']>[3]): Promise<string> {
    if (r.companyId) await this.companies.assertBookable(trx, r.companyId);
    // a plan only a promotion code opens is sold through a quote made with the code, never priced here without one
    if ((await this.planRow(trx, propertyId, planId)).promo_only) throw new HttpException({ code: 'PROMO_CODE_NEEDED', message: 'This rate is sold only with its promotion code. Search with the code and book from that price.' }, 422);
    if (r.agentId) await assertAgent(trx, r.agentId);
    const { quote, currency } = await this.priceOne(trx, propertyId, planId, r);
    if (!quote.sellable) throw new HttpException({ code: 'NOT_SELLABLE', message: 'This rate is not available for these dates', reasons: quote.reasons }, 409);
    const nightsHash = Buffer.from(quote.nights.map((n) => `${n.date}:${n.totalMinor}`).join('|')).toString('base64url').slice(0, 64);
    return this.signer.sign({ propertyId, planId, roomTypeId: r.roomTypeId, arrival: r.arrival, departure: r.departure, adults: r.adults, children: r.children, extraBeds: r.extraBeds,
      channel: r.channel, residency: r.residency, companyId: r.companyId, agentId: r.agentId ?? null, currency, subtotalMinor: quote.subtotalMinor.toString(), discountPct: 0, discountApproved: true,
      depositDueMinor: quote.depositDueMinor.toString(), nightsHash }, 900, this.clock.now());
  }

  /**
   * The room types that have nights from `from` up to (not including) `to` on which none of `planIds` has a price, each with how many such
   * nights and the first of them. A plan prices a night only within its validity dates. For the Setup check's "prices for the next year"
   * (docs/booking-page.md, step 6); stopped sales are a choice, not a missing price, so they are not counted.
   */
  async unpricedNights(trx: Trx, propertyId: string, planIds: readonly string[], from: string, to: string): Promise<Array<{ roomTypeId: string; nights: number; first: string }>> {
    const p = await this.prop(trx, propertyId);
    const rows = planIds.length ? await trx.selectFrom('rate_plan').selectAll().where('property_id', '=', propertyId).where('id', 'in', [...planIds]).where('status', '=', 'ACTIVE').execute() : [];
    const baseOf = (r: (typeof rows)[number]) => (r.kind === 'DERIVED' ? r.parent_rate_plan_id! : r.id);
    const books = await this.loadBooks(trx, propertyId, [...new Set(rows.map(baseOf))]);
    const plans = rows.map((r) => ({ def: this.toDef(r, p.currency), book: books.get(baseOf(r))!, from: r.valid_from, to: r.valid_to }));
    const types = await trx.selectFrom('room_type').select('id').where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
    const days = nightsOf(from, to, 400);
    const out: Array<{ roomTypeId: string; nights: number; first: string }> = [];
    for (const t of types) {
      const missing = days.filter((d) => !plans.some((x) => (!x.from || d >= x.from) && (!x.to || d <= x.to) && calendarNight(x.def, x.book, t.id, d, p.weekend_days)));
      if (missing.length) out.push({ roomTypeId: t.id, nights: missing.length, first: missing[0]! });
    }
    return out;
  }

  // ───────── calendar ─────────
  /** What a base plan asks for each room type on each night from `from` to before `to`, and whether the night is closed for sale on it. */
  async nightPrices(trx: Trx, propertyId: string, planId: string, from: string, to: string, roomTypeIds: readonly string[]) {
    const p = await this.prop(trx, propertyId); const row = await this.planRow(trx, propertyId, planId); const def = this.toDef(row, p.currency);
    const book = (await this.loadBooks(trx, propertyId, [planId])).get(planId)!; const closed = ((await this.loadRestrictions(trx, [planId], from, to)).get(planId) ?? []).filter((r) => r.stopSell);
    return roomTypeIds.flatMap((rt) => nightsOf(from, to, 400).flatMap((date) => {
      const n = calendarNight(def, book, rt, date, p.weekend_days);
      return n && (!row.valid_from || row.valid_from <= date) && (!row.valid_to || date <= row.valid_to) && !closed.some((r) => (r.roomTypeId === null || r.roomTypeId === rt) && r.start <= date && date < r.end) ? [{ roomTypeId: rt, date, minor: n.amount }] : [];
    }));
  }

  async calendar(propertyId: string, planId: string, from: string, to: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const cur = p.currency;
      const row = await this.planRow(trx, propertyId, planId);
      const def = this.toDef(row, cur);
      const baseId = row.kind === 'DERIVED' ? row.parent_rate_plan_id! : row.id;
      const [books, restr, types, avail] = await Promise.all([
        this.loadBooks(trx, propertyId, [baseId]), this.loadRestrictions(trx, [planId], from, to),
        trx.selectFrom('room_type').select(['id', 'code', 'name']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
        this.inv.getAvailability(trx, propertyId, from, to),
      ]);
      const book = books.get(baseId)!;
      const days = nightsOf(from, to, 400);
      return {
        plan: { id: def.id, code: def.code, name: def.name, kind: def.kind, currency: cur }, weekendDays: p.weekend_days,
        roomTypes: types.map((t) => ({
          roomTypeId: t.id, code: t.code, name: t.name,
          nights: days.map((d) => {
            const price = calendarNight(def, book, t.id, d, p.weekend_days);
            const rs = (restr.get(planId) ?? []).filter((r) => (r.roomTypeId === null || r.roomTypeId === t.id) && r.start <= d && d < r.end);
            const a = avail.find((x) => x.roomTypeId === t.id)?.nights.find((n) => n.date === d);
            return { date: d, price: price ? fmt(price.amount, cur).amount : null, source: price?.source ?? null, stopSell: rs.some((r) => r.stopSell), closedToArrival: rs.some((r) => r.closedToArrival),
              closedToDeparture: rs.some((r) => r.closedToDeparture), minLos: rs.reduce<number | null>((m, r) => (r.minLos ? Math.max(m ?? 1, r.minLos) : m), null), available: a?.available ?? null };
          }),
        })),
      };
    });
  }

  /** Tax on a priced stay, worked out the way the ledger will: per night, on room and extras, less each night's share of any discount (`shares`, one per night). */
  private async taxOfStay(trx: Trx, propertyId: string, residency: 'RESIDENT' | 'NON_RESIDENT', nights: ReadonlyArray<{ date: string; roomMinor: bigint; totalMinor: bigint }>, shares: readonly bigint[],
    pkg?: { snap: PackageSnap | null | undefined; adults: number; children: number; arrival: string }) {
    // what the plan includes (breakfast, say) is taxed as its own part of each night, as the bill will (D1)
    const taxLines = nights.flatMap((n, k) => { const nt = { roomMinor: n.roomMinor, extrasMinor: n.totalMinor - n.roomMinor, discountMinor: shares[k]! };
      return nightTaxLines(nightParts(pkg?.snap, { adults: pkg?.adults ?? 0, children: pkg?.children ?? 0, arrival: pkg?.arrival ?? '' }, { date: n.date, ...nt }), nt).map((l) => ({ date: n.date, ...l })); });
    const perDate = new Map<string, Array<{ txnCode: string; netMinor: bigint }>>();
    for (const l of taxLines) perDate.set(l.date, [...(perDate.get(l.date) ?? []), l]);
    const taxByCode = new Map<string, { code: string; rateBp: number; taxableMinor: bigint; taxMinor: bigint }>();
    for (const [date, ls] of perDate) { const r = await this.tax.previewIn(trx, propertyId, { date, residency, lines: ls }); for (const e of r.byCode) { const k = `${e.code}:${e.rateBp}`; const x = taxByCode.get(k) ?? { ...e, taxableMinor: 0n, taxMinor: 0n }; x.taxableMinor += e.taxableMinor; x.taxMinor += e.taxMinor; taxByCode.set(k, x); } }
    const byCode = [...taxByCode.values()];
    return { byCode, total: byCode.reduce((a, e) => a + e.taxMinor, 0n) };
  }

  /**
   * Rooms a guest can book on a branch's public booking page, priced on the given plans only (the page's public prices): the same engine,
   * availability and tax as the front desk, but no discounts, no reasons a price cannot be sold, and nothing written. Sold-out room types and
   * prices that do not apply are left out. Each option carries a signed 15-minute price token, from which the booking is priced again.
   */
  async publicOffers(trx: Trx, propertyId: string, planIds: readonly string[], i: { arrival: string; departure: string; adults: number; children: number; residency: 'RESIDENT' | 'NON_RESIDENT' }) {
    const p = await this.prop(trx, propertyId); const cur = p.currency;
    const want = nightsOf(i.arrival, i.departure, 90).length;
    const planRows = planIds.length ? await trx.selectFrom('rate_plan').selectAll().where('property_id', '=', propertyId).where('id', 'in', [...planIds]).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute() : [];
    const baseIds = [...new Set(planRows.map((r) => (r.kind === 'DERIVED' ? r.parent_rate_plan_id! : r.id)))];
    const [books, restr, types, avail] = await Promise.all([
      this.loadBooks(trx, propertyId, baseIds), this.loadRestrictions(trx, planRows.map((r) => r.id), i.arrival, i.departure),
      trx.selectFrom('room_type').select(['id', 'max_adults', 'max_children', 'max_occupancy', 'base_occupancy']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
      this.inv.getAvailability(trx, propertyId, i.arrival, i.departure),
    ]);
    const limited = await this.sales.limitReasons(trx, propertyId, planRows.map((r) => r.id), 'DIRECT', i.arrival, i.departure);   // a price that has sold all a sell limit allows is not offered (A7)
    const snaps = await planPackageSnaps(trx, planRows.map((r) => r.id), p.business_date);       // what each price includes, so its tax is the bill's (D1)
    // priced as the desk prices them, so the booking finds the same price: pricing rules (D6), and prices that include tax shown before tax (D1 slice 4)
    const inclusive = await this.inclusiveBases(trx, baseIds), taxRules = inclusive.size ? await this.tax.rulesFor(trx, propertyId) : [];
    const ruleRows = await liveRules(trx, propertyId);
    const occ = ruleRows.some((x) => x.kind === 'OCCUPANCY') ? await occupancyBp(trx, propertyId, i.arrival, i.departure) : undefined;
    const options = [];
    for (const t of types) {
      const nights = avail.find((a) => a.roomTypeId === t.id)?.nights ?? [];
      const roomsLeft = nights.length === want ? Math.min(...nights.map((n) => n.available)) : 0;
      if (roomsLeft < 1 || !planRows.length) continue;
      const limits: RoomTypeLimits = { maxAdults: t.max_adults, maxChildren: t.max_children, maxOccupancy: t.max_occupancy, baseOccupancy: t.base_occupancy };
      for (const pr of planRows) {
        const baseId = pr.kind === 'DERIVED' ? pr.parent_rate_plan_id! : pr.id;
        // how far ahead it is booked counts from the day the hold and the booking count it from, also while the night audit is late (D-109)
        const q = this.beforeTax(priceStay({ plan: this.toDef(pr, cur), book: books.get(baseId)!, restrictions: restr.get(pr.id) ?? [], limits, rules: rulesFor(ruleRows, pr),
          req: { roomTypeId: t.id, arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: 0, channel: 'DIRECT', residency: i.residency, companyId: null, occupancyBp: occ, today: this.bookedOn(p, i.arrival), weekendDays: p.weekend_days } }),
          inclusive.has(baseId) ? taxRules : null, { adults: i.adults, children: i.children, arrival: i.arrival, residency: i.residency }, snaps.get(pr.id));
        if (q.reasons.length || limited.has(pr.id)) continue;
        const tax = await this.taxOfStay(trx, propertyId, i.residency, q.nights, q.nights.map(() => 0n), { snap: snaps.get(pr.id), adults: i.adults, children: i.children, arrival: i.arrival });
        const nightsHash = Buffer.from(q.nights.map((n) => `${n.date}:${n.totalMinor}`).join('|')).toString('base64url').slice(0, 64);
        options.push({
          roomTypeId: t.id, planId: pr.id, roomsLeft, nights: q.nights.map((n) => ({ date: n.date, totalMinor: n.totalMinor })), subtotalMinor: q.subtotalMinor,
          taxes: tax.byCode.map((e) => ({ code: e.code, rateBp: e.rateBp, taxMinor: e.taxMinor })), taxMinor: tax.total, depositDueMinor: q.depositDueMinor, policy: q.policy,
          quoteToken: this.signer.sign({ propertyId, planId: pr.id, roomTypeId: t.id, arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: 0,
            channel: 'DIRECT', residency: i.residency, companyId: null, currency: cur, subtotalMinor: q.subtotalMinor.toString(), discountPct: 0, discountApproved: true,
            depositDueMinor: q.depositDueMinor.toString(), nightsHash }, 900, this.clock.now()),
        });
      }
    }
    return { currency: cur, businessDate: p.business_date, status: p.status, options };
  }

  /**
   * One room of the booking page priced again just before it is booked, for the guest's own residency: today's price with tax and a fresh
   * signed token, as publicOffers gives it, but without counting rooms (the page's hold already has them). Not sellable: the reasons.
   */
  async pagePrice(trx: Trx, propertyId: string, planId: string, r: { roomTypeId: string; arrival: string; departure: string; adults: number; children: number; residency: 'RESIDENT' | 'NON_RESIDENT' }) {
    // the page has no box for a promotion code: a price made code-only after a guest chose it is not sold on the page (D-99)
    if ((await this.planRow(trx, propertyId, planId)).promo_only) return { sellable: false as const, reasons: ['PROMO_CODE_NEEDED'] };
    const { quote: q, currency } = await this.priceOne(trx, propertyId, planId, { ...r, extraBeds: 0, channel: 'DIRECT', companyId: null });
    if (q.reasons.length || !q.sellable) return { sellable: false as const, reasons: q.reasons.map((x) => x.code) };
    const today = (await this.prop(trx, propertyId)).business_date;
    const snap = (await planPackageSnaps(trx, [planId], today)).get(planId);
    const tax = await this.taxOfStay(trx, propertyId, r.residency, q.nights, q.nights.map(() => 0n), { snap, adults: r.adults, children: r.children, arrival: r.arrival });
    const nightsHash = Buffer.from(q.nights.map((n) => `${n.date}:${n.totalMinor}`).join('|')).toString('base64url').slice(0, 64);
    return {
      sellable: true as const, currency, subtotalMinor: q.subtotalMinor, taxMinor: tax.total, taxes: tax.byCode.map((e) => ({ code: e.code, rateBp: e.rateBp, taxMinor: e.taxMinor })), depositDueMinor: q.depositDueMinor, policy: q.policy,
      quoteToken: this.signer.sign({ propertyId, planId, roomTypeId: r.roomTypeId, arrival: r.arrival, departure: r.departure, adults: r.adults, children: r.children, extraBeds: 0, channel: 'DIRECT', residency: r.residency,
        companyId: null, currency, subtotalMinor: q.subtotalMinor.toString(), discountPct: 0, discountApproved: true, depositDueMinor: q.depositDueMinor.toString(), nightsHash }, 900, this.clock.now()),
    };
  }

  // ───────── quotes (search) ─────────
  /** A quote somebody asked for. A company they name must be one they may choose; re-pricing what a booking or quotation already has calls quote() directly. */
  async quoteAsked(propertyId: string, userId: string, i: z.infer<typeof S.QuoteRequest>) {
    if (i.companyId) await this.authz.requireCompanyChoice(userId);
    return this.quote(propertyId, userId, i);
  }

  async quote(propertyId: string, userId: string, i: z.infer<typeof S.QuoteRequest>) {
    const stayDates = nightsOf(i.arrival, i.departure, 90);
    const nightPrices = i.nightPrices ?? [];
    for (const o of [...i.nightDiscounts, ...nightPrices]) if (!stayDates.includes(o.date)) throw new UnprocessableEntityException({ code: 'VALIDATION_FAILED', message: `${o.date} is not a night of this stay` });
    const perNight = i.nightDiscounts.length > 0;
    const nightBp = nightBpFor(stayDates, i.discountPct, i.nightDiscounts);
    const topPct = Math.max(...nightBp) / 100;                                       // the deepest cut decides whether the person may give it
    const discount = topPct > 0 ? await this.authz.check(userId, { permission: 'reservation.create', scope: { propertyId }, discountPct: topPct }) : { effect: 'ALLOW' as const };
    if (discount.effect === 'DENY') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You may not create quotes for this property' });
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const cur = p.currency;
      const fx = i.currency && i.currency !== cur ? await fxToday(trx, propertyId, i.currency, p.business_date) : null;      // shown in the guest's currency too (D6)
      let approval = null as Awaited<ReturnType<typeof usableApproval>>;
      if (i.approvalId) {
        approval = await usableApproval(trx, i.approvalId, userId);
        if (!approval) throw new UnprocessableEntityException({ code: 'APPROVAL_INVALID', message: 'This approval cannot be used: it is not yours, was not approved, has expired, or has been used.' });
        const want = approval.request as PricedRequest; const have = canonical({ ...i, roomTypeId: want.roomTypeId, nightDiscounts: i.nightDiscounts, discountAmount: i.discountAmount ?? null, agreedTotal: i.agreedTotal ?? null });
        if (!sameRequest(want, have)) throw new UnprocessableEntityException({ code: 'APPROVAL_MISMATCH', message: 'This approval was for different dates, guests, room or discount. Ask for approval again.' });
      }
      if (p.status !== 'LIVE') throw new UnprocessableEntityException({ code: 'PROPERTY_NOT_LIVE', message: 'This property is not live yet' });
      if (i.arrival < p.business_date) throw new UnprocessableEntityException({ code: 'DATE_IN_PAST', message: `Arrival cannot be before the business date (${p.business_date})` });
      nightsOf(i.arrival, i.departure, 90);
      if (i.companyId) await this.companies.assertBookable(trx, i.companyId);
      if (i.agentId) await assertAgent(trx, i.agentId);
      const member = i.memberNo ? await memberByNumber(trx, i.memberNo) : null;                     // rates sold to members only open to them (D9)
      const promo = i.promoCode ? await this.sales.resolvePromo(trx, propertyId, i.promoCode, p.business_date, i.arrival, i.departure) : null;     // a promotion code opens its plans, with its discount (A7)
      if (promo && (topPct > 0 || i.discountAmount || i.agreedTotal || nightPrices.length > 0 || i.approvalId)) throw new UnprocessableEntityException({ code: 'PROMO_WITH_DISCOUNT', message: 'A promotion code cannot be combined with another discount' });
      const planRows = await trx.selectFrom('rate_plan').selectAll().where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
      const baseIds = [...new Set(planRows.map((r) => (r.kind === 'DERIVED' ? r.parent_rate_plan_id! : r.id)))];
      const [books, restr, types, avail] = await Promise.all([
        this.loadBooks(trx, propertyId, baseIds), this.loadRestrictions(trx, planRows.map((r) => r.id), i.arrival, i.departure),
        trx.selectFrom('room_type').selectAll().where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
        this.inv.getAvailability(trx, propertyId, i.arrival, i.departure),
      ]);
      const limited = await this.sales.limitReasons(trx, propertyId, planRows.map((r) => r.id), i.channel, i.arrival, i.departure);
      // a group's block holds rooms out of sale; for a guest of that group those rooms are available
      const held = i.groupId ? new Map<string, Map<string, number>>() : null;
      if (held) {
        const g = await sql<{ rt: string; d: string; left: number }>`SELECT b.room_type_id AS rt, n.business_date::text AS d, sum(n.rooms - n.picked)::int AS left FROM group_block b JOIN reservation_group gr ON gr.tenant_id = b.tenant_id AND gr.id = b.group_id
          JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id WHERE b.tenant_id = ${currentTenant().tenantId} AND b.group_id = ${i.groupId} AND b.property_id = ${propertyId} AND b.released_at IS NULL AND gr.status = 'OPEN' AND gr.holds_rooms
          AND n.business_date >= ${i.arrival}::date AND n.business_date < ${i.departure}::date GROUP BY 1, 2`.execute(trx);
        for (const r of g.rows) { const m = held.get(r.rt) ?? new Map<string, number>(); m.set(r.d, r.left); held.set(r.rt, m); }
      }
      const options: Array<{ sortKey: bigint; roomOrder: number; [k: string]: unknown }> = [];
      const snaps = await planPackageSnaps(trx, planRows.map((r) => r.id), p.business_date);      // what each plan includes, so the tax shown is the bill's (D1)
      const inclusive = await this.inclusiveBases(trx, baseIds);                                     // plans priced with tax included (D1 slice 4)
      const ruleRows = await liveRules(trx, propertyId);                                             // pricing rules (D6): read once, with the occupancy they need
      const occ = ruleRows.some((x) => x.kind === 'OCCUPANCY') ? await occupancyBp(trx, propertyId, i.arrival, i.departure) : undefined;
      const rules = inclusive.size ? await this.tax.rulesFor(trx, propertyId) : [];
      for (const t of types) {
        if (i.roomTypeId && t.id !== i.roomTypeId) continue;
        const nights = avail.find((a) => a.roomTypeId === t.id)?.nights ?? [];
        const rooms = nights.length === nightsOf(i.arrival, i.departure).length ? Math.min(...nights.map((n) => n.available + (held?.get(t.id)?.get(n.date) ?? 0))) : 0;
        if (rooms < 1) await trx.insertInto('quote_denial').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, user_id: userId, searched_on: p.business_date, arrival: i.arrival, departure: i.departure, room_type_id: t.id, adults: i.adults, children: i.children, channel: i.channel ?? null } as never).onConflict((oc) => oc.doNothing()).execute();      // sold out for what was asked: demand turned away
        const limits: RoomTypeLimits = { maxAdults: t.max_adults, maxChildren: t.max_children, maxOccupancy: t.max_occupancy, baseOccupancy: t.base_occupancy };
        for (const pr of planRows) {
          const promoHere = !!promo && promo.planIds.has(pr.id);
          if (pr.promo_only && !promoHere) continue;                                    // a plan only a promotion code opens
          const baseId = pr.kind === 'DERIVED' ? pr.parent_rate_plan_id! : pr.id;
          const q = this.beforeTax(priceStay({ plan: this.toDef(pr, cur), book: books.get(baseId)!, restrictions: restr.get(pr.id) ?? [], limits, rules: rulesFor(ruleRows, pr),
            req: { roomTypeId: t.id, arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: i.extraBeds, channel: i.channel, residency: i.residency, companyId: i.companyId ?? null, agentId: i.agentId ?? null, member: !!member, occupancyBp: occ, today: this.bookedOn(p, i.arrival), weekendDays: p.weekend_days } }),
            inclusive.has(baseId) ? rules : null, { adults: i.adults, children: i.children, arrival: i.arrival, residency: i.residency }, snaps.get(pr.id));
          const reasons: Array<{ code: string; message: string }> = [...q.reasons, ...(limited.get(pr.id) ?? [])];
          const eligible = reasons.length === 0;
          if (rooms < 1) reasons.push({ code: 'SOLD_OUT', message: 'Sold out for these dates' });
          if (!(eligible && rooms >= 1) && !i.includeUnavailable) continue;           // sold-out or ineligible options are listed only on request
          const fixedMinor = i.discountAmount ? Money.parse(i.discountAmount, cur).minor : i.agreedTotal ? (q.subtotalMinor > Money.parse(i.agreedTotal, cur).minor ? q.subtotalMinor - Money.parse(i.agreedTotal, cur).minor : 0n) : 0n;
          const priceMap = new Map(nightPrices.map((o) => [o.date, Money.parse(o.price, cur).minor]));
          const exactCuts = priceMap.size > 0 ? q.nights.map((n) => { const price = priceMap.get(n.date); return price === undefined || price >= n.totalMinor ? 0n : n.totalMinor - price; }) : null;      // an agreed price for some nights: the cut is exactly the difference, never a rounded percentage
          const fixedCut = fixedMinor > q.subtotalMinor ? q.subtotalMinor : fixedMinor;
          const exactTop = exactCuts ? Math.max(0, ...exactCuts.map((c, k) => (q.nights[k]!.totalMinor > 0n ? Number((c * 10000n) / q.nights[k]!.totalMinor) / 100 : 0))) : 0;
          const optPct = fixedCut > 0n ? (q.subtotalMinor > 0n ? Number((fixedCut * 10000n) / q.subtotalMinor) / 100 : 0) : exactCuts ? exactTop : null;
          const approvedHere = !!approval && (approval.request as PricedRequest).roomTypeId === t.id && (approval.request as PricedRequest).planId === pr.id;
          const optDecision = approvedHere || promoHere ? { effect: 'ALLOW' as const } : optPct !== null && optPct > 0 ? await this.authz.check(userId, { permission: 'reservation.create', scope: { propertyId }, discountPct: optPct }) : discount;
          if (optDecision.effect === 'DENY') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You may not give this discount' });
          const pctHere = promoHere ? promo!.bp / 100 : i.discountPct;
          const nightCuts = exactCuts ?? (perNight ? perNightDiscounts(q.nights.map((n) => n.totalMinor), nightBp) : null);
          const discounted = fixedCut > 0n ? q.subtotalMinor - fixedCut : nightCuts ? q.subtotalMinor - nightCuts.reduce((a, b) => a + b, 0n) : pctHere > 0 ? q.subtotalMinor - (q.subtotalMinor * BigInt(Math.round(pctHere * 100))) / 10000n : q.subtotalMinor;
          const bookable = eligible && rooms >= 1 && optDecision.effect === 'ALLOW';
          const nightsHash = Buffer.from(q.nights.map((n) => `${n.date}:${n.totalMinor}`).join('|')).toString('base64url').slice(0, 64);
          // tax on top of the price, worked out the way the ledger will: per night, on room and extras, less the discount's share of that night
          const discountMinor = q.subtotalMinor - discounted;
          const shares = nightCuts ?? (discountMinor > 0n ? Money.ofMinor(discountMinor, cur).allocate(q.nights.map((n) => n.totalMinor)).map((m) => m.minor) : q.nights.map(() => 0n));
          const { byCode: taxes, total: taxTotal } = await this.taxOfStay(trx, propertyId, i.residency, q.nights, shares, { snap: snaps.get(pr.id), adults: i.adults, children: i.children, arrival: i.arrival });
          options.push({
            sortKey: discounted, roomOrder: types.indexOf(t),
            roomType: { id: t.id, code: t.code, name: t.name }, plan: { id: pr.id, code: pr.code, name: pr.name, mealPlan: pr.meal_plan, ...(isCompanyRate({ audience: pr.audience, companyIds: pr.company_ids }, i.companyId) ? { companyRate: true } : {}), ...(snaps.get(pr.id) ? { includes: [...new Set(snaps.get(pr.id)!.parts.map((x) => x.name))], excludes: snaps.get(pr.id)!.packages.flatMap((x) => x.exclusions) } : {}) },
            sellable: eligible, available: rooms >= 1, roomsLeft: Math.max(0, rooms), bookable, reasons: reasons.map((r) => ({ code: r.code, message: r.message })),
            nights: q.nights.map((n, k) => ({ date: n.date, source: n.source, ...(n.rules ? { rules: n.rules.map((x) => ({ name: x.name, kind: x.kind, change: `${x.deltaMinor < 0n ? '-' : ''}${fmt(x.deltaMinor < 0n ? -x.deltaMinor : x.deltaMinor, cur).amount}`, ...(x.kind === 'OCCUPANCY' && occ ? { occupancyPct: Math.floor((occ[n.date] ?? 0) / 100) } : {}) })) } : {}), room: fmt(n.roomMinor, cur).amount, extras: fmt(n.totalMinor - n.roomMinor, cur).amount, total: fmt(n.totalMinor, cur).amount,
              discountPct: exactCuts ? (n.totalMinor > 0n ? Number((shares[k]! * 10000n) / n.totalMinor) / 100 : 0) : promoHere ? pctHere : (nightBp[k] ?? 0) / 100, discount: fmt(shares[k]!, cur).amount, payable: fmt(n.totalMinor - shares[k]!, cur).amount })),
            subtotal: fmt(q.subtotalMinor, cur), discount: (promoHere ? pctHere : optPct ?? topPct) > 0 ? { pct: promoHere ? pctHere : optPct ?? topPct, amount: fmt(q.subtotalMinor - discounted, cur).amount, status: optDecision.effect === 'ALLOW' ? 'APPLIED' : 'APPROVAL_REQUIRED' } : null,
            promo: promoHere ? { code: promo!.code, name: promo!.name } : null,
            totalExTax: fmt(discounted, cur), pricesIncludeTax: inclusive.has(baseId) && rules.length > 0,
            taxNote: inclusive.has(baseId) && rules.length > 0 ? 'This plan’s prices include tax. Each night’s price is shown here as its amount before tax, with the tax that brings it back to the price.' : 'Amounts exclude tax. Taxes are added at the end of the quote and on the invoice.',
            taxes: taxes.map((e) => ({ code: e.code, ratePercent: e.rateBp / 100, taxable: fmt(e.taxableMinor, cur), tax: fmt(e.taxMinor, cur) })), taxTotal: fmt(taxTotal, cur), totalIncTax: fmt(discounted + taxTotal, cur),
            depositDue: fmt(q.depositDueMinor, cur), policy: q.policy,
            ...(fx ? { inCurrency: fxOut(fx, cur, { totalExTax: discounted, taxTotal, totalIncTax: discounted + taxTotal, depositDue: q.depositDueMinor }) } : {}),
            quoteToken: bookable ? this.signer.sign({ propertyId, planId: pr.id, roomTypeId: t.id, arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: i.extraBeds,
              channel: i.channel, residency: i.residency, companyId: i.companyId ?? null, agentId: i.agentId ?? null, currency: cur, subtotalMinor: discounted.toString(), discountPct: promoHere ? pctHere : optPct ?? i.discountPct, discountApproved: optDecision.effect === 'ALLOW', ...(approvedHere ? { approvalId: approval!.id } : {}), ...(promoHere ? { promoId: promo!.id } : {}), ...(exactCuts ? { nightCutsMinor: exactCuts.map((c) => c.toString()) } : perNight ? { nightBp } : {}), ...(fixedCut > 0n ? { discountAmountMinor: fixedCut.toString() } : {}),
              depositDueMinor: q.depositDueMinor.toString(), nightsHash, ...(fx ? { fxRateId: fx.id } : {}) }, 900, this.clock.now()) : null,
          });
        }
      }
      options.sort((a, b) => a.roomOrder - b.roomOrder || (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));          // room types in house order, cheapest rate first
      return { arrival: i.arrival, departure: i.departure, nights: nightsOf(i.arrival, i.departure).length, currency: cur, businessDate: p.business_date, member, fx: fx ? { id: fx.id, currency: fx.currency, rate: fx.rate, date: fx.date, source: fx.source } : null, promo: promo ? { code: promo.code, name: promo.name, discountPct: promo.bp / 100 } : null,
        options: options.map(({ sortKey: _k, roomOrder: _o, ...rest }) => rest) };
    });
  }
}

export { decide, addDays };
