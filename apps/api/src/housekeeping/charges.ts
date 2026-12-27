import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): charges posted by housekeeping (12.28).
 * The manager marks the extras housekeeping may post (minibar items, laundry). Someone with housekeeping.post_charge chooses a room with a guest in it on
 * the phone and posts what was taken or sent for washing: each line is a charge on that guest's bill, at the list price, taxed and routed as any charge
 * of its kind. A wrong line is reversed at the desk, as any charge. The day's list shows what housekeeping posted, by whom.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;

export const PostHkCharge = z.object({
  roomId: uuid,
  items: z.array(z.object({ addonId: uuid, quantity: z.number().int().min(1).max(20) })).min(1).max(10),
  note: z.string().trim().max(300).nullish(),
}).strict();
const DayQuery = z.object({ date: businessDate.optional() });

@Injectable()
export class HkChargesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService) {}

  private async property(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'currency', 'business_date']).where('id', '=', id).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return p;
  }
  /** The guest staying in a room now: their stay line and booking. */
  private async stayIn(trx: Trx, propertyId: string, roomId: string) {
    return (await sql<{ line_id: string; reservation_id: string; number: string }>`SELECT l.id AS line_id, l.reservation_id, rm.number FROM room_assignment a
      JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
      WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND a.room_id = ${roomId} AND a.status = 'IN_HOUSE' AND l.status = 'CHECKED_IN'
      ORDER BY a.created_at DESC LIMIT 1`.execute(trx)).rows[0] ?? null;
  }

  /** What the phone needs: the items housekeeping may post, and the rooms with a guest in them now. */
  async options(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const items = await trx.selectFrom('addon').select(['id', 'code', 'name', 'txn_code', 'price_minor']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('hk_post', '=', true)
        .where('kind', '=', 'ITEM').orderBy('txn_code').orderBy('name').execute();
      const rooms = await sql<{ id: string; number: string }>`SELECT DISTINCT rm.id, rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
        JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND a.status = 'IN_HOUSE' AND l.status = 'CHECKED_IN'
        ORDER BY rm.number`.execute(trx);
      return { businessDate: String(p.business_date), items: items.map((a) => ({ id: a.id, code: a.code, name: a.name, txnCode: a.txn_code, price: Money.ofMinor(BigInt(a.price_minor), p.currency).toDecimalString() })),
        rooms: rooms.rows.map((r) => ({ id: r.id, number: r.number })) };
    });
  }

  async post(propertyId: string, body: unknown) {
    const i = parse(PostHkCharge, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const stay = await this.stayIn(trx, propertyId, i.roomId);
      if (!stay) throw fail(409, 'NO_GUEST_IN_ROOM', 'Nobody is staying in this room now, so there is no bill to post to');
      const ids = [...new Set(i.items.map((x) => x.addonId))];
      if (ids.length !== i.items.length) throw fail(422, 'VALIDATION_FAILED', 'Give each item once, with its number', { field: 'items' });
      const addons = await trx.selectFrom('addon').select(['id', 'name', 'txn_code', 'price_minor', 'status', 'hk_post', 'kind']).where('property_id', '=', propertyId).where('id', 'in', ids).execute();
      for (const id of ids) {
        const a = addons.find((x) => x.id === id);
        if (!a || a.status !== 'ACTIVE' || !a.hk_post || a.kind !== 'ITEM') throw fail(422, 'ITEM_NOT_FOR_HOUSEKEEPING', 'This item cannot be posted by housekeeping. The manager chooses which extras can, under Rates.', { addonId: id });
      }
      const folio = await this.folios.ensureGuestFolio(trx, propertyId, stay.reservation_id);
      if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The bill of this stay is closed');
      const lines: Array<{ name: string; quantity: number; amount: string; postingId: string }> = [];
      let total = 0n;
      for (const x of i.items) {
        const a = addons.find((y) => y.id === x.addonId)!;
        const unit = BigInt(a.price_minor), amount = unit * BigInt(x.quantity);
        const postingId = await this.folios.post(trx, { folioId: folio.id, propertyId, currency: folio.currency, type: 'CHARGE', txnCode: a.txn_code, amount, quantity: x.quantity, unitPrice: unit,
          businessDate: String(p.business_date), sourceType: 'HOUSEKEEPING', description: a.name, lineId: stay.line_id, note: i.note ? `Housekeeping: ${i.note}` : 'Posted by housekeeping', userId: me() });
        await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: folio.id, eventType: 'FolioPosted', propertyId, businessDate: String(p.business_date), payload: { folioId: folio.id, postingId, txnCode: a.txn_code, amountMinor: amount.toString(), currency: folio.currency } });
        lines.push({ name: a.name, quantity: x.quantity, amount: Money.ofMinor(amount, folio.currency).toDecimalString(), postingId });
        total += amount;
      }
      await this.audit.record(trx, { action: 'housekeeping.post_charge', resourceType: 'reservation', resourceId: stay.reservation_id, propertyId,
        after: { room: stay.number, items: lines.map((l) => ({ name: l.name, quantity: l.quantity, amount: l.amount })), total: Money.ofMinor(total, folio.currency).toDecimalString() }, note: i.note ?? undefined });
      return { room: stay.number, lines, total: Money.ofMinor(total, folio.currency).toDecimalString() };
    });
  }

  /** What housekeeping posted on a business day (today unless asked), newest first, and whether the desk has reversed it since. */
  async day(propertyId: string, query: unknown) {
    const q = parse(DayQuery, query);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const date = q.date ?? String(p.business_date);
      const rows = await trx.selectFrom('folio_posting as fp').innerJoin('folio as f', 'f.id', 'fp.folio_id').leftJoin('staff_user as u', 'u.id', 'fp.created_by')
        .select(['fp.id', 'fp.description', 'fp.quantity', 'fp.amount_minor', 'fp.currency', 'fp.posted_at', 'u.full_name as by', 'f.reservation_id'])
        .select(sql<string | null>`(SELECT rm.number FROM reservation_room l JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
          WHERE l.tenant_id = fp.tenant_id AND l.id = fp.reservation_room_id ORDER BY a.created_at DESC LIMIT 1)`.as('room'))
        .select(sql<boolean>`EXISTS (SELECT 1 FROM folio_posting r WHERE r.tenant_id = fp.tenant_id AND r.reverses_posting_id = fp.id)`.as('reversed'))
        .where('fp.property_id', '=', propertyId).where('fp.source_type', '=', 'HOUSEKEEPING').where('fp.posting_type', '=', 'CHARGE').where('fp.business_date', '=', date)
        .orderBy('fp.posted_at', 'desc').limit(300).execute();
      return { date, items: rows.map((r) => ({ id: r.id, room: r.room, item: r.description, quantity: Number(r.quantity), amount: Money.ofMinor(BigInt(r.amount_minor), r.currency).toDecimalString(), by: r.by, at: r.posted_at, reversed: r.reversed })) };
    });
  }
}

@Controller('v1/properties/:propertyId/housekeeping')
export class HkChargesController {
  constructor(@Inject(HkChargesService) private readonly svc: HkChargesService) {}
  @Get('charge-options') @RequirePermission('housekeeping.post_charge', P) options(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.options(pid); }
  @Post('charges') @RequirePermission('housekeeping.post_charge', P) post(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.post(pid, b); }
  @Get('charges') @RequirePermission('housekeeping.post_charge', P) day(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query() q: unknown) { return this.svc.day(pid, q); }
}
