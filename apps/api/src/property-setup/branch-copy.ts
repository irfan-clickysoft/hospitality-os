import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { HORIZON_DAYS, InventoryService } from '../inventory/inventory.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
type Plan = Selectable<DB['rate_plan']>; type Addon = Selectable<DB['addon']>; type Prop = Selectable<DB['property']>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const Ids = z.array(z.string().uuid()).min(1).max(20);
const CopyPlan = z.object({ to: Ids, prices: z.boolean().default(true), apply: z.boolean().default(false) }).strict();
export const SETTING_PARTS = ['roomTypes', 'extras', 'packages', 'policies'] as const;
const CopySettings = z.object({ from: z.string().uuid(), parts: z.array(z.enum(SETTING_PARTS)).min(1).max(4), apply: z.boolean().default(false) }).strict();

/** One difference shown before anything is copied. A value too long or too structured to show (a cancellation rule, house rules) is named without its values. */
export interface Change { field: string; from?: string | number | boolean | null; to?: string | number | boolean | null }
type Kind = 'value' | 'money' | 'list' | 'time' | 'hidden';

/** A stable text of any stored value, so two branches' values compare equal whatever order a JSON object's keys came back in. */
const canon = (v: unknown): string => {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(String(v));
};
const show = (v: unknown, kind: Kind, cur: string): string | number | boolean | null => {
  if (v === null || v === undefined) return null;
  if (kind === 'money') return Money.ofMinor(BigInt(v as string), cur).toDecimalString();
  if (kind === 'list') return (v as unknown[]).join(', ');
  if (kind === 'time') return String(v).slice(0, 5);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return typeof v === 'number' || typeof v === 'boolean' ? v : String(v);
};
/** The columns of `fields` whose values differ, as changes to show and as the update to make. JSON columns are written as JSON text. */
function diff<R extends Record<string, unknown>>(src: R, tgt: R | null, fields: ReadonlyArray<readonly [string, keyof R & string, Kind]>, cur: string, json: ReadonlySet<string> = new Set()) {
  const changes: Change[] = []; const set: Record<string, unknown> = {};
  for (const [field, col, kind] of fields) {
    if (tgt && canon(src[col]) === canon(tgt[col])) continue;
    changes.push(kind === 'hidden' ? { field } : { field, from: tgt ? show(tgt[col], kind, cur) : null, to: show(src[col], kind, cur) });
    set[col] = json.has(col) && src[col] !== null && src[col] !== undefined ? JSON.stringify(src[col]) : src[col];
  }
  return { changes, set };
}

const PLAN_TERMS = [
  ['name', 'name', 'value'], ['description', 'description', 'value'], ['mealPlan', 'meal_plan', 'value'], ['audience', 'audience', 'value'], ['residency', 'residency', 'value'],
  ['channels', 'channels', 'list'], ['companies', 'company_ids', 'hidden'], ['minLos', 'min_los', 'value'], ['maxLos', 'max_los', 'value'], ['minAdvanceDays', 'min_advance_days', 'value'],
  ['maxAdvanceDays', 'max_advance_days', 'value'], ['extraBed', 'extra_bed_minor', 'money'], ['extraAdultMeal', 'extra_adult_meal_minor', 'money'], ['extraChildMeal', 'extra_child_meal_minor', 'money'],
  ['cancellationRule', 'cancellation_rule', 'hidden'], ['noShowRule', 'no_show_rule', 'hidden'], ['depositRule', 'deposit_rule', 'hidden'], ['validFrom', 'valid_from', 'value'], ['validTo', 'valid_to', 'value'],
  ['promoOnly', 'promo_only', 'value'], ['commissionable', 'commissionable', 'value'], ['commissionPct', 'commission_pct', 'value'],
] as const;
const PLAN_JSON = new Set(['cancellation_rule', 'no_show_rule', 'deposit_rule']);
const ROOM_TYPE_FIELDS = [
  ['name', 'name', 'value'], ['description', 'description', 'value'], ['maxAdults', 'max_adults', 'value'], ['maxChildren', 'max_children', 'value'], ['maxOccupancy', 'max_occupancy', 'value'],
  ['baseOccupancy', 'base_occupancy', 'value'], ['bedType', 'bed_type', 'value'], ['bedConfig', 'bed_config', 'value'], ['sizeSqm', 'size_sqm', 'value'], ['overbookLimit', 'default_overbook_limit', 'value'],
] as const;
const EXTRA_FIELDS = [['name', 'name', 'value'], ['description', 'description', 'value'], ['kind', 'kind', 'value'], ['chargeCode', 'txn_code', 'value'], ['price', 'price_minor', 'money'], ['housekeepingPosts', 'hk_post', 'value']] as const;
/** The branch's house policies: times, the week's weekend, early and late fees, same-day stays, no-shows, registration and housekeeping. Not its name, address, look, currency or guest information, which are its own. */
const POLICY_FIELDS = [
  ['checkInTime', 'check_in_time', 'time'], ['checkOutTime', 'check_out_time', 'time'], ['weekendDays', 'weekend_days', 'list'], ['timingFees', 'timing_fee_rule', 'hidden'],
  ['shortStays', 'short_stay_rule', 'hidden'], ['rollingNoShowNights', 'rolling_no_show_nights', 'value'], ['registrationRules', 'registration_rules', 'hidden'], ['registrationStrict', 'registration_strict', 'value'],
  ['nicopAloneOk', 'nicop_alone_ok', 'value'], ['houseRules', 'house_rules', 'hidden'], ['terms', 'terms_text', 'hidden'], ['inspection', 'hk_require_inspection', 'value'], ['pickup', 'hk_pickup', 'value'],
  ['turndown', 'hk_turndown', 'value'], ['turndownAt', 'hk_turndown_at', 'time'], ['countPackageUse', 'count_package_use', 'value'],
] as const;
const POLICY_JSON = new Set(['timing_fee_rule', 'short_stay_rule', 'house_rules']);

