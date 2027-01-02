import { Body, Controller, Get, HttpException, Inject, Injectable, Param, Patch, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 1, work package B1 (docs/opera-gap-analysis/01-phase-1-plan.md; register 04.17, 11.14): the one list of where bookings come from. The built-in sources
 * are always there; a business adds its own (Expedia, Trip.com, Instagram), each counted in reports as one of the built-in ones, and switches off built-in ones it
 * does not use. A booking, a commission rate, an OTA claim and every report keep the same code, and show the name the list gives it now.
 *
 * The code says what kind of source it is, and the rest of the system goes by that: OTA_… is an online travel agency, DIRECT_… a guest who came by themselves.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

export const SOURCES = ['WALK_IN', 'PHONE', 'WHATSAPP', 'WEBSITE', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER'] as const;
export const SOURCE_NAMES: Record<string, string> = { WALK_IN: 'Walk-in', PHONE: 'Phone', WHATSAPP: 'WhatsApp', WEBSITE: 'Website', OTA_BOOKING_COM: 'Booking.com', OTA_AIRBNB: 'Airbnb', OTA_AGODA: 'Agoda', OTA_OTHER: 'Other OTA', CORPORATE: 'Corporate', TRAVEL_AGENT: 'Travel agent', CRS: 'Reservation system', OTHER: 'Other' };
/** Built-in sources the system itself books with, so they cannot be switched off. */
const ALWAYS = new Set(['WALK_IN', 'PHONE', 'WEBSITE', 'CRS', 'OTHER']);
const isBuiltIn = (code: string) => (SOURCES as readonly string[]).includes(code);
export const isOta = (code: string) => code.startsWith('OTA_');

/** The shape of a source's code. Whether it is on the list is asked of the database (`checkSource`). */
export const SourceCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/, 'a booking source from the list');

interface Listed { code: string; name: string; nameUr: string | null; builtIn: boolean; ota: boolean; reportsAs: string; active: boolean; canSwitchOff: boolean }
/** The whole list, built-in sources first, in the order the desk knows them. */
export async function listSources(trx: Trx): Promise<Listed[]> {
  const rows = await trx.selectFrom('booking_source').select(['code', 'name', 'name_ur', 'reports_as', 'active']).orderBy('name').execute();
  const off = new Set(rows.filter((r) => r.name === null && !r.active).map((r) => r.code));
  return [
    ...SOURCES.map((code) => ({ code, name: SOURCE_NAMES[code]!, nameUr: null, builtIn: true, ota: isOta(code), reportsAs: code, active: !off.has(code), canSwitchOff: !ALWAYS.has(code) })),
    ...rows.filter((r) => r.name !== null).map((r) => ({ code: r.code, name: r.name!, nameUr: r.name_ur, builtIn: false, ota: isOta(r.code), reportsAs: r.reports_as!, active: r.active, canSwitchOff: true })),
  ];
}
/** The English name of every source, for reports and papers. */
export async function sourceNames(trx: Trx): Promise<Map<string, string>> { return new Map((await listSources(trx)).map((s) => [s.code, s.name])); }
/** For each source the business added: the built-in one it counts as, whose commission rate and payment policies it follows until it has its own. */
export async function sourceParents(trx: Trx): Promise<Map<string, string>> {
  return new Map((await trx.selectFrom('booking_source').select(['code', 'reports_as']).where('name', 'is not', null).execute()).map((r) => [r.code, r.reports_as!]));
}
/** A source for a booking being made or corrected: on the list, and (`pick`) switched on. */
export async function checkSource(trx: Trx, code: string, o: { pick?: boolean } = {}) {
  const r = await trx.selectFrom('booking_source').select(['name', 'active']).where('code', '=', code).executeTakeFirst();
  if (!isBuiltIn(code) && (!r || r.name === null)) throw fail(400, 'VALIDATION_FAILED', 'Choose where the booking came from, from the list');
  if (o.pick && r && !r.active) throw fail(422, 'SOURCE_OFF', 'This booking source is switched off. Choose another, or switch it on again in the list');
}

/** Well-known places to start from, so that their code is the same at every business. */
const KNOWN: Record<string, string> = { 'expedia': 'OTA_EXPEDIA', 'trip.com': 'OTA_TRIP', 'vrbo': 'OTA_VRBO', 'hostelworld': 'OTA_HOSTELWORLD' };
/** A code made from the name: OTA_EXPEDIA, DIRECT_INSTAGRAM. */
export function sourceCodeFrom(name: string, kind: 'OTA' | 'DIRECT'): string {
  const known = KNOWN[name.trim().toLowerCase()]; if (known && kind === 'OTA') return known;
  const c = name.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28).replace(/_+$/, '');
  return `${kind}_${c || 'SOURCE'}`;
}

