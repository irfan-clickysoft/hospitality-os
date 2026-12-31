import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService, fmt } from '../folio/folio.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { matchRoom, roomFactsAt, roomWantsOf } from '../guests/profile.js';
import { businessDate, uuid as uuidS } from '../property-setup/schemas.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { nextStatus } from '../reservations/state-machine.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FrontDeskService } from './front-desk.service.js';
import * as S from './schemas.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

export const GroupCheckIn = z.object({ rooms: z.array(z.object({ reservationId: uuidS, lineId: uuidS, roomId: uuidS.optional(), occupants: S.CheckIn.shape.occupants, purposeOfVisit: z.string().trim().max(80).optional() }).strict()).min(1).max(60) }).strict();
export const GroupCheckOut = z.object({ lineIds: z.array(uuidS).min(1).max(60).optional() }).strict();
export const UndoCheckOut = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const AutoAssign = z.object({ date: businessDate, dryRun: z.boolean().default(false) }).strict();
export const GroupRate = z.object({ amount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'an amount like 9500 or 9500.00').nullable() }).strict();
export const RollingNights = z.object({ nights: z.number().int().min(0).max(7) }).strict();

/** A problem with one room in a batch, reported beside the others instead of stopping them. */
const problemOf = (e: unknown) => {
  const r = e instanceof HttpException ? (e.getResponse() as { code?: string; message?: string }) : null;
  return { code: r?.code ?? 'ERROR', message: r?.message ?? (e instanceof Error ? e.message : 'Something went wrong') };
};

/**
 * Rolling no-show (17.18), called by the night audit for a booking that did not arrive: a guaranteed booking at a property that keeps rooms
 * is not marked a no-show. Its first night is charged, the room is kept, and the arrival moves to the next day — up to the property's number
 * of nights, and never past the last night. Returns false when the booking does not roll, so the audit marks it a no-show as before.
 */
export async function rollNoShow(trx: Trx, deps: { res: ReservationsService; folios: FolioService; inv: InventoryService }, propertyId: string, line: { id: string; reservation_id: string; room_type_id: string; arrival: string; departure: string; rolled_nights: number }, bd: string, userId: string): Promise<boolean> {
  const p = await trx.selectFrom('property').select(['rolling_no_show_nights']).where('id', '=', propertyId).executeTakeFirstOrThrow();
  if (!p.rolling_no_show_nights || line.rolled_nights >= p.rolling_no_show_nights) return false;
  if (line.arrival !== bd || addDays(line.arrival, 1) >= line.departure) return false;           // only the night just ending, and a night must be left to arrive for
  const r = await trx.selectFrom('reservation').select(['guarantee_type', 'at_risk']).where('id', '=', line.reservation_id).executeTakeFirstOrThrow();
  if (r.guarantee_type === 'NONE' || r.at_risk) return false;                                     // only a guaranteed booking (paid, card, company or prepaid)
  const posted = await deps.folios.postRoomNights(trx, propertyId, line, line.arrival, userId);
  const to = addDays(line.arrival, 1);
  await trx.updateTable('reservation_room').set({ arrival: to, rolled_nights: line.rolled_nights + 1, version: sql`version + 1` } as never).where('id', '=', line.id).execute();
  // the night just ended is charged and closed: the booking now counts from its new arrival, as every booking does
  await deps.inv.release(trx, { propertyId, roomTypeId: line.room_type_id, arrival: line.arrival, departure: to, ref: { type: 'reservation', id: line.reservation_id } });
  // and so does the room it was given: kept for the nights still to come, not for the one that is over
  await trx.updateTable('room_assignment').set({ stay_range: sql`daterange(${to}::date, upper(stay_range))` as never }).where('assignment_ref', '=', line.id).where('status', '=', 'ASSIGNED')
    .where(sql<boolean>`lower(stay_range) < ${to}::date AND upper(stay_range) > ${to}::date`).execute();
  await deps.res.history(trx, propertyId, line.reservation_id, { lineId: line.id, action: 'ROLLED_ON', from: null, to: null, reason: 'Night audit: guaranteed booking did not arrive; room kept', details: { from: line.arrival, to, nightCharged: posted.total.toString(), nightsKept: line.rolled_nights + 1, limit: p.rolling_no_show_nights } });
  return true;
}

