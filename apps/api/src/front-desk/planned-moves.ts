import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FrontDeskService } from './front-desk.service.js';

export { callOffMoves } from './move-calloff.js';

/**
 * Phase 2, work package D4, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): a room move planned for a later night of the stay (06.26).
 * The desk chooses the night and a room of the same type; the new room is held from that night to the end of the stay by an assignment of its
 * own (its assignment_ref is the plan), so the rule that a room has one stay at a time keeps it for the guest. On the day the move is on the
 * desk's list, and moving the guest runs the in-house move with the plan's room and reason. A change to the booking's room or dates, the guest
 * leaving, or the booking being cancelled calls the plan off and lets the room go.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };

const Plan = z.object({ roomId: uuid, date: businessDate, reason: z.string().trim().min(3).max(300) });
const Cancel = z.object({ reason: z.string().trim().min(3).max(300).optional() });
const DoMove = z.object({ allowNotReady: z.boolean().default(false) });
const ListQuery = z.object({ from: businessDate.optional(), to: businessDate.optional() });

@Injectable()
export class PlannedMovesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FrontDeskService) private readonly desk: FrontDeskService) {}

  private async view(trx: Trx, propertyId: string, where: { lineId?: string; moveId?: string; from?: string; to?: string; planned?: boolean }) {
    let q = trx.selectFrom('room_move as m')
      .innerJoin('reservation_room as l', (j) => j.onRef('l.id', '=', 'm.reservation_room_id').onRef('l.tenant_id', '=', 'm.tenant_id'))
      .innerJoin('reservation as r', (j) => j.onRef('r.id', '=', 'm.reservation_id').onRef('r.tenant_id', '=', 'm.tenant_id'))
      .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
      .innerJoin('room as fr', (j) => j.onRef('fr.id', '=', 'm.from_room_id').onRef('fr.tenant_id', '=', 'm.tenant_id'))
      .innerJoin('room as tr', (j) => j.onRef('tr.id', '=', 'm.to_room_id').onRef('tr.tenant_id', '=', 'm.tenant_id'))
      .leftJoin('staff_user as s', (j) => j.onRef('s.id', '=', 'm.created_by').onRef('s.tenant_id', '=', 'm.tenant_id'))
      .select(['m.id', 'm.reservation_id', 'm.reservation_room_id', 'm.move_date', 'm.reason', 'm.status', 'm.created_at', 'm.cancel_reason', 'm.done_at', 'r.confirmation_no', 'g.full_name',
        'l.status as line_status', 'l.departure', 'fr.number as from_number', 'tr.id as to_id', 'tr.number as to_number', 'tr.hk_status as to_hk', 's.full_name as by'])
      .where('m.property_id', '=', propertyId);
    if (where.lineId) q = q.where('m.reservation_room_id', '=', where.lineId);
    if (where.moveId) q = q.where('m.id', '=', where.moveId);
    if (where.planned) q = q.where('m.status', '=', 'PLANNED');
    if (where.from) q = q.where('m.move_date', '>=', where.from);
    if (where.to) q = q.where('m.move_date', '<=', where.to);
    const rows = await q.orderBy('m.move_date').orderBy('m.created_at').execute();
    return rows.map((m) => ({ id: m.id, reservationId: m.reservation_id, lineId: m.reservation_room_id, confirmationNo: m.confirmation_no, guest: m.full_name, date: String(m.move_date),
      fromRoom: m.from_number, toRoom: { id: m.to_id, number: m.to_number, hkStatus: m.to_hk }, reason: m.reason, status: m.status, inHouse: m.line_status === 'CHECKED_IN',
      departure: String(m.departure), plannedBy: m.by ?? null, plannedAt: m.created_at, calledOff: m.cancel_reason, doneAt: m.done_at }));
  }

  /** The move planned for one stay, and those that were done or called off. */
  async forLine(propertyId: string, reservationId: string, lineId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const all = (await this.view(trx, propertyId, { lineId })).filter((m) => m.reservationId === reservationId);
      return { businessDate: p.business_date, planned: all.find((m) => m.status === 'PLANNED') ?? null, past: all.filter((m) => m.status !== 'PLANNED') };
    });
  }

  /** The desk's list: moves planned up to `to` (tomorrow by default) that are not yet done, the ones whose day has passed first. */
  async list(propertyId: string, q: unknown) {
    const x = parse(ListQuery, q);
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const to = x.to ?? addDays(p.business_date, 1);
      return { businessDate: p.business_date, to, items: await this.view(trx, propertyId, { planned: true, to, ...(x.from ? { from: x.from } : {}) }) };
    });
  }

  async plan(propertyId: string, reservationId: string, lineId: string, body: unknown) {
    const i = parse(Plan, body);
    const userId = currentTenant().actorId!;
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const bd = p.business_date;
      const line = await trx.selectFrom('reservation_room').select(['id', 'status', 'arrival', 'departure', 'room_type_id']).where('id', '=', lineId).where('reservation_id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (line.status !== 'CONFIRMED' && line.status !== 'CHECKED_IN') throw fail(409, 'NOT_MOVABLE', 'Only a booking still to come or a guest in the house can have a move planned');
      const arrival = String(line.arrival), departure = String(line.departure);
      const cur = await trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['a.room_id', 'r.number']).where('a.assignment_ref', '=', lineId).where('a.status', 'in', ['ASSIGNED', 'IN_HOUSE']).executeTakeFirst();
      if (!cur) throw fail(422, 'NO_ROOM_YET', 'Give the booking a room first; the move is from that room');
      if (i.date <= bd || i.date <= arrival || i.date >= departure) throw fail(422, 'MOVE_DATE', `Choose a night of the stay after today: from ${addDays(arrival > bd ? arrival : bd, 1)} to ${addDays(departure, -1)}. To move the guest today, use Move room.`);
      if (cur.room_id === i.roomId) throw fail(422, 'SAME_ROOM', 'The guest is already in that room');
      const already = await trx.selectFrom('room_move').select('id').where('reservation_room_id', '=', lineId).where('status', '=', 'PLANNED').executeTakeFirst();
      if (already) throw fail(409, 'MOVE_ALREADY_PLANNED', 'A move is already planned for this stay. Call it off first to plan another.');
      const room = await trx.selectFrom('room').select(['id', 'number', 'status', 'room_type_id']).where('id', '=', i.roomId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!room) throw fail(422, 'REFERENCE_INVALID', 'Room not found');
      if (room.status !== 'ACTIVE') throw fail(422, 'ROOM_INACTIVE', 'This room is retired');
      if (room.room_type_id !== line.room_type_id) throw fail(422, 'ROOM_TYPE_DIFFERS', 'A planned move is to a room of the same type. To change the room type, move the guest on the day.');
      const blocked = await trx.selectFrom('room_block').select('id').where('room_id', '=', room.id).where('cancelled_at', 'is', null).where('start_date', '<', departure).where('end_date', '>', i.date).executeTakeFirst();
      if (blocked) throw fail(409, 'ROOM_BLOCKED', `Room ${room.number} is out of order or out of service on some of those nights`);
      const tenant = currentTenant().tenantId;
      const move = await trx.insertInto('room_move').values({ tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, reservation_room_id: lineId, from_room_id: cur.room_id, to_room_id: room.id,
        move_date: i.date, reason: i.reason, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      let hold: { id: string };
      try {
        hold = (await sql<{ id: string }>`INSERT INTO room_assignment (tenant_id, property_id, room_id, assignment_ref, stay_range, status)
          VALUES (${tenant}, ${propertyId}, ${room.id}, ${move.id}, daterange(${i.date}::date, ${departure}::date), 'ASSIGNED') RETURNING id`.execute(trx)).rows[0]!;
      } catch (e) {
        if ((e as { code?: string }).code === '23P01') throw fail(409, 'ROOM_NOT_FREE', `Room ${room.number} is booked by someone else on some of the nights from ${i.date}`);
        throw e;
      }
      await trx.updateTable('room_move').set({ hold_id: hold.id }).where('id', '=', move.id).execute();
      const details = { from: cur.number, to: room.number, date: i.date };
      await this.res.history(trx, propertyId, reservationId, { lineId, action: 'ROOM_MOVE_PLANNED', reason: i.reason, details });
      await this.audit.record(trx, { action: 'frontdesk.room_move_plan', resourceType: 'reservation', resourceId: reservationId, propertyId, after: details, note: i.reason });
      return (await this.view(trx, propertyId, { moveId: move.id }))[0]!;
    });
  }

  async cancel(propertyId: string, moveId: string, body: unknown) {
    const i = parse(Cancel, body ?? {});
    const userId = currentTenant().actorId!;
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('room_move').selectAll().where('id', '=', moveId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Planned move not found' });
      if (m.status !== 'PLANNED') throw fail(409, 'MOVE_GONE', m.status === 'DONE' ? 'This move has been done' : 'This move was already called off');
      const why = i.reason ?? 'Called off at the desk';
      await trx.updateTable('room_move').set({ status: 'CANCELLED', cancelled_at: sql`now()` as never, cancelled_by: userId, cancel_reason: why } as never).where('id', '=', moveId).execute();
      if (m.hold_id) await trx.updateTable('room_assignment').set({ status: 'ENDED', ended_at: sql`now()` as never, end_reason: 'MOVE_CALLED_OFF' }).where('id', '=', m.hold_id).where('status', '=', 'ASSIGNED').execute();
      await this.res.history(trx, propertyId, m.reservation_id, { lineId: m.reservation_room_id, action: 'ROOM_MOVE_CALLED_OFF', reason: why, details: { date: String(m.move_date) } });
      await this.audit.record(trx, { action: 'frontdesk.room_move_plan_cancel', resourceType: 'reservation', resourceId: m.reservation_id, propertyId, note: why });
      return { id: moveId, status: 'CANCELLED' };
    });
  }

  /** Moves the guest now, into the room held for them: the in-house move, with the plan's room and reason. */
  async doMove(propertyId: string, moveId: string, body: unknown) {
    const i = parse(DoMove, body ?? {});
    const userId = currentTenant().actorId!;
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('room_move').selectAll().where('id', '=', moveId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Planned move not found' });
      if (m.status !== 'PLANNED') throw fail(409, 'MOVE_GONE', m.status === 'DONE' ? 'This move has been done' : 'This move was called off');
      const line = await trx.selectFrom('reservation_room').select(['status']).where('id', '=', m.reservation_room_id).executeTakeFirstOrThrow();
      if (line.status !== 'CHECKED_IN') throw fail(409, 'NOT_IN_HOUSE', 'The guest has not checked in yet. Move them once they are in the house.');
      await trx.updateTable('room_move').set({ status: 'DONE', done_at: sql`now()` as never, done_by: userId } as never).where('id', '=', moveId).execute();
      if (m.hold_id) await trx.updateTable('room_assignment').set({ status: 'ENDED', ended_at: sql`now()` as never, end_reason: 'MOVE_DONE' }).where('id', '=', m.hold_id).where('status', '=', 'ASSIGNED').execute();
      const detail = await this.desk.moveRoomIn(trx, propertyId, m.reservation_id, m.reservation_room_id, userId, { roomId: m.to_room_id, reason: `Planned move: ${m.reason}`.slice(0, 300), allowNotReady: i.allowNotReady, changeRoomType: false });
      await this.audit.record(trx, { action: 'frontdesk.room_move_plan_done', resourceType: 'reservation', resourceId: m.reservation_id, propertyId, note: m.reason });
      return detail;
    });
  }
}

