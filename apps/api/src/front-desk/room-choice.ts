import { Body, Controller, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { diffDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { matchRoom, type RoomFacts } from '../guests/profile.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D4, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): which free room to give a booking (05.15), and the beds it asks
 * for (03.08). Rooms are ranked, best first, on:
 *   - the beds: two beds (twin) or one big bed (double, queen, king), when the booking asks for one;
 *   - the guest's room preferences (A4): floor, smoking, accessible, connecting;
 *   - for an arrival today, whether the room is clean and empty now;
 *   - how the stay fits between the room's other bookings: a stay that starts the day the last one leaves, or ends the day the next one comes,
 *     wastes no night; one that leaves one or two nights empty either side leaves nights that are hard to sell.
 * Each room says why, so the desk can see the reasons and choose otherwise.
 */
type Trx = Transaction<DB>;
type Match = Parameters<typeof matchRoom>[1][number];
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
export const BedWishZ = z.enum(['TWIN', 'DOUBLE']);
export type BedWish = z.infer<typeof BedWishZ>;

export interface RoomRank {
  score: number;
  /** null: the booking asks for no beds in particular */
  bed: boolean | null;
  fits: Match[];
  /** null: the stay starts on a later day, when today's state says nothing */
  ready: boolean | null;
  /** empty nights between the room's last stay and this one, and between this one and its next; null when there is none within a month */
  gapBefore: number | null;
  gapAfter: number | null;
}

const gapScore = (g: number | null) => (g === null || g >= 3 ? 0 : g === 0 ? 4 : -4);

/** Ranks free rooms for a stay. `facts` and `wants` come from the guest profile helpers; without a guest, `wants` is empty. */
export async function rankRooms(trx: Trx, propertyId: string, roomIds: string[], arrival: string, departure: string, o: { bd: string; wish?: BedWish | null; wants?: Match[]; facts: Map<string, RoomFacts> }) {
  const out = new Map<string, RoomRank>();
  if (!roomIds.length) return out;
  const rows = await sql<{ id: string; hk_status: string; occupied: boolean; prev_out: string | null; next_in: string | null }>`
    SELECT r.id, r.hk_status,
      EXISTS (SELECT 1 FROM room_assignment a WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status = 'IN_HOUSE') AS occupied,
      GREATEST(
        (SELECT max(upper(a.stay_range)) FROM room_assignment a WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status IN ('ASSIGNED','IN_HOUSE')
           AND upper(a.stay_range) <= ${arrival}::date AND upper(a.stay_range) >= ${arrival}::date - 31),
        (SELECT max(b.end_date) FROM room_block b WHERE b.tenant_id = r.tenant_id AND b.room_id = r.id AND b.cancelled_at IS NULL AND b.end_date <= ${arrival}::date AND b.end_date >= ${arrival}::date - 31)
      )::text AS prev_out,
      LEAST(
        (SELECT min(lower(a.stay_range)) FROM room_assignment a WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status IN ('ASSIGNED','IN_HOUSE')
           AND lower(a.stay_range) >= ${departure}::date AND lower(a.stay_range) <= ${departure}::date + 31),
        (SELECT min(b.start_date) FROM room_block b WHERE b.tenant_id = r.tenant_id AND b.room_id = r.id AND b.cancelled_at IS NULL AND b.start_date >= ${departure}::date AND b.start_date <= ${departure}::date + 31)
      )::text AS next_in
    FROM room r WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.id = ANY(${roomIds}::uuid[])`.execute(trx);
  for (const r of rows.rows) {
    const f = o.facts.get(r.id);
    const fits = f && o.wants?.length ? matchRoom(f, o.wants) : [];
    const bed = o.wish ? (f ? matchRoom(f, [o.wish]).length > 0 : false) : null;
    const ready = arrival === o.bd ? !r.occupied && (r.hk_status === 'CLEAN' || r.hk_status === 'INSPECTED') : null;
    // a stay that starts on today's date follows a guest who leaves today: that is no gap, but the room is not ready yet, which `ready` says
    const gapBefore = r.prev_out && arrival > o.bd ? diffDays(arrival, r.prev_out) : null;
    const gapAfter = r.next_in ? diffDays(r.next_in, departure) : null;
    out.set(r.id, { score: (bed ? 1000 : 0) + fits.length * 100 + (ready ? 8 : 0) + gapScore(gapBefore) + gapScore(gapAfter), bed, fits, ready, gapBefore, gapAfter });
  }
  return out;
}

@Injectable()
export class RoomChoiceService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The beds a booking asks for: two beds, one big bed, or none in particular. Room choice puts the rooms that have them first. */
  async setBedWish(propertyId: string, reservationId: string, lineId: string, body: unknown) {
    const i = parse(z.object({ bedWish: BedWishZ.nullable() }), body);
    return this.tdb.tx(async (trx) => {
      const line = await trx.selectFrom('reservation_room').select(['id', 'status', 'bed_wish']).where('id', '=', lineId).where('reservation_id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (!['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(line.status)) throw fail(409, 'NOT_LIVE', 'This stay is over');
      if (line.bed_wish === i.bedWish) return { lineId, bedWish: i.bedWish };
      await trx.updateTable('reservation_room').set({ bed_wish: i.bedWish }).where('id', '=', lineId).execute();
      await trx.insertInto('reservation_history').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, reservation_room_id: lineId, action: 'BED_WISH',
        from_status: null, to_status: null, actor_id: currentTenant().actorId ?? null, reason: null, details: JSON.stringify({ from: line.bed_wish, to: i.bedWish }) }).execute();
      await this.audit.record(trx, { action: 'reservation.bed_wish', resourceType: 'reservation', resourceId: reservationId, propertyId, before: { bedWish: line.bed_wish }, after: { bedWish: i.bedWish } });
      return { lineId, bedWish: i.bedWish };
    });
  }
}

const id = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class RoomChoiceController {
  constructor(@Inject(RoomChoiceService) private readonly svc: RoomChoiceService) {}
  @Put('reservations/:id/rooms/:lineId/bed-wish') @RequirePermission('reservation.modify', P)
  bedWish(@Param('propertyId', id()) pid: string, @Param('id', id()) r: string, @Param('lineId', id()) l: string, @Body() b: unknown) { return this.svc.setBedWish(pid, r, l, b); }
}