const name = z.string().trim().min(2).max(60);
const nameUr = z.string().trim().max(60).transform((v) => v || null).nullish();
const Counted = z.enum(['PHONE', 'WHATSAPP', 'WEBSITE', 'OTHER']);
const Create = z.object({
  name, nameUr, kind: z.enum(['OTA', 'DIRECT']),
  /** What a source that is not an OTA counts as in reports that show only the built-in ones. An OTA counts as "Other OTA". */
  reportsAs: Counted.optional(),
}).strict().refine((v) => v.kind === 'DIRECT' || v.reportsAs === undefined, { message: 'An online travel agency counts as Other OTA', path: ['reportsAs'] });
const Update = z.object({ name: name.optional(), nameUr, reportsAs: Counted.optional(), active: z.boolean().optional() }).strict().refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one thing');
const unique = (e: unknown) => (e as { code?: string })?.code === '23505';

@Injectable()
export class SourcesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  list() { return this.tdb.tx(async (trx) => ({ items: await listSources(trx) })); }
  private async one(trx: Trx, code: string) { return (await listSources(trx)).find((s) => s.code === code)!; }
  /** A name is used once, the built-in ones included: "Airbnb" twice on the list would split its bookings. */
  private async free(trx: Trx, wanted: string, except?: string) {
    const same = (await listSources(trx)).find((s) => s.code !== except && s.name.toLowerCase() === wanted.toLowerCase());
    if (same) throw fail(409, 'SOURCE_EXISTS', 'There is already a booking source with this name');
  }

  create(body: unknown) {
    const i = parse(Create, body);
    return this.tdb.tx(async (trx) => {
      await this.free(trx, i.name);
      const taken = new Set((await listSources(trx)).map((s) => s.code)); const base = sourceCodeFrom(i.name, i.kind); let code = base;
      for (let n = 2; taken.has(code); n++) code = `${base}_${n}`;
      try {
        await trx.insertInto('booking_source').values({ tenant_id: currentTenant().tenantId, code, name: i.name, name_ur: i.nameUr ?? null, reports_as: i.kind === 'OTA' ? 'OTA_OTHER' : i.reportsAs ?? 'OTHER', created_by: currentTenant().actorId! }).execute();
      } catch (e) { if (unique(e)) throw fail(409, 'SOURCE_EXISTS', 'There is already a booking source with this name'); throw e; }
      const made = await this.one(trx, code);
      await this.audit.record(trx, { action: 'booking_source.create', resourceType: 'booking_source', resourceId: code, after: made });
      return made;
    });
  }

  update(code: string, body: unknown) {
    const i = parse(Update, body);
    return this.tdb.tx(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`booking-source:${currentTenant().tenantId}`}))`.execute(trx);
      const before = (await listSources(trx)).find((s) => s.code === code); if (!before) throw fail(404, 'NOT_FOUND', 'No such booking source');
      if (before.builtIn) {
        if (i.name !== undefined || i.nameUr !== undefined || i.reportsAs !== undefined) throw fail(409, 'SOURCE_BUILT_IN', 'A built-in source keeps its name; it can only be switched off');
        if (i.active === false && !before.canSwitchOff) throw fail(409, 'SOURCE_ALWAYS_ON', 'The system itself books with this source, so it stays on');
        await trx.insertInto('booking_source').values({ tenant_id: currentTenant().tenantId, code, name: null, name_ur: null, reports_as: null, active: i.active!, created_by: currentTenant().actorId! })
          .onConflict((c) => c.columns(['tenant_id', 'code']).doUpdateSet({ active: i.active!, updated_at: new Date() })).execute();
      } else {
        if (i.reportsAs !== undefined && before.ota) throw fail(422, 'VALIDATION_FAILED', 'An online travel agency counts as Other OTA');
        if (i.name !== undefined) await this.free(trx, i.name, code);
        await trx.updateTable('booking_source').set({ ...(i.name !== undefined ? { name: i.name } : {}), ...(i.nameUr !== undefined ? { name_ur: i.nameUr } : {}), ...(i.reportsAs !== undefined ? { reports_as: i.reportsAs } : {}), ...(i.active !== undefined ? { active: i.active } : {}), updated_at: new Date() })
          .where('code', '=', code).execute();
      }
      const after = await this.one(trx, code);
      await this.audit.record(trx, { action: 'booking_source.update', resourceType: 'booking_source', resourceId: code, before, after });
      return after;
    });
  }
}

@Controller('v1/booking-sources')
export class SourcesController {
  constructor(@Inject(SourcesService) private readonly svc: SourcesService) {}
  /** Anyone who works at a branch: bookings, bills and reports all show these names. */
  @Get() @RequirePermission('property.view', { anyScope: true }) list() { return this.svc.list(); }
  /** The list belongs to the whole business, so changing it needs the right to manage properties across the business. */
  @Post() @RequirePermission('property.manage') create(@Body() b: unknown) { return this.svc.create(b); }
  @Patch(':code') @RequirePermission('property.manage') update(@Param('code') code: string, @Body() b: unknown) { return this.svc.update(code, b); }
}
