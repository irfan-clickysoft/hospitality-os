import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { MANUAL_CHARGE_CODES } from '../folio/txn-codes.js';
import type { PackageSnap } from './package-split.js';
import { money } from './schemas.js';

/**
 * Phase 2, work package D1 (docs/opera-gap-analysis/03-phase-2-plan.md): packages and the rate plans that include them.
 * A package lists its parts (what it includes, each posted to its own charge code) and what it leaves out. A rate plan can include packages in its price;
 * a booking line keeps a copy of what its rate included on the day it was booked, and the night audit splits each night's room charge by that copy.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
/** The most one part can cost, in minor units: package_part.price_minor's CHECK. */
const MAX_PART_MINOR = 100_000_000n;
const PART_CODES = Object.keys(MANUAL_CHARGE_CODES) as [keyof typeof MANUAL_CHARGE_CODES, ...Array<keyof typeof MANUAL_CHARGE_CODES>];

const Part = z.object({
  name: z.string().trim().min(2).max(80), txnCode: z.enum(PART_CODES), price: money,
  basis: z.enum(['PER_ROOM', 'PER_ADULT', 'PER_CHILD', 'PER_PERSON']).default('PER_ROOM'), rhythm: z.enum(['EACH_NIGHT', 'ARRIVAL_NIGHT']).default('EACH_NIGHT'),
  usedOn: z.enum(['SAME_DAY', 'NEXT_DAY', 'NOT_COUNTED']).optional(),             // counting use (slice 3); a part with no price is not counted unless asked
}).strict();
const window = (v: { sellFrom?: string | null; sellTo?: string | null }) => !v.sellFrom || !v.sellTo || v.sellTo >= v.sellFrom;
export const CreatePackage = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,16}$/, '2 to 16 letters, digits, - or _'), name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(500).nullish(), exclusions: z.array(z.string().trim().min(2).max(120)).max(20).default([]),
  sellFrom: businessDate.nullish(), sellTo: businessDate.nullish(), parts: z.array(Part).min(1).max(12),
}).strict().refine(window, 'The last day it can be sold must be on or after the first');
export const UpdatePackage = z.object({
  name: z.string().trim().min(2).max(80).optional(), description: z.string().trim().max(500).nullish(), exclusions: z.array(z.string().trim().min(2).max(120)).max(20).optional(),
  sellFrom: businessDate.nullish(), sellTo: businessDate.nullish(), status: z.enum(['ACTIVE', 'INACTIVE']).optional(), parts: z.array(Part).min(1).max(12).optional(), version: z.number().int(),
}).strict();
export const PlanPackages = z.object({ packageIds: z.array(uuid).max(5) }).strict();

type PkgRow = { id: string; code: string; name: string; description: string | null; exclusions: string[]; sell_from: string | null; sell_to: string | null; status: string; version: number };
type PartRow = { id: string; package_id: string; name: string; txn_code: string; price_minor: string; basis: string; rhythm: string; used_on: string };

/** Whether a package can go into a booking made today: active, and inside its sale dates if it has any. */
export const onSale = (p: { status: string; sell_from: string | null; sell_to: string | null }, today: string) =>
  p.status === 'ACTIVE' && (!p.sell_from || p.sell_from <= today) && (!p.sell_to || today <= p.sell_to);

/**
 * What each rate plan includes for a booking made today: its packages that are on sale, with their parts. Plans with none map to null.
 * Used when a booking line is made (it keeps the copy) and by quotes, which show the tax the bill will carry.
 */
export async function planPackageSnaps(trx: Trx, planIds: readonly string[], today: string): Promise<Map<string, PackageSnap | null>> {
  const out = new Map<string, PackageSnap | null>(planIds.map((id) => [id, null]));
  if (!planIds.length) return out;
  const links = await trx.selectFrom('rate_plan_package as l').innerJoin('package as p', 'p.id', 'l.package_id')
    .select(['l.rate_plan_id', 'p.id', 'p.code', 'p.name', 'p.exclusions', 'p.status', 'p.sell_from', 'p.sell_to']).where('l.rate_plan_id', 'in', [...new Set(planIds)]).orderBy('p.code').execute();
  const live = links.filter((l) => onSale(l, today));
  if (!live.length) return out;
  const parts = await trx.selectFrom('package_part').selectAll().where('package_id', 'in', [...new Set(live.map((l) => l.id))]).orderBy('sort_order').execute();
  for (const planId of new Set(live.map((l) => l.rate_plan_id))) {
    const pk = live.filter((l) => l.rate_plan_id === planId);
    out.set(planId, {
      packages: pk.map((p) => ({ id: p.id, code: p.code, name: p.name, exclusions: p.exclusions })),
      parts: pk.flatMap((p) => parts.filter((x) => x.package_id === p.id).map((x) => ({ packageId: p.id, packageName: p.name, partId: x.id, name: x.name, txnCode: x.txn_code,
        priceMinor: String(x.price_minor), basis: x.basis, rhythm: x.rhythm, usedOn: x.used_on }))),
    });
  }
  return out;
}

