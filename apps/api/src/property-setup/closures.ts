import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { RequirePermission } from '../authz/decorators.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { PropertySetupService } from './property-setup.service.js';
import { businessDate } from './schemas.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
class PreviewDone { constructor(readonly result: unknown) {} }

export const PlanClosure = z.object({
  roomIds: z.array(z.string().uuid()).min(1).max(60), type: z.enum(['OUT_OF_ORDER', 'OUT_OF_SERVICE']), startDate: businessDate, endDate: businessDate,
  reason: z.string().trim().min(3).max(300), releaseBookings: z.boolean().default(false), acknowledgeOversell: z.boolean().default(false),
}).refine((v) => v.endDate > v.startDate, { message: 'endDate must be after startDate', path: ['endDate'] });
type Plan = z.infer<typeof PlanClosure>;

/**
 * Planning a room out of order or out of service for dates ahead (a renovation, repainting, a new air-conditioner): the rooms, the dates, why.
 * Guests who already have a booking assigned to the room in those dates are listed first; with the manager's say-so they are taken off the room
 * (the booking stays, it simply needs a room again) and the room is closed. A guest who is in the room cannot be left there: move them first.
 */
@Injectable()
export class ClosuresService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(PropertySetupService) private readonly setup: PropertySetupService, @Inject(ReservationsService) private readonly res: ReservationsService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow(); const bd = p.business_date;
      const rows = await sql<{ id: string; room_id: string; number: string; type: string; block_type: string; start_date: string; end_date: string; reason: string; by: string | null; created_at: Date; cancelled: boolean }>`
        SELECT b.id, b.room_id, r.number, t.name AS type, b.block_type, b.start_date::text, b.end_date::text, b.reason, u.full_name AS by, b.created_at, (b.cancelled_at IS NOT NULL) AS cancelled
        FROM room_block b JOIN room r ON r.id = b.room_id JOIN room_type t ON t.id = r.room_type_id LEFT JOIN staff_user u ON u.id = b.created_by AND u.tenant_id = b.tenant_id
        WHERE b.tenant_id = ${currentTenant().tenantId} AND b.property_id = ${propertyId} AND b.cancelled_at IS NULL AND b.end_date > (${bd}::date - 30) ORDER BY b.start_date, lpad(regexp_replace(r.number, '\\D', '', 'g'), 8, '0')`.execute(trx);
      return { businessDate: bd, items: rows.rows.map((b) => ({ id: b.id, roomId: b.room_id, room: b.number, roomType: b.type, type: b.block_type, startDate: b.start_date, endDate: b.end_date, reason: b.reason, by: b.by, createdAt: b.created_at,
        state: b.end_date <= bd ? 'DONE' : b.start_date <= bd ? 'NOW' : 'PLANNED' })) };
    });
  }

  private async scan(trx: Trx, propertyId: string, i: Plan) {
    const rooms = await trx.selectFrom('room as r').innerJoin('room_type as t', 't.id', 'r.room_type_id').select(['r.id', 'r.number', 'r.status', 't.name as type']).where('r.property_id', '=', propertyId).where('r.id', 'in', i.roomIds).execute();
    if (rooms.length !== new Set(i.roomIds).size) throw fail(404, 'NOT_FOUND', 'One of the rooms was not found');
    const out = [];
    for (const r of rooms.sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }))) {
      const bookings = (await sql<{ line_id: string; reservation_id: string; status: string; confirmation_no: string; guest: string; arrival: string; departure: string }>`
        SELECT a.assignment_ref AS line_id, l.reservation_id, a.status, rs.confirmation_no, g.full_name AS guest, l.arrival::text, l.departure::text
        FROM room_assignment a JOIN reservation_room l ON l.id = a.assignment_ref JOIN reservation rs ON rs.id = l.reservation_id AND rs.tenant_id = l.tenant_id JOIN guest g ON g.id = rs.guest_id AND g.tenant_id = rs.tenant_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${r.id} AND a.status IN ('ASSIGNED','IN_HOUSE') AND a.stay_range && daterange(${i.startDate}::date, ${i.endDate}::date) ORDER BY l.arrival`.execute(trx)).rows;
      const clash = await trx.selectFrom('room_block').select(['start_date', 'end_date']).where('room_id', '=', r.id).where('cancelled_at', 'is', null).where('start_date', '<', i.endDate).where('end_date', '>', i.startDate).executeTakeFirst();
      out.push({ id: r.id, number: r.number, type: r.type, retired: r.status !== 'ACTIVE', bookings: bookings.map((b) => ({ reservationId: b.reservation_id, lineId: b.line_id, confirmationNo: b.confirmation_no, guest: b.guest, arrival: b.arrival, departure: b.departure, inHouse: b.status === 'IN_HOUSE' })),
        alreadyClosed: clash ? { startDate: clash.start_date, endDate: clash.end_date } : null });
    }
    return out;
  }

  private async run(trx: Trx, propertyId: string, userId: string, i: Plan, commit: boolean) {
    if (i.acknowledgeOversell) {
      const d = await this.authz.check(userId, { permission: 'inventory.overbook', scope: { propertyId } });
      if (d.effect !== 'ALLOW') throw fail(403, 'PERMISSION_DENIED', 'Closing a room that leaves bookings without a room needs the overbooking permission');
    }
    const found = await this.scan(trx, propertyId, i);
    const result = [];
    for (const r of found) {
      const inHouse = r.bookings.filter((b) => b.inHouse); const assigned = r.bookings.filter((b) => !b.inHouse);
      if (commit) {
        if (r.retired) throw fail(422, 'ROOM_INACTIVE', `Room ${r.number} is retired`);
        if (inHouse.length) throw fail(409, 'ROOM_OCCUPIED', `Room ${r.number} has a guest in it during these dates. Move the guest to another room first.`, { room: r.number, bookings: inHouse });
        if (r.alreadyClosed) throw fail(409, 'ALREADY_CLOSED', `Room ${r.number} is already closed from ${r.alreadyClosed.startDate} to ${r.alreadyClosed.endDate}. End that closure first, or choose other dates.`, { room: r.number });
        if (assigned.length && !i.releaseBookings) throw fail(409, 'ROOM_HAS_BOOKINGS', `Room ${r.number} is assigned to ${assigned.length} booking(s) in these dates.`, { room: r.number, bookings: assigned });
        for (const b of assigned) {
          await this.res.endAssignment(trx, b.lineId, 'ROOM_CLOSED');
          await this.res.history(trx, propertyId, b.reservationId, { lineId: b.lineId, action: 'ROOM_UNASSIGNED', reason: `Room ${r.number} closed (${i.startDate} to ${i.endDate}): ${i.reason}` });
        }
      }
      const made = await this.setup.createBlockIn(trx, propertyId, userId, { roomId: r.id, type: i.type, startDate: i.startDate, endDate: i.endDate, reason: i.reason, ticketRef: null, acknowledgeOversell: i.acknowledgeOversell || !commit } as never);      // a preview counts the oversell without refusing it
      const oversold = (made as { oversoldDates?: string[] }).oversoldDates ?? [];
      result.push({ roomId: r.id, number: r.number, type: r.type, bookings: r.bookings, alreadyClosed: r.alreadyClosed, inHouse: inHouse.length > 0, oversoldDates: oversold });
    }
    return result;
  }

  /** What closing these rooms would do: the guests assigned to them, a clash with another closure, and whether bookings of the type would be left without a room. Nothing is saved. */
  async preview(userId: string, propertyId: string, i: Plan) {
    try { await this.tdb.tx(async (trx) => { throw new PreviewDone(await this.run(trx, propertyId, userId, i, false)); }); }
    catch (e) { if (e instanceof PreviewDone) { const rooms = e.result as Awaited<ReturnType<ClosuresService['run']>>; return { rooms, canClose: rooms.every((r) => !r.inHouse && !r.alreadyClosed) }; } throw e; }
    return { rooms: [], canClose: false };
  }

  async plan(userId: string, propertyId: string, i: Plan) {
    return this.tdb.tx(async (trx) => {
      const rooms = await this.run(trx, propertyId, userId, i, true);
      const released = rooms.reduce((n, r) => n + r.bookings.length, 0);
      await this.audit.record(trx, { action: 'room_closure.plan', resourceType: 'property', resourceId: propertyId, propertyId, after: { rooms: rooms.map((r) => r.number), type: i.type, from: i.startDate, to: i.endDate, releasedBookings: released }, note: i.reason });
      return { closed: rooms.length, releasedBookings: released, rooms: rooms.map((r) => ({ roomId: r.roomId, number: r.number, releasedBookings: r.bookings.length, oversoldDates: r.oversoldDates })) };
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId/closures')
export class ClosuresController {
  constructor(@Inject(ClosuresService) private readonly svc: ClosuresService) {}
  /** Rooms out of order or out of service now or planned (and the last month's), with why and who. */
  @Get() @RequirePermission('property.view', P)
  list(@Param('propertyId', uuid()) id: string) { return this.svc.list(id); }
  @Post('preview') @RequirePermission('inventory.block', P) @HttpCode(200)
  preview(@Param('propertyId', uuid()) id: string, @Body() body: unknown) { return this.svc.preview(currentTenant().actorId!, id, parse(PlanClosure, body)); }
  @Post() @RequirePermission('inventory.block', P) @HttpCode(201)
  plan(@Param('propertyId', uuid()) id: string, @Body() body: unknown) { return this.svc.plan(currentTenant().actorId!, id, parse(PlanClosure, body)); }
}
