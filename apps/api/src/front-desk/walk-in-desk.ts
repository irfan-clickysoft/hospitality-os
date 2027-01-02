import { Controller, Get, Inject, Injectable, Param, ParseUUIDPipe, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { homeCountry } from '../common/home-country.js';
import { arrivalDay } from '../folio/leaving-date.js';
import { sameName } from '../guests/match.js';
import { normalizePhone } from '../guests/phone.js';
import { businessDate } from '../property-setup/schemas.js';
import { ReservationsService, addDays } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * US review, step 3 (docs/us-review/01-profiles-and-walk-in.md): what the one-screen walk-in looks up before it books. Which rooms can be given now, and
 * why the others cannot; and whether this guest already has a booking here today, so that nobody books and charges them twice.
 */
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

const RoomsQuery = z.object({ roomTypeId: z.string().uuid(), arrival: businessDate, nights: z.coerce.number().int().min(1).max(60), guestId: z.string().uuid().optional() });
const TodayQuery = z.object({ guestId: z.string().uuid().optional(), name: z.string().trim().max(160).optional(), phone: z.string().trim().max(40).optional(), email: z.string().trim().max(254).optional() });

/** Why a room cannot be given to a guest who stands at the desk; null when it can. */
export type RoomReason = 'OCCUPIED' | 'OUT_OF_ORDER' | 'OUT_OF_SERVICE' | 'BOOKED' | 'DIRTY' | 'CLEANING' | 'PICKUP';

@Injectable()
export class WalkInDeskService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** Every room of the type, the ones that can be given now first and the best of them at the top. */
  async rooms(propertyId: string, q: z.infer<typeof RoomsQuery>) {
    const departure = addDays(q.arrival, q.nights);
    const ranked = await this.res.availableRooms(propertyId, q.roomTypeId, q.arrival, departure, q.guestId);
    const order = new Map(ranked.items.map((x, k) => [x.id, { k, fits: x.fits, rank: x.rank }]));
    const label = new Map(ranked.wants.map((w) => [w.match, { name: w.name, nameUr: w.nameUr }]));
    return this.tdb.tx(async (trx) => {
      await this.res.prop(trx, propertyId);
      const tenantId = currentTenant().tenantId;
      const { rows } = await sql<{ id: string; number: string; floor: string | null; hk: string; in_house_until: string | null; block: string | null; block_until: string | null; booked_from: string | null; kept: boolean }>`
        SELECT r.id, r.number, f.name AS floor, r.hk_status AS hk,
          (SELECT l.departure::text FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
            WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status = 'IN_HOUSE' ORDER BY l.departure DESC LIMIT 1) AS in_house_until,
          b.block_type AS block, b.end_date::text AS block_until,
          (SELECT min(lower(a.stay_range))::text FROM room_assignment a WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status = 'ASSIGNED' AND a.stay_range && daterange(${q.arrival}::date, ${departure}::date)) AS booked_from,
          EXISTS (SELECT 1 FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
            WHERE a.tenant_id = r.tenant_id AND a.room_id = r.id AND a.status = 'ENDED' AND a.end_reason = 'CHECK_OUT' AND l.status = 'CHECKED_OUT' AND l.kept_from < ${departure}::date AND l.kept_to > ${q.arrival}::date) AS kept
        FROM room r LEFT JOIN floor f ON f.tenant_id = r.tenant_id AND f.id = r.floor_id
          LEFT JOIN LATERAL (SELECT block_type, end_date FROM room_block x WHERE x.tenant_id = r.tenant_id AND x.room_id = r.id AND x.cancelled_at IS NULL AND x.start_date < ${departure}::date AND x.end_date > ${q.arrival}::date ORDER BY x.start_date LIMIT 1) b ON true
        WHERE r.tenant_id = ${tenantId} AND r.property_id = ${propertyId} AND r.room_type_id = ${q.roomTypeId} AND r.status = 'ACTIVE'
        ORDER BY lpad(regexp_replace(r.number, '\\D', '', 'g'), 8, '0'), r.number`.execute(trx);
      const items = rows.map((r) => {
        const reason: RoomReason | null = r.in_house_until ? 'OCCUPIED' : r.block ? (r.block as RoomReason) : r.booked_from || r.kept ? 'BOOKED' : r.hk === 'DIRTY' || r.hk === 'CLEANING' || r.hk === 'PICKUP' ? r.hk : null;
        return { id: r.id, number: r.number, floor: r.floor, hk: r.hk, reason,
          /** the day the reason is about: when the guest leaves, when the repair ends, when the next guest has it */
          date: reason === 'OCCUPIED' ? r.in_house_until : reason === 'BOOKED' ? r.booked_from : r.block ? r.block_until : null,
          fits: (order.get(r.id)?.fits ?? []).map((m) => label.get(m)).filter((x) => !!x) };
      });
      const at = (x: { id: string; reason: RoomReason | null }) => (x.reason === null ? 0 : 1) * 1e6 + (order.get(x.id)?.k ?? 1e5);
      return { items: items.sort((a, b) => at(a) - at(b)) };      // the server's own choice when no room is picked is a ready one too
    });
  }

  /**
   * Bookings of this guest that start today, or under which they are in the house. Someone not on file yet is matched by the phone or email typed, or by the
   * name: it is a question put to the desk ("is this the same guest?"), so a shared name is enough here, while it never links two people by itself.
   */
  async today(propertyId: string, q: z.infer<typeof TodayQuery>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const norm = q.phone ? normalizePhone(q.phone, await homeCountry(trx)) : null; const email = q.email?.toLowerCase() || null; const name = q.name && q.name.length >= 3 ? q.name : null;
      if (!q.guestId && !norm && !email && !name) return { items: [] };
      const last = arrivalDay({ businessDate: p.business_date, timezone: p.timezone, now: this.clock.now() });
      const { rows } = await sql<{ id: string; no: string; status: string; arrival: string; departure: string; room: string | null; room_type: string; guest_id: string; kept_id: string; guest: string; phone: string | null; email: string | null }>`
        SELECT r.id, r.confirmation_no AS no, l.status, l.arrival::text AS arrival, l.departure::text AS departure, rm.number AS room, t.name AS room_type, g.id AS guest_id, COALESCE(g.merged_into, g.id) AS kept_id, g.full_name AS guest, g.phone_norm AS phone, lower(g.email) AS email
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN room_type t ON t.tenant_id = l.tenant_id AND t.id = l.room_type_id
          LEFT JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status IN ('ASSIGNED', 'IN_HOUSE') LEFT JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId}
          AND (l.status = 'CHECKED_IN' OR (l.status IN ('OPTION', 'CONFIRMED') AND l.arrival <= ${last}::date AND l.departure > ${p.business_date}::date))
        ORDER BY l.arrival, r.confirmation_no, l.line_no`.execute(trx);
      const match = (r: (typeof rows)[number]) => (q.guestId && (r.guest_id === q.guestId || r.kept_id === q.guestId) ? 'GUEST' : !q.guestId && ((norm && r.phone === norm) || (email && r.email === email)) ? 'CONTACT' : name && sameName(r.guest, name) ? 'NAME' : null);
      const seen = new Set<string>();
      const found = rows.map((r) => ({ r, match: match(r) })).filter((x) => x.match && !seen.has(x.r.id) && !!seen.add(x.r.id));      // a booking of several rooms is one booking
      const weight: Record<string, number> = { GUEST: 0, CONTACT: 1, NAME: 2 };
      return { items: found.sort((a, b) => weight[a.match!]! - weight[b.match!]!).slice(0, 5).map(({ r, match: m }) => ({ id: r.id, confirmationNo: r.no, guest: r.guest, inHouse: r.status === 'CHECKED_IN', arrival: r.arrival, departure: r.departure, room: r.room, roomType: r.room_type, match: m! })) };
    });
  }
}

@Controller('v1/properties/:propertyId/front-desk/walk-in')
export class WalkInDeskController {
  constructor(@Inject(WalkInDeskService) private readonly svc: WalkInDeskService) {}
  @Get('rooms') @RequirePermission('reservation.view', P) rooms(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.rooms(pid, parse(RoomsQuery, q)); }
  @Get('today') @RequirePermission('reservation.view', P) today(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.today(pid, parse(TodayQuery, q)); }
}