@Injectable()
export class PackagesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async currency(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['currency']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return p.currency;
  }
  private view(p: PkgRow, parts: PartRow[], plans: Array<{ id: string; name: string }>, cur: string) {
    return { id: p.id, code: p.code, name: p.name, description: p.description, exclusions: p.exclusions, sellFrom: p.sell_from, sellTo: p.sell_to, status: p.status, version: p.version,
      parts: parts.map((x) => ({ id: x.id, name: x.name, txnCode: x.txn_code, price: Money.ofMinor(BigInt(x.price_minor), cur).toDecimalString(), basis: x.basis, rhythm: x.rhythm, usedOn: x.used_on })), plans };
  }
  private async load(trx: Trx, propertyId: string, ids?: string[]) {
    let q = trx.selectFrom('package').selectAll().where('property_id', '=', propertyId);
    if (ids) q = q.where('id', 'in', ids);
    const pkgs = (await q.orderBy('status').orderBy('code').execute()) as unknown as PkgRow[];
    if (!pkgs.length) return [];
    const [parts, links, cur] = await Promise.all([
      trx.selectFrom('package_part').selectAll().where('package_id', 'in', pkgs.map((p) => p.id)).orderBy('sort_order').execute() as unknown as Promise<PartRow[]>,
      trx.selectFrom('rate_plan_package as l').innerJoin('rate_plan as r', 'r.id', 'l.rate_plan_id').select(['l.package_id', 'r.id', 'r.name']).where('l.package_id', 'in', pkgs.map((p) => p.id)).orderBy('r.name').execute(),
      this.currency(trx, propertyId),
    ]);
    return pkgs.map((p) => this.view(p, parts.filter((x) => x.package_id === p.id), links.filter((l) => l.package_id === p.id).map((l) => ({ id: l.id, name: l.name })), cur));
  }
  private async insertParts(trx: Trx, packageId: string, parts: Array<z.infer<typeof Part>>, cur: string) {
    const priced = parts.map((x) => ({ ...x, minor: Money.parse(x.price, cur).minor }));
    const over = priced.find((x) => x.minor > MAX_PART_MINOR);            // the database's own limit on a part's price (migration 0136), said in words before it is reached
    if (over) throw fail(422, 'VALIDATION_FAILED', `The price of "${over.name}" is too high: a part can cost at most ${Money.ofMinor(MAX_PART_MINOR, cur).toDecimalString()} ${cur}`);
    await trx.insertInto('package_part').values(priced.map((x, k) => ({ tenant_id: currentTenant().tenantId, package_id: packageId, sort_order: k, name: x.name, txn_code: x.txnCode,
      price_minor: x.minor.toString(), basis: x.basis, rhythm: x.rhythm, used_on: x.usedOn ?? (x.minor > 0n ? 'SAME_DAY' : 'NOT_COUNTED') }))).execute();
  }

  async list(propertyId: string) {
    return this.tdb.tx(async (trx) => ({ items: await this.load(trx, propertyId), chargeCodes: Object.entries(MANUAL_CHARGE_CODES).map(([code, name]) => ({ code, name })) }));
  }

  async create(propertyId: string, body: unknown) {
    const i = parse(CreatePackage, body);
    return this.tdb.tx(async (trx) => {
      const cur = await this.currency(trx, propertyId);
      let row;
      try {
        row = await trx.insertInto('package').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, code: i.code, name: i.name, description: i.description ?? null,
          exclusions: i.exclusions as never, sell_from: i.sellFrom ?? null, sell_to: i.sellTo ?? null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      } catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DUPLICATE', `A package "${i.code}" already exists`); throw e; }
      await this.insertParts(trx, row.id, i.parts, cur);
      await this.audit.record(trx, { action: 'package.create', resourceType: 'package', resourceId: row.id, propertyId, after: i });
      return (await this.load(trx, propertyId, [row.id]))[0]!;
    });
  }

  async update(propertyId: string, id: string, body: unknown) {
    const i = parse(UpdatePackage, body);
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('package').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!cur) throw fail(404, 'NOT_FOUND', 'Package not found');
      if (cur.version !== i.version) throw fail(409, 'STALE', 'Someone else changed this package. Reload and try again.');
      const from = i.sellFrom === undefined ? cur.sell_from : i.sellFrom, to = i.sellTo === undefined ? cur.sell_to : i.sellTo;
      if (from && to && to < from) throw fail(422, 'VALIDATION_FAILED', 'The last day it can be sold must be on or after the first');
      const before = (await this.load(trx, propertyId, [id]))[0]!;
      await trx.updateTable('package').set({ ...(i.name !== undefined ? { name: i.name } : {}), ...(i.description !== undefined ? { description: i.description ?? null } : {}),
        ...(i.exclusions !== undefined ? { exclusions: i.exclusions as never } : {}), sell_from: from ?? null, sell_to: to ?? null, ...(i.status ? { status: i.status } : {}),
        version: sql`version + 1` as never, updated_at: new Date() }).where('id', '=', id).execute();
      if (i.parts) {                                                     // bookings already made keep their own copy, so the parts can simply be replaced
        await trx.deleteFrom('package_part').where('package_id', '=', id).execute();
        await this.insertParts(trx, id, i.parts, await this.currency(trx, propertyId));
      }
      const after = (await this.load(trx, propertyId, [id]))[0]!;
      await this.audit.record(trx, { action: 'package.update', resourceType: 'package', resourceId: id, propertyId, before, after });
      return after;
    });
  }

  /** The packages a rate plan includes in its price. Bookings already made keep what they were booked with. */
  async setPlanPackages(propertyId: string, planId: string, body: unknown) {
    const i = parse(PlanPackages, body);
    return this.tdb.tx(async (trx) => {
      const plan = await trx.selectFrom('rate_plan').select(['id', 'name']).where('id', '=', planId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!plan) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
      const ids = [...new Set(i.packageIds)];
      const found = ids.length ? await trx.selectFrom('package').select(['id', 'code']).where('id', 'in', ids).where('property_id', '=', propertyId).execute() : [];
      if (found.length !== ids.length) throw fail(422, 'VALIDATION_FAILED', 'A package is not one of this property’s');
      const before = (await trx.selectFrom('rate_plan_package').select('package_id').where('rate_plan_id', '=', planId).execute()).map((x) => x.package_id);
      await trx.deleteFrom('rate_plan_package').where('rate_plan_id', '=', planId).execute();
      if (ids.length) await trx.insertInto('rate_plan_package').values(ids.map((pid) => ({ tenant_id: currentTenant().tenantId, rate_plan_id: planId, package_id: pid, created_by: me() }))).execute();
      await this.audit.record(trx, { action: 'rate_plan.packages', resourceType: 'rate_plan', resourceId: planId, propertyId, before: { packageIds: before }, after: { packageIds: ids, codes: found.map((f) => f.code) } });
      return { planId, packageIds: ids };
    });
  }

  async planPackages(propertyId: string, planId: string) {
    return this.tdb.tx(async (trx) => {
      const plan = await trx.selectFrom('rate_plan').select('id').where('id', '=', planId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!plan) throw fail(404, 'NOT_FOUND', 'Rate plan not found');
      return { planId, packageIds: (await trx.selectFrom('rate_plan_package').select('package_id').where('rate_plan_id', '=', planId).execute()).map((x) => x.package_id) };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class PackagesController {
  constructor(@Inject(PackagesService) private readonly svc: PackagesService) {}
  @Get('packages') @RequirePermission('reservation.view', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.list(pid); }
  @Post('packages') @RequirePermission('rate.manage', P) create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.create(pid, b); }
  @Patch('packages/:id') @RequirePermission('rate.manage', P) update(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.update(pid, id, b); }
  @Get('rate-plans/:planId/packages') @RequirePermission('reservation.view', P) planPackages(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('planId', new ParseUUIDPipe()) plan: string) { return this.svc.planPackages(pid, plan); }
  @Put('rate-plans/:planId/packages') @RequirePermission('rate.manage', P) setPlanPackages(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('planId', new ParseUUIDPipe()) plan: string, @Body() b: unknown) { return this.svc.setPlanPackages(pid, plan, b); }
}