const id = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class PlannedMovesController {
  constructor(@Inject(PlannedMovesService) private readonly svc: PlannedMovesService) {}
  @Get('planned-moves') @RequirePermission('reservation.view', P) list(@Param('propertyId', id()) pid: string, @Query() q: unknown) { return this.svc.list(pid, q); }
  @Get('reservations/:id/rooms/:lineId/planned-moves') @RequirePermission('reservation.view', P)
  forLine(@Param('propertyId', id()) pid: string, @Param('id', id()) r: string, @Param('lineId', id()) l: string) { return this.svc.forLine(pid, r, l); }
  @Post('reservations/:id/rooms/:lineId/planned-moves') @RequirePermission('frontdesk.check_in', P)
  plan(@Param('propertyId', id()) pid: string, @Param('id', id()) r: string, @Param('lineId', id()) l: string, @Body() b: unknown) { return this.svc.plan(pid, r, l, b); }
  @Post('planned-moves/:moveId/cancel') @HttpCode(200) @RequirePermission('frontdesk.check_in', P)
  cancel(@Param('propertyId', id()) pid: string, @Param('moveId', id()) m: string, @Body() b: unknown) { return this.svc.cancel(pid, m, b); }
  @Post('planned-moves/:moveId/do') @HttpCode(200) @RequirePermission('frontdesk.check_in', P)
  doMove(@Param('propertyId', id()) pid: string, @Param('moveId', id()) m: string, @Body() b: unknown) { return this.svc.doMove(pid, m, b); }
}