@Injectable()
export class StayBatchService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(FrontDeskService) private readonly desk: FrontDeskService, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FolioService) private readonly folios: FolioService,
    @Inject(InventoryService) private readonly inv: InventoryService,
  ) {}

  // ───────────── group check-in and check-out (06.05, 06.24) ─────────────
  /** Every room of a group's bookings, with its state and room, for checking in or out together. */
  groupRooms(propertyId: string, groupId: string) {
    return this.tdb.tx(async (trx) => {
      const g = await trx.selectFrom('reservation_group').select(['id', 'name']).where('id', '=', groupId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!g) throw new NotFoundException({ code: 'NOT_FOUND', message: 'No such group' });
      const rows = await sql<{ reservation_id: string; line_id: string; confirmation_no: string; guest: string; status: string; arrival: string; departure: string; room_type: string; room_id: string | null; room: string | null; hk: string | null; balance: string | null; currency: string | null }>`
        SELECT r.id AS reservation_id, l.id AS line_id, r.confirmation_no, gu.full_name AS guest, l.status, l.arrival::text, l.departure::text, rt.name AS room_type,
               a.room_id, rm.number AS room, rm.hk_status AS hk, f.balance_minor::text AS balance, f.currency
        FROM reservation r JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id JOIN guest gu ON gu.tenant_id = r.tenant_id AND gu.id = r.guest_id
        JOIN room_type rt ON rt.tenant_id = l.tenant_id AND rt.id = l.room_type_id
        LEFT JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status IN ('ASSIGNED','IN_HOUSE')
        LEFT JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
        LEFT JOIN folio f ON f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND f.folio_type = 'GUEST'
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.group_id = ${groupId}
        ORDER BY l.arrival, rm.number NULLS LAST, r.confirmation_no`.execute(trx);
      return { group: { id: g.id, name: g.name }, items: rows.rows.map((x) => ({ reservationId: x.reservation_id, lineId: x.line_id, confirmationNo: x.confirmation_no, guest: x.guest, status: x.status, arrival: x.arrival, departure: x.departure, roomType: x.room_type, room: x.room_id ? { id: x.room_id, number: x.room, hk: x.hk } : null, balance: x.balance !== null ? fmt(x.balance, x.currency ?? 'PKR') : null })) };
    });
  }
  private async ofGroup(propertyId: string, groupId: string, reservationIds: string[]) {
    const rows = await this.tdb.tx((trx) => trx.selectFrom('reservation').select(['id']).where('property_id', '=', propertyId).where('group_id', '=', groupId).where('id', 'in', reservationIds).execute());
    const ok = new Set(rows.map((r) => r.id));
    const stray = reservationIds.find((r) => !ok.has(r));
    if (stray) throw fail(422, 'NOT_IN_GROUP', 'A booking given is not one of this group\'s bookings');
  }
  /** Checks in the chosen rooms one after another. Each room still passes all of its own checks (ID, room ready, payment terms); one that fails is reported and the others go ahead. */
  async groupCheckIn(propertyId: string, groupId: string, userId: string, body: unknown) {
    const i = parse(GroupCheckIn, body);
    await this.ofGroup(propertyId, groupId, [...new Set(i.rooms.map((r) => r.reservationId))]);
    const results: Array<{ lineId: string; ok: boolean; room?: string | null; code?: string; message?: string }> = [];
    for (const r of i.rooms) {
      try {
        const out = await this.desk.checkIn(propertyId, r.reservationId, r.lineId, userId, parse(S.CheckIn, { ...(r.roomId ? { roomId: r.roomId } : {}), occupants: r.occupants, ...(r.purposeOfVisit ? { purposeOfVisit: r.purposeOfVisit } : {}) })) as { lines?: Array<{ id: string; assignedRoom?: { number: string } | null }> };
        results.push({ lineId: r.lineId, ok: true, room: out.lines?.find((l) => l.id === r.lineId)?.assignedRoom?.number ?? null });
      } catch (e) { results.push({ lineId: r.lineId, ok: false, ...problemOf(e) }); }
    }
    await this.tdb.tx((trx) => this.audit.record(trx, { action: 'group.check_in', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length } }));
    return { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
  }
  /** Checks out every room of the group that is in the house (or the chosen ones). Each room's own checks apply: a bill that is not settled stops that room only. */
  async groupCheckOut(propertyId: string, groupId: string, userId: string, body: unknown) {
    const i = parse(GroupCheckOut, body ?? {});
    const rooms = (await this.groupRooms(propertyId, groupId)).items.filter((x) => x.status === 'CHECKED_IN' && (!i.lineIds || i.lineIds.includes(x.lineId)));
    if (i.lineIds && rooms.length !== i.lineIds.length) throw fail(422, 'NOT_IN_HOUSE', 'A room given is not in the house in this group');
    if (!rooms.length) throw fail(409, 'NOTHING_TO_DO', 'No room of this group is in the house');
    const results: Array<{ lineId: string; ok: boolean; room?: string | null; code?: string; message?: string }> = [];
    for (const r of rooms) {
      try { await this.desk.checkOut(propertyId, r.reservationId, r.lineId, userId, parse(S.CheckOut, {})); results.push({ lineId: r.lineId, ok: true, room: r.room?.number ?? null }); }
      catch (e) { results.push({ lineId: r.lineId, ok: false, room: r.room?.number ?? null, ...problemOf(e) }); }
    }
    await this.tdb.tx((trx) => this.audit.record(trx, { action: 'group.check_out', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length } }));
    return { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
  }

  // ───────────── undo a check-out (06.25) ─────────────
  /**
   * A check-out made by mistake, undone the same business day by someone with the right: the guest is in house again in the same room, the bill
   * reopens, the cleaning that check-out asked for is called off. Not for a guest who left early (their unused nights went back on sale), nor
   * when the room already has a new guest in it.
   */
  async undoCheckOut(propertyId: string, id: string, lineId: string, userId: string, body: unknown) {
    const i = parse(UndoCheckOut, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const { lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      nextStatus(line.status, 'REOPEN');
      const ln = await trx.selectFrom('reservation_room').select(['checked_out_business_date', 'original_departure', 'kept_from', 'kept_to']).where('id', '=', lineId).executeTakeFirstOrThrow();
      if (String(ln.checked_out_business_date ?? '').slice(0, 10) < p.business_date) throw fail(422, 'TOO_LATE', 'A check-out can only be undone on the business day it happened');
      if (ln.original_departure) throw fail(422, 'LEFT_EARLY', 'This guest left before the booked departure and the nights not stayed went back on sale. Book the guest again instead.');
      const last = await trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['a.id', 'a.room_id', 'a.end_reason', 'r.number']).where('a.assignment_ref', '=', lineId)
        .where('a.end_reason', 'in', ['CHECK_OUT', 'STAY_ON']).orderBy('a.ended_at', 'desc').executeTakeFirst();
      // a guest who stayed on in the same room on a booking of their own (a changeover) is in the house on that booking: the room is theirs there
      if (last?.end_reason === 'STAY_ON') throw fail(409, 'STAYED_ON', `The guest stayed on in room ${last.number} on a booking of their own. Make any change on that booking instead.`);
      if (!last) throw fail(409, 'NO_ROOM', 'This room line has no room to go back to. Check the guest in again instead.');
      const a = last;
      const taken = await trx.selectFrom('room_assignment').select('id').where('room_id', '=', a.room_id).where('status', '=', 'IN_HOUSE').where('assignment_ref', '<>', lineId).executeTakeFirst();
      if (taken) throw fail(409, 'ROOM_TAKEN', `Room ${a.number} has a new guest in it. Check the guest in again to another room instead.`);
      const folio = await this.folios.ensureGuestFolio(trx, propertyId, id);
      const fr = await this.folios.folioRow(trx, propertyId, folio.id, true);
      if (fr.status === 'CLOSED') {
        await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null, version: sql`version + 1` } as never).where('id', '=', folio.id).execute();
        await this.audit.record(trx, { action: 'folio.reopen', resourceType: 'folio', resourceId: folio.id, propertyId, note: `Check-out undone: ${i.reason}` });
      }
      for (const w of (await this.folios.stayFolios(trx, id)).filter((x) => x.folio_type === 'WINDOW' && x.status === 'CLOSED'))   // its bill windows reopen with it
        await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null, version: sql`version + 1` } as never).where('id', '=', w.id).execute();
      // check-out kept out of sale the nights the guest slept that the audit had not closed (the audit was late): they are given back here, as the whole stay is taken again
      if (ln.kept_from && ln.kept_to) await this.inv.release(trx, { propertyId, roomTypeId: line.room_type_id, arrival: String(ln.kept_from).slice(0, 10), departure: String(ln.kept_to).slice(0, 10), ref: { type: 'reservation', id } });
      await this.res.transition(trx, propertyId, id, 'REOPEN', { reason: `Check-out undone: ${i.reason}`, lineIds: [lineId], userId });
      {
        try { await trx.updateTable('room_assignment').set({ status: 'IN_HOUSE', ended_at: null, end_reason: null } as never).where('id', '=', a.id).execute(); }
        catch (e) { if ((e as { code?: string }).code === '23P01') throw fail(409, 'ROOM_TAKEN', `Room ${a.number} is booked by someone else during this stay`); throw e; }
        await trx.updateTable('housekeeping_task').set({ status: 'CANCELLED', skip_reason: 'Check-out undone' } as never).where('source_key', '=', `CHECKOUT_CLEAN:${a.room_id}:${lineId}`).where('status', '=', 'PENDING').execute();
      }
      await trx.updateTable('reservation_room').set({ checked_out_at: null, checked_out_business_date: null, kept_from: null, kept_to: null } as never).where('id', '=', lineId).execute();
      await this.audit.record(trx, { action: 'frontdesk.undo_check_out', resourceType: 'reservation', resourceId: id, propertyId, after: { lineId, room: a.number }, note: i.reason });
      return this.res.detail(trx, propertyId, id);
    });
  }

  // ───────────── batch room assignment (06.10) ─────────────
  /**
   * Gives a room to every arrival of the day that has none: the booked room type, the guest's room preferences first, rooms of one booking
   * side by side (connecting, then the same floor), clean rooms before ones still to be cleaned, VIPs and bigger bookings first.
   * With `dryRun` it only shows what it would do.
   */
  async autoAssign(propertyId: string, userId: string, body: unknown) {
    const i = parse(AutoAssign, body);
    const plan = await this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      if (i.date < p.business_date) throw fail(422, 'DATE_PAST', 'Choose today or a later day');
      const todo = await sql<{ reservation_id: string; line_id: string; confirmation_no: string; guest_id: string; guest: string; vip: boolean; room_type_id: string; arrival: string; departure: string; rooms_in_booking: number; bed_wish: 'TWIN' | 'DOUBLE' | null }>`
        SELECT r.id AS reservation_id, l.id AS line_id, r.confirmation_no, r.guest_id, g.full_name AS guest, g.vip, l.room_type_id, l.arrival::text, l.departure::text, l.bed_wish,
               (SELECT count(*)::int FROM reservation_room x WHERE x.tenant_id = l.tenant_id AND x.reservation_id = l.reservation_id AND x.status IN ('OPTION','CONFIRMED')) AS rooms_in_booking
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND l.arrival = ${i.date}::date AND l.status IN ('OPTION','CONFIRMED')
          AND NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status IN ('ASSIGNED','IN_HOUSE'))
        ORDER BY g.vip DESC, rooms_in_booking DESC, r.created_at, l.id`.execute(trx);
      const rooms = await sql<{ id: string; number: string; room_type_id: string; floor_id: string | null; connecting_room_id: string | null; hk_status: string }>`
        SELECT id, number, room_type_id, floor_id, connecting_room_id, hk_status FROM room WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId} AND status = 'ACTIVE'`.execute(trx);
      const facts = await roomFactsAt(trx, propertyId);
      const wants = new Map<string, Awaited<ReturnType<typeof roomWantsOf>>>();
      for (const t of todo.rows) if (!wants.has(t.guest_id)) wants.set(t.guest_id, await roomWantsOf(trx, t.guest_id));
      return { todo: todo.rows, rooms: rooms.rows, facts, wants };
    });
    const byId = new Map(plan.rooms.map((r) => [r.id, r]));
    const taken = new Set<string>(); const chosenFor = new Map<string, string[]>();      // booking → rooms given to it in this run
    const assigned: Array<{ reservationId: string; lineId: string; confirmationNo: string; guest: string; room: string; fits: string[] }> = [];
    const unassigned: Array<{ reservationId: string; lineId: string; confirmationNo: string; guest: string; code: string; message: string }> = [];
    for (const t of plan.todo) {
      const free = (await this.res.availableRooms(propertyId, t.room_type_id, t.arrival, t.departure, undefined, t.bed_wish)).items.filter((r) => !taken.has(r.id));      // best first (D4): beds, ready, no night left empty
      if (!free.length) { unassigned.push({ reservationId: t.reservation_id, lineId: t.line_id, confirmationNo: t.confirmation_no, guest: t.guest, code: 'NO_ROOM_FREE', message: 'No room of the booked type is free for the whole stay' }); continue; }
      const w = (plan.wants.get(t.guest_id) ?? []).map((x) => x.match);
      const mates = (chosenFor.get(t.reservation_id) ?? []).map((id) => byId.get(id)!);
      const bedOk = new Set(free.filter((x) => x.rank.bed).map((x) => x.id));
      const score = (id: string) => {
        const r = byId.get(id)!; const fits = matchRoom(plan.facts.get(id)!, w).length;
        const linked = mates.some((m) => m.connecting_room_id === id || r.connecting_room_id === m.id) ? 2 : mates.some((m) => m.floor_id && m.floor_id === r.floor_id) ? 1 : 0;
        const clean = r.hk_status === 'CLEAN' || r.hk_status === 'INSPECTED' ? 1 : 0;
        return (bedOk.has(id) ? 1000 : 0) + fits * 100 + linked * 10 + clean;
      };
      const best = [...free].sort((a, b) => score(b.id) - score(a.id))[0]!;      // stable: ties keep the room order
      const fits = matchRoom(plan.facts.get(best.id)!, w);
      if (!i.dryRun) {
        try { await this.res.assignRoom(propertyId, t.reservation_id, t.line_id, best.id, { onlyIfNone: true }); }
        catch (e) { unassigned.push({ reservationId: t.reservation_id, lineId: t.line_id, confirmationNo: t.confirmation_no, guest: t.guest, ...problemOf(e) }); continue; }
      }
      taken.add(best.id); chosenFor.set(t.reservation_id, [...(chosenFor.get(t.reservation_id) ?? []), best.id]);
      assigned.push({ reservationId: t.reservation_id, lineId: t.line_id, confirmationNo: t.confirmation_no, guest: t.guest, room: best.number, fits });
    }
    if (!i.dryRun && assigned.length) await this.tdb.tx((trx) => this.audit.record(trx, { action: 'reservation.auto_assign', resourceType: 'property', resourceId: propertyId, propertyId, after: { date: i.date, assigned: assigned.length, unassigned: unassigned.length } }));
    return { date: i.date, dryRun: i.dryRun, assigned, unassigned };
  }

  // ───────────── the group's negotiated rate (08.09, 19.07) ─────────────
  async setGroupRate(propertyId: string, groupId: string, blockId: string, body: unknown) {
    const i = parse(GroupRate, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const b = await trx.selectFrom('group_block').selectAll().where('id', '=', blockId).where('group_id', '=', groupId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!b) throw new NotFoundException({ code: 'NOT_FOUND', message: 'No such room type in this group' });
      const minor = i.amount === null ? null : Money.parse(i.amount, p.currency).minor;
      if (minor !== null && minor <= 0n) throw fail(422, 'VALIDATION_FAILED', 'The rate must be more than nothing', { field: 'amount' });
      await trx.updateTable('group_block').set({ rate_minor: minor === null ? null : minor.toString(), rate_set_by: minor === null ? null : me(), rate_set_at: minor === null ? null : new Date(this.clock.now()) } as never).where('id', '=', blockId).execute();
      await this.audit.record(trx, { action: 'group.rate', resourceType: 'reservation_group', resourceId: groupId, propertyId, before: { blockId, rate: b.rate_minor }, after: { blockId, rate: minor === null ? null : minor.toString() } });
      return { blockId, rate: minor === null ? null : fmt(minor, p.currency) };
    });
  }

  // ───────────── rolling no-shows: the property's setting (17.18) ─────────────
  rolling(propertyId: string) {
    return this.tdb.tx(async (trx) => ({ nights: (await trx.selectFrom('property').select('rolling_no_show_nights').where('id', '=', propertyId).executeTakeFirstOrThrow()).rolling_no_show_nights }));
  }
  setRolling(propertyId: string, body: unknown) {
    const i = parse(RollingNights, body);
    return this.tdb.tx(async (trx) => {
      const before = (await trx.selectFrom('property').select('rolling_no_show_nights').where('id', '=', propertyId).executeTakeFirstOrThrow()).rolling_no_show_nights;
      await trx.updateTable('property').set({ rolling_no_show_nights: i.nights } as never).where('id', '=', propertyId).execute();
      await this.audit.record(trx, { action: 'property.rolling_no_shows', resourceType: 'property', resourceId: propertyId, propertyId, before: { nights: before }, after: { nights: i.nights } });
      return { nights: i.nights };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class StayBatchController {
  constructor(@Inject(StayBatchService) private readonly svc: StayBatchService) {}
  @Get('groups/:id/rooms') @RequirePermission('reservation.view', P) rooms(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.groupRooms(pid, id); }
  @Post('groups/:id/check-in') @RequirePermission('frontdesk.check_in', P) @HttpCode(200) checkIn(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.groupCheckIn(pid, id, me(), b); }
  @Post('groups/:id/check-out') @RequirePermission('frontdesk.check_out', P) @HttpCode(200) checkOut(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.groupCheckOut(pid, id, me(), b); }
  @Put('groups/:id/blocks/:blockId/rate') @RequirePermission('rate.manage', P) rate(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('blockId', uuid()) bid: string, @Body() b: unknown) { return this.svc.setGroupRate(pid, id, bid, b); }
  @Post('reservations/:id/rooms/:lineId/undo-check-out') @RequirePermission('frontdesk.undo_check_out', P) @HttpCode(200) undo(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('lineId', uuid()) line: string, @Body() b: unknown) { return this.svc.undoCheckOut(pid, id, line, me(), b); }
  @Post('rooms/auto-assign') @RequirePermission('reservation.modify', P) @HttpCode(200) auto(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.autoAssign(pid, me(), b); }
  @Get('rolling-no-shows') @RequirePermission('reservation.view', P) rolling(@Param('propertyId', uuid()) pid: string) { return this.svc.rolling(pid); }
  @Put('rolling-no-shows') @RequirePermission('property.manage', P) setRolling(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.setRolling(pid, b); }
}
