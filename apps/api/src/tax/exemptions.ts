import { Body, Controller, Delete, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { TaxService } from './tax.service.js';

/**
 * Phase 2, work package D1, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): tax exemption certificates (15.25).
 * A guest (a diplomat, an exempt body, a company with an exemption) shows a certificate. Recorded on the booking, it stops the taxes it covers from being
 * charged on the days it is valid, from the moment it is recorded: the tax engine leaves those codes out when it posts and when it shows what is owed.
 * Tax already posted is not touched (the bill may have been printed); the answer says how much was, so it can be adjusted on the bill. The certificate
 * is printed on the tax invoice. Recording or removing one is a change to what the guest is charged, so it takes the right to adjust a bill.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const code = z.string().trim().min(1).max(40);

const Record_ = z.object({
  certificateNo: z.string().trim().min(2).max(60), issuedBy: z.string().trim().min(2).max(120),
  /** Tax codes it covers; none means every tax. */
  covers: z.array(code).max(20).default([]),
  validFrom: businessDate.optional(), validTo: businessDate.optional(), note: z.string().trim().max(300).optional(),
}).strict();
const Remove = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

@Injectable()
export class TaxExemptionsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(TaxService) private readonly tax: TaxService) {}

  private async booking(trx: Trx, pid: string, rid: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'status', 'currency', 'confirmation_no']).where('id', '=', rid).where('property_id', '=', pid).executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Booking not found');
    const span = await trx.selectFrom('reservation_room').select([sql<string>`min(arrival)::text`.as('from'), sql<string>`max(departure)::text`.as('to')]).where('reservation_id', '=', rid).executeTakeFirst();
    return { ...r, from: span?.from ?? null, to: span?.to ?? null };
  }
  /** The tax codes this property charges (any code, whatever its rate's dates), so a certificate names real ones. */
  private async codes(trx: Trx, pid: string): Promise<string[]> {
    const p = await trx.selectFrom('property').select('tax_jurisdiction').where('id', '=', pid).executeTakeFirst();
    if (!p?.tax_jurisdiction) return [];
    return (await trx.selectFrom('tax_code').select('code').where('jurisdiction', '=', p.tax_jurisdiction).orderBy('code').execute()).map((c) => c.code);
  }
  /** Tax already posted on the booking's bills within the given dates, for the codes given (none: every code). */
  private async charged(trx: Trx, rid: string, from: string, to: string, covers: readonly string[]): Promise<bigint> {
    // judged on the night a charge is for (a night caught up at check-out is posted on the day the guest leaves)
    const r = await sql<{ t: string | null }>`SELECT sum(p.amount_minor)::text AS t FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
        LEFT JOIN folio_posting par ON par.tenant_id = p.tenant_id AND par.id = p.parent_posting_id
      WHERE p.tenant_id = ${currentTenant().tenantId} AND f.reservation_id = ${rid} AND p.posting_type = 'TAX'
        AND coalesce(CASE WHEN par.source_type IN ('ROOM_NIGHT', 'ROOM_SHARE', 'FIXED_CHARGE') THEN substring(par.source_ref from ':([0-9]{4}-[0-9]{2}-[0-9]{2})$')::date END, p.business_date) BETWEEN ${from}::date AND ${to}::date
        ${covers.length ? sql`AND p.tax_code = ANY(${[...covers]}::text[])` : sql``}`.execute(trx);
    return BigInt(r.rows[0]?.t ?? '0');
  }

  async list(pid: string, rid: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.booking(trx, pid, rid);
      const rows = await trx.selectFrom('tax_exemption as e').leftJoin('staff_user as u', 'u.id', 'e.recorded_by').leftJoin('staff_user as x', 'x.id', 'e.removed_by')
        .select(['e.id', 'e.certificate_no', 'e.issued_by', 'e.covers', 'e.valid_from', 'e.valid_to', 'e.note', 'e.recorded_at', 'e.removed_at', 'u.full_name as recorded_by', 'x.full_name as removed_by'])
        .where('e.reservation_id', '=', rid).orderBy('e.recorded_at').execute();
      return { codes: await this.codes(trx, pid), stay: { from: b.from, to: b.to },
        items: rows.map((r) => ({ id: r.id, certificateNo: r.certificate_no, issuedBy: r.issued_by, covers: r.covers, validFrom: String(r.valid_from), validTo: String(r.valid_to), note: r.note,
          recordedBy: r.recorded_by, recordedAt: r.recorded_at, removedBy: r.removed_by, removedAt: r.removed_at })) };
    });
  }

  async record(pid: string, rid: string, body: unknown) {
    const i = parse(Record_, body);
    return this.tdb.tx(async (trx) => {
      const b = await this.booking(trx, pid, rid);
      if (['CANCELLED', 'NO_SHOW'].includes(b.status)) throw fail(409, 'BOOKING_CANCELLED', 'This booking is cancelled or a no-show.');
      const known = await this.codes(trx, pid);
      const covers = [...new Set(i.covers.map((c) => c.toUpperCase()))];
      const unknown = covers.filter((c) => !known.includes(c));
      if (unknown.length) throw fail(422, 'TAX_CODE_UNKNOWN', `This property charges no tax called ${unknown.join(', ')}.`, { unknown });
      const from = i.validFrom ?? b.from, to = i.validTo ?? (b.to ? addDays(b.to, -1) : null);       // by default, every night of the stay
      if (!from || !to) throw fail(422, 'VALIDATION_FAILED', 'Say from when to when the certificate is valid.');
      if (to < from) throw fail(422, 'VALIDATION_FAILED', 'The certificate ends before it starts.');
      const row = await trx.insertInto('tax_exemption').values({ tenant_id: currentTenant().tenantId, property_id: pid, reservation_id: rid, certificate_no: i.certificateNo, issued_by: i.issuedBy,
        covers, valid_from: from, valid_to: to, note: i.note ?? null, recorded_by: currentTenant().actorId! }).returning('id').executeTakeFirstOrThrow();
      this.tax.forgetExemptions(trx, rid);
      const already = await this.charged(trx, rid, from, to, covers);
      await this.audit.record(trx, { action: 'tax.exemption_record', resourceType: 'reservation', resourceId: rid, propertyId: pid,
        after: { id: row.id, certificateNo: i.certificateNo, issuedBy: i.issuedBy, covers, validFrom: from, validTo: to, alreadyChargedMinor: already.toString() } });
      return { id: row.id, validFrom: from, validTo: to, covers, alreadyCharged: { amount: Money.ofMinor(already, b.currency).toDecimalString(), currency: b.currency } };
    });
  }

  async remove(pid: string, rid: string, id: string, body: unknown) {
    const i = parse(Remove, body);
    return this.tdb.tx(async (trx) => {
      await this.booking(trx, pid, rid);
      const row = await trx.updateTable('tax_exemption').set({ removed_at: sql`now()`, removed_by: currentTenant().actorId! }).where('id', '=', id).where('reservation_id', '=', rid).where('removed_at', 'is', null)
        .returning(['certificate_no', 'covers']).executeTakeFirst();
      if (!row) throw fail(404, 'NOT_FOUND', 'No such certificate on this booking, or it was already removed.');
      this.tax.forgetExemptions(trx, rid);
      await this.audit.record(trx, { action: 'tax.exemption_remove', resourceType: 'reservation', resourceId: rid, propertyId: pid, before: { id, certificateNo: row.certificate_no, covers: row.covers }, after: { reason: i.reason } });
      return { removed: true };
    });
  }
}

@Controller('v1/properties/:propertyId/reservations/:reservationId/tax-exemptions')
export class TaxExemptionsController {
  constructor(@Inject(TaxExemptionsService) private readonly svc: TaxExemptionsService) {}
  @Get() @RequirePermission('reservation.view', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('reservationId', new ParseUUIDPipe()) rid: string) { return this.svc.list(pid, rid); }
  @Post() @RequirePermission('folio.adjust', P)
  record(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('reservationId', new ParseUUIDPipe()) rid: string, @Body() b: unknown) { return this.svc.record(pid, rid, b); }
  @Delete(':id') @RequirePermission('folio.adjust', P)
  remove(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('reservationId', new ParseUUIDPipe()) rid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.remove(pid, rid, id, b); }
}