/**
 * Branch set-up shared across a group (D7): a rate plan made once and copied to chosen branches, and a branch's settings copied from another. Each is
 * shown first as what would change at each branch, and made only when asked. Plans and room types are matched by their codes. A plan, an extra or a
 * package new to a branch starts switched off, for the branch to switch on when it is ready; what a branch already has keeps whether it is on.
 */
@Injectable()
export class BranchCopyService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(OutboxService) private readonly outbox: OutboxService, @Inject(InventoryService) private readonly inv: InventoryService) {}

  /** The other branches this person may copy a rate plan to (they manage rates there) and copy settings from (they can see them). */
  async branches(propertyId: string) {
    const me = currentTenant().actorId!;
    const [rates, view] = await Promise.all([this.authz.allowedBranches(me, 'rate.manage'), this.authz.allowedBranches(me, 'property.view')]);
    const rows = await this.tdb.tx((trx) => trx.selectFrom('property').select(['id', 'name', 'code', 'currency']).where('id', '<>', propertyId).where('status', '<>', 'ARCHIVED' as never).orderBy('name').execute());
    const ok = (s: typeof rates, id: string) => s.all || s.ids.includes(id);
    return { rates: rows.filter((p) => ok(rates, p.id)), settingsFrom: rows.filter((p) => ok(view, p.id)) };
  }

  async copyPlan(sourceId: string, planId: string, body: unknown) {
    const i = parse(CopyPlan, body); const to = [...new Set(i.to)];
    if (to.includes(sourceId)) throw fail(422, 'COPY_TO_ITSELF', 'A plan is copied to other branches, not to its own.');
    const scope = await this.authz.allowedBranches(currentTenant().actorId!, 'rate.manage');
    const barred = scope.all ? [] : to.filter((id) => !scope.ids.includes(id));
    if (barred.length) throw fail(403, 'BRANCH_NOT_ALLOWED', 'You may not manage rates at one of these branches.', { branches: barred });
    return this.tdb.tx(async (trx) => {
      const src = await trx.selectFrom('rate_plan').selectAll().where('id', '=', planId).where('property_id', '=', sourceId).executeTakeFirst();
      if (!src) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
      const sp = await trx.selectFrom('property').select(['id', 'name', 'currency']).where('id', '=', sourceId).executeTakeFirstOrThrow();
      const parent = src.parent_rate_plan_id ? await trx.selectFrom('rate_plan').selectAll().where('id', '=', src.parent_rate_plan_id).executeTakeFirstOrThrow() : null;
      const props = await trx.selectFrom('property').select(['id', 'name', 'currency']).where('id', 'in', to).execute();
      if (props.length !== to.length) throw fail(404, 'NOT_FOUND', 'A branch was not found');
      const srcTypes = new Map((await trx.selectFrom('room_type').select(['id', 'code', 'name']).where('property_id', '=', sourceId).execute()).map((r) => [r.id, r]));
      const srcBase = i.prices && src.kind === 'BASE' ? await trx.selectFrom('rate_base').selectAll().where('rate_plan_id', '=', planId).execute() : [];
      const srcPkgs = (await trx.selectFrom('rate_plan_package as l').innerJoin('package as p', 'p.id', 'l.package_id').select('p.code').where('l.rate_plan_id', '=', planId).execute()).map((x) => x.code);
      const branches = [];
      for (const id of to) branches.push(await this.planTo(trx, { src, parent, cur: sp.currency, srcTypes, srcBase, srcPkgs, from: sp }, props.find((p) => p.id === id)!, i.apply));
      return { plan: { id: src.id, code: src.code, name: src.name }, prices: i.prices && src.kind === 'BASE', applied: i.apply, branches };
    });
  }

  private async planTo(trx: Trx, s: { src: Plan; parent: Plan | null; cur: string; srcTypes: Map<string, { id: string; code: string; name: string }>; srcBase: Array<Selectable<DB['rate_base']>>; srcPkgs: string[]; from: { id: string; name: string } },
    p: { id: string; name: string; currency: string }, apply: boolean) {
    const head = { propertyId: p.id, name: p.name };
    if (p.currency !== s.cur) return { ...head, action: 'CANNOT' as const, reason: 'CURRENCY_DIFFERS', changes: [], prices: [], missingRoomTypes: [], packages: { add: [], missing: [] } };
    const tgt = await trx.selectFrom('rate_plan').selectAll().where('property_id', '=', p.id).where('code', '=', s.src.code).executeTakeFirst() ?? null;
    let parentId: string | null = null;
    if (s.parent) {
      const tp = await trx.selectFrom('rate_plan').select(['id', 'kind']).where('property_id', '=', p.id).where('code', '=', s.parent.code).executeTakeFirst();
      if (!tp || tp.kind !== 'BASE') return { ...head, action: 'CANNOT' as const, reason: 'PARENT_MISSING', parentCode: s.parent.code, changes: [], prices: [], missingRoomTypes: [], packages: { add: [], missing: [] } };
      parentId = tp.id;
    }
    if (tgt && tgt.kind !== s.src.kind) return { ...head, action: 'CANNOT' as const, reason: 'KIND_DIFFERS', changes: [], prices: [], missingRoomTypes: [], packages: { add: [], missing: [] } };
    if (tgt && s.src.kind === 'DERIVED' && (tgt.parent_rate_plan_id !== parentId || tgt.derive_type !== s.src.derive_type || String(tgt.derive_value) !== String(s.src.derive_value) || tgt.derive_round_minor !== s.src.derive_round_minor)) {
      return { ...head, action: 'CANNOT' as const, reason: 'DERIVATION_DIFFERS', changes: [], prices: [], missingRoomTypes: [], packages: { add: [], missing: [] } };
    }
    const fields = s.src.kind === 'BASE' ? [...PLAN_TERMS, ['pricesIncludeTax', 'prices_include_tax', 'value'] as const] : PLAN_TERMS;
    const { changes, set } = diff(s.src as unknown as Record<string, unknown>, tgt as unknown as Record<string, unknown> | null, fields as never, s.cur, PLAN_JSON);
    // prices, room type by room type code
    const tTypes = new Map((await trx.selectFrom('room_type').select(['id', 'code', 'name']).where('property_id', '=', p.id).where('status', '=', 'ACTIVE').execute()).map((r) => [r.code, r]));
    const tBase = tgt ? new Map((await trx.selectFrom('rate_base').selectAll().where('rate_plan_id', '=', tgt.id).execute()).map((b) => [b.room_type_id, b])) : new Map();
    const prices: Array<{ roomType: string; name: string; from: string | null; to: string; row: Selectable<DB['rate_base']>; roomTypeId: string }> = []; const missingRoomTypes: string[] = [];
    const money = (m: unknown) => Money.ofMinor(BigInt(m as string), s.cur).toDecimalString();
    for (const b of s.srcBase) {
      const code = s.srcTypes.get(b.room_type_id)?.code; if (!code) continue;
      const t = tTypes.get(code); if (!t) { missingRoomTypes.push(code); continue; }
      const had = tBase.get(t.id);
      const same = had && canon([had.amount_minor, had.weekend_amount_minor, had.extra_adult_minor, had.extra_child_minor]) === canon([b.amount_minor, b.weekend_amount_minor, b.extra_adult_minor, b.extra_child_minor]);
      if (!same) prices.push({ roomType: code, name: t.name, from: had ? money(had.amount_minor) : null, to: money(b.amount_minor), row: b, roomTypeId: t.id });
    }
    // the packages the plan includes, by package code
    const tPkgs = s.srcPkgs.length ? await trx.selectFrom('package').select(['id', 'code']).where('property_id', '=', p.id).where('code', 'in', s.srcPkgs).execute() : [];
    const linked = tgt ? new Set((await trx.selectFrom('rate_plan_package').select('package_id').where('rate_plan_id', '=', tgt.id).execute()).map((x) => x.package_id)) : new Set<string>();
    const pkgAdd = tPkgs.filter((x) => !linked.has(x.id)); const pkgMissing = s.srcPkgs.filter((c) => !tPkgs.some((x) => x.code === c));
    const action = !tgt ? 'CREATE' as const : changes.length || prices.length || pkgAdd.length ? 'UPDATE' as const : 'NOTHING' as const;
    const out = { ...head, action, changes, prices: prices.map(({ roomType, name, from, to }) => ({ roomType, name, from, to })), missingRoomTypes, packages: { add: pkgAdd.map((x) => x.code), missing: pkgMissing }, ...(action === 'CREATE' ? { startsOff: true } : {}) };
    if (!apply || action === 'NOTHING') return out;

    const t = currentTenant(); let planId: string;
    if (!tgt) {
      const { id: _id, tenant_id: _t, property_id: _p, version: _v, created_at: _c, status: _s, parent_rate_plan_id: _pp, ...rest } = s.src;
      const row = await trx.insertInto('rate_plan').values({ ...rest, tenant_id: t.tenantId, property_id: p.id, status: 'INACTIVE', parent_rate_plan_id: parentId,
        cancellation_rule: rest.cancellation_rule === null ? null : JSON.stringify(rest.cancellation_rule), no_show_rule: rest.no_show_rule === null ? null : JSON.stringify(rest.no_show_rule),
        deposit_rule: rest.deposit_rule === null ? null : JSON.stringify(rest.deposit_rule) } as never).returning('id').executeTakeFirstOrThrow();
      planId = row.id;
    } else {
      planId = tgt.id;
      if (changes.length) {
        await trx.updateTable('rate_plan').set({ ...set, version: sql`version + 1` } as never).where('id', '=', tgt.id).execute();
        if ('prices_include_tax' in set) await trx.updateTable('rate_plan').set({ prices_include_tax: set.prices_include_tax as boolean }).where('parent_rate_plan_id', '=', tgt.id).execute();     // its derived plans follow it
      }
    }
    for (const x of prices) {
      await trx.insertInto('rate_base').values({ tenant_id: t.tenantId, property_id: p.id, rate_plan_id: planId, room_type_id: x.roomTypeId, amount_minor: x.row.amount_minor, weekend_amount_minor: x.row.weekend_amount_minor,
        extra_adult_minor: x.row.extra_adult_minor, extra_child_minor: x.row.extra_child_minor })
        .onConflict((oc) => oc.columns(['tenant_id', 'rate_plan_id', 'room_type_id']).doUpdateSet((eb) => ({ amount_minor: eb.ref('excluded.amount_minor'), weekend_amount_minor: eb.ref('excluded.weekend_amount_minor'),
          extra_adult_minor: eb.ref('excluded.extra_adult_minor'), extra_child_minor: eb.ref('excluded.extra_child_minor') }))).execute();
    }
    if (pkgAdd.length) await trx.insertInto('rate_plan_package').values(pkgAdd.map((x) => ({ tenant_id: t.tenantId, rate_plan_id: planId, package_id: x.id, created_by: t.actorId! }))).execute();
    await this.audit.record(trx, { action: 'rate_plan.copy', resourceType: 'rate_plan', resourceId: planId, propertyId: p.id,
      after: { from: { propertyId: s.from.id, branch: s.from.name, planId: s.src.id, code: s.src.code }, action, changes, prices: out.prices, packages: out.packages } });
    await this.outbox.publish(trx, { aggregateType: 'rate_plan', aggregateId: planId, eventType: 'RateChanged', propertyId: p.id, payload: { reason: 'plan_copied' } });
    return { ...out, planId };
  }

  /** Copies the chosen parts of another branch's settings to this one. */
  async copySettings(targetId: string, body: unknown) {
    const i = parse(CopySettings, body); const parts = new Set(i.parts);
    if (i.from === targetId) throw fail(422, 'COPY_TO_ITSELF', 'Choose another branch to copy from.');
    const view = await this.authz.allowedBranches(currentTenant().actorId!, 'property.view');
    if (!view.all && !view.ids.includes(i.from)) throw fail(403, 'BRANCH_NOT_ALLOWED', 'You may not see that branch’s settings.', { branches: [i.from] });
    return this.tdb.tx(async (trx) => {
      const src = await trx.selectFrom('property').selectAll().where('id', '=', i.from).executeTakeFirst();
      const tgt = await trx.selectFrom('property').selectAll().where('id', '=', targetId).executeTakeFirst();
      if (!src || !tgt) throw fail(404, 'NOT_FOUND', 'Branch not found');
      const sameMoney = src.currency === tgt.currency;
      const out: Record<string, unknown> = { from: { id: src.id, name: src.name }, applied: i.apply };
      if (parts.has('roomTypes')) out.roomTypes = await this.roomTypes(trx, src, tgt, i.apply);
      if (parts.has('extras')) out.extras = sameMoney ? await this.extras(trx, src, tgt, i.apply) : { cannot: 'CURRENCY_DIFFERS', items: [] };
      if (parts.has('packages')) out.packages = sameMoney ? await this.packages(trx, src, tgt, i.apply) : { cannot: 'CURRENCY_DIFFERS', items: [] };
      if (parts.has('policies')) out.policies = await this.policies(trx, src, tgt, i.apply);
      if (i.apply) await this.audit.record(trx, { action: 'property.settings_copy', resourceType: 'property', resourceId: targetId, propertyId: targetId, after: out });
      return out;
    });
  }

  private async roomTypes(trx: Trx, src: Prop, tgt: Prop, apply: boolean) {
    const from = await trx.selectFrom('room_type').selectAll().where('property_id', '=', src.id).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
    const have = new Map((await trx.selectFrom('room_type').selectAll().where('property_id', '=', tgt.id).execute()).map((r) => [r.code, r]));
    const items = []; let same = 0;
    for (const r of from) {
      const h = have.get(r.code) ?? null;
      if (h?.status === 'ARCHIVED') { items.push({ code: r.code, name: r.name, action: 'SKIP' as const, reason: 'ARCHIVED_HERE', changes: [] }); continue; }
      const { changes, set } = diff(r as unknown as Record<string, unknown>, h as unknown as Record<string, unknown> | null, ROOM_TYPE_FIELDS as never, tgt.currency);
      if (h && !changes.length) { same++; continue; }
      items.push({ code: r.code, name: r.name, action: h ? 'UPDATE' as const : 'CREATE' as const, changes });
      if (!apply) continue;
      if (h) await trx.updateTable('room_type').set({ ...set, version: sql`version + 1` } as never).where('id', '=', h.id).execute();
      else {
        const { id: _i, tenant_id: _t, property_id: _p, version: _v, created_at: _c, status: _s, ...rest } = r;
        const row = await trx.insertInto('room_type').values({ ...rest, tenant_id: tgt.tenant_id, property_id: tgt.id } as never).returning('id').executeTakeFirstOrThrow();
        if (tgt.status === 'LIVE') await this.inv.ensureHorizon(trx, tgt.id, tgt.business_date, addDays(tgt.business_date, HORIZON_DAYS), row.id);     // a type without rooms yet has nothing to sell
      }
    }
    return { items, same };
  }

  private async extras(trx: Trx, src: Prop, tgt: Prop, apply: boolean) {
    const from = await trx.selectFrom('addon').selectAll().where('property_id', '=', src.id).where('status', '=', 'ACTIVE').orderBy('code').execute();
    const have = new Map((await trx.selectFrom('addon').selectAll().where('property_id', '=', tgt.id).execute()).map((r) => [r.code, r]));
    const items = []; let same = 0; const me = currentTenant().actorId!;
    for (const r of from) {
      const h: Addon | null = have.get(r.code) ?? null;
      const { changes, set } = diff(r as unknown as Record<string, unknown>, h as unknown as Record<string, unknown> | null, EXTRA_FIELDS as never, tgt.currency);
      if (h && !changes.length) { same++; continue; }
      items.push({ code: r.code, name: r.name, action: h ? 'UPDATE' as const : 'CREATE' as const, changes, ...(h ? {} : { startsOff: true }) });
      if (!apply) continue;
      if (h) await trx.updateTable('addon').set({ ...set, version: sql`version + 1`, updated_at: sql`now()` } as never).where('id', '=', h.id).execute();
      else await trx.insertInto('addon').values({ tenant_id: tgt.tenant_id, property_id: tgt.id, code: r.code, name: r.name, description: r.description, kind: r.kind, txn_code: r.txn_code, price_minor: r.price_minor, hk_post: r.hk_post, status: 'INACTIVE', created_by: me }).execute();
    }
    return { items, same };
  }

  /** Packages new to the branch are copied with their parts; one it already has is left as it is, since bookings may already include it. */
  private async packages(trx: Trx, src: Prop, tgt: Prop, apply: boolean) {
    const from = await trx.selectFrom('package').selectAll().where('property_id', '=', src.id).where('status', '=', 'ACTIVE').orderBy('code').execute();
    const have = new Set((await trx.selectFrom('package').select('code').where('property_id', '=', tgt.id).execute()).map((r) => r.code));
    const items = []; const me = currentTenant().actorId!;
    for (const pk of from) {
      if (have.has(pk.code)) { items.push({ code: pk.code, name: pk.name, action: 'SKIP' as const, reason: 'EXISTS_HERE', changes: [] }); continue; }
      const parts = await trx.selectFrom('package_part').selectAll().where('package_id', '=', pk.id).orderBy('sort_order').execute();
      items.push({ code: pk.code, name: pk.name, action: 'CREATE' as const, changes: parts.map((x) => ({ field: 'part', to: `${x.name} · ${x.txn_code} · ${Money.ofMinor(BigInt(x.price_minor), tgt.currency).toDecimalString()}` })), startsOff: true });
      if (!apply) continue;
      const row = await trx.insertInto('package').values({ tenant_id: tgt.tenant_id, property_id: tgt.id, code: pk.code, name: pk.name, description: pk.description, exclusions: pk.exclusions, sell_from: pk.sell_from, sell_to: pk.sell_to, status: 'INACTIVE', created_by: me }).returning('id').executeTakeFirstOrThrow();
      if (parts.length) await trx.insertInto('package_part').values(parts.map((x) => ({ tenant_id: tgt.tenant_id, package_id: row.id, sort_order: x.sort_order, name: x.name, txn_code: x.txn_code, price_minor: x.price_minor, basis: x.basis, rhythm: x.rhythm, used_on: x.used_on }))).execute();
    }
    return { items, same: 0 };
  }

  private async policies(trx: Trx, src: Prop, tgt: Prop, apply: boolean) {
    const { changes, set } = diff(src as unknown as Record<string, unknown>, tgt as unknown as Record<string, unknown>, POLICY_FIELDS as never, tgt.currency, POLICY_JSON);
    if (apply && changes.length) await trx.updateTable('property').set({ ...set, version: sql`version + 1` } as never).where('id', '=', tgt.id).execute();
    return { changes };
  }
}

const P = { scope: (req: { params: { propertyId: string } }) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class BranchCopyController {
  constructor(@Inject(BranchCopyService) private readonly svc: BranchCopyService) {}
  @Get('copy-branches') @RequirePermission('property.view', P)
  branches(@Param('propertyId', uuid()) id: string) { return this.svc.branches(id); }
  /** Without `apply`, what would change at each branch; with it, the copy. */
  @Post('rate-plans/:planId/copy') @RequirePermission('rate.manage', P) @HttpCode(200)
  copyPlan(@Param('propertyId', uuid()) id: string, @Param('planId', uuid()) plan: string, @Body() b: unknown) { return this.svc.copyPlan(id, plan, b); }
  @Post('copy-settings') @RequirePermission('property.manage', P) @HttpCode(200)
  copySettings(@Param('propertyId', uuid()) id: string, @Body() b: unknown) { return this.svc.copySettings(id, b); }
}
