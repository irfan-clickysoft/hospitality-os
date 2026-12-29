import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, RouteKey } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { openWindowIn, ROUTE_KEYS } from '../folio/windows.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D2, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): standing billing instructions per company (11.04). The company says
 * which kinds of charge it pays for, in the kinds the bill routing of Phase 1 (A5) knows, and leaves a note for the desk. Each new booking for the
 * company then gets a window paid by the company, with those kinds routed to it; a booking made before can be given them from its bill. Kinds the desk
 * has already routed elsewhere are left as the desk set them. A group booking keeps its own master bill and is left alone.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const ANY = { anyScope: true } as const;
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

const Instructions = z.object({
  pays: z.array(z.enum(ROUTE_KEYS)).max(ROUTE_KEYS.length),
  note: z.string().trim().max(500).nullish(),
  noReminders: z.boolean().optional(),
  version: z.number().int().min(1),
}).strict();

/**
 * Gives a booking its company's billing instructions: a window paid by the company (the one it has already, if open) and each kind of charge the company
 * pays for routed to it, unless the desk has routed that kind already. Returns null where there is nothing to do: no company, no instruction, a group
 * booking, or a company that is archived.
 */
export async function applyCompanyBilling(trx: Trx, folios: FolioService, propertyId: string, reservationId: string) {
  const r = await trx.selectFrom('reservation').select(['id', 'company_id', 'group_id', 'currency', 'status']).where('id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
  if (!r?.company_id || r.group_id) return null;
  const c = await trx.selectFrom('company').select(['id', 'name', 'status', 'billing_pays', 'billing_note']).where('id', '=', r.company_id).executeTakeFirst();
  if (!c || c.status === 'ARCHIVED' || c.billing_pays.length === 0) return null;
  await folios.ensureGuestFolio(trx, propertyId, reservationId);
  const bills = await folios.stayFolios(trx, reservationId);
  let w = bills.find((b) => b.folio_type === 'WINDOW' && b.company_id === c.id && b.status === 'OPEN');
  let opened = false;
  const win = w ? { id: w.id, no: w.window_no ?? 2, folioNo: w.folio_no } : await openWindowIn(trx, folios, propertyId, { id: r.id, currency: r.currency }, c.name.slice(0, 60), { guest_id: null, company_id: c.id, payer_name: null });
  if (!w) opened = true;
  const set = new Set((await trx.selectFrom('folio_route').select('route_key').where('reservation_id', '=', reservationId).execute()).map((x) => x.route_key as string));
  const routed: string[] = [];
  for (const key of c.billing_pays) {
    if (set.has(key)) continue;
    await trx.insertInto('folio_route').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, route_key: key as RouteKey, folio_id: win.id, created_by: currentTenant().actorId ?? null } as never).execute();
    routed.push(key);
  }
  const kept = c.billing_pays.filter((k) => set.has(k));
  await trx.insertInto('reservation_history').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, reservation_room_id: null, action: 'COMPANY_BILLING',
    from_status: null, to_status: null, actor_id: currentTenant().actorId ?? null, reason: null, details: JSON.stringify({ company: c.name, window: win.no, opened, routed, keptAsSet: kept }) }).execute();
  return { companyId: c.id, company: c.name, window: win, opened, routed, keptAsSet: kept, note: c.billing_note };
}

@Injectable()
export class CompanyBillingService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FolioService) private readonly folios: FolioService) {}

  async get(companyId: string) {
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('company').select(['id', 'billing_pays', 'billing_note', 'no_reminders', 'version']).where('id', '=', companyId).executeTakeFirst();
      if (!c) throw fail(404, 'NOT_FOUND', 'Company not found');
      return { pays: c.billing_pays, note: c.billing_note, noReminders: c.no_reminders, version: c.version };
    });
  }
  async set(companyId: string, body: unknown) {
    const i = parse(Instructions, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('company').select(['id', 'status', 'billing_pays', 'billing_note', 'no_reminders', 'version']).where('id', '=', companyId).executeTakeFirst();
      if (!before) throw fail(404, 'NOT_FOUND', 'Company not found');
      if (before.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'This company is archived.');
      const pays = ROUTE_KEYS.filter((k) => i.pays.includes(k));               // in the routing's own order, each once
      const after = await trx.updateTable('company').set({ billing_pays: pays, billing_note: i.note || null, no_reminders: i.noReminders ?? before.no_reminders, version: sql`version + 1` as never }).where('id', '=', companyId).where('version', '=', i.version)
        .returning(['billing_pays', 'billing_note', 'no_reminders', 'version']).executeTakeFirst();
      if (!after) throw fail(409, 'STALE', 'Someone changed this company. Reload and try again.');
      await this.audit.record(trx, { action: 'company.billing_instructions', resourceType: 'company', resourceId: companyId, before: { pays: before.billing_pays, note: before.billing_note, noReminders: before.no_reminders }, after: { pays, note: after.billing_note, noReminders: after.no_reminders } });
      return { pays: after.billing_pays, note: after.billing_note, noReminders: after.no_reminders, version: after.version };
    });
  }
  /** The desk gives a booking made before (or whose company was added later) its company's instructions. */
  async applyTo(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['id', 'status', 'company_id', 'group_id']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'Reservation not found');
      if (['CANCELLED', 'NO_SHOW', 'CHECKED_OUT'].includes(r.status)) throw fail(409, 'BOOKING_CANCELLED', 'This booking is no longer open.');
      if (r.group_id) throw fail(422, 'GROUP_BOOKING', 'A group booking is billed on its group bill.');
      if (!r.company_id) throw fail(422, 'NO_COMPANY', 'This booking has no company.');
      const done = await applyCompanyBilling(trx, this.folios, propertyId, reservationId);
      if (!done) throw fail(422, 'NO_INSTRUCTIONS', 'This company has no billing instructions.');
      await this.audit.record(trx, { action: 'folio.company_billing', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { company: done.company, window: done.window.no, opened: done.opened, routed: done.routed } });
      return done;
    });
  }
}

@Controller('v1')
export class CompanyBillingController {
  constructor(@Inject(CompanyBillingService) private readonly svc: CompanyBillingService) {}
  @Get('companies/:id/billing') @RequirePermission('company.view', ANY) get(@Param('id', uuid()) id: string) { return this.svc.get(id); }
  @Put('companies/:id/billing') @RequirePermission('company.manage', ANY) set(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.set(id, b); }
  @Post('properties/:propertyId/reservations/:id/company-billing') @HttpCode(200) @RequirePermission('folio.post', P)
  apply(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.applyTo(pid, id); }
}
