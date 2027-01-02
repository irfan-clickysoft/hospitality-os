import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { fmt } from '../folio/folio.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { ReservationsService } from './reservations.service.js';
import { isOta } from './sources.js';

/**
 * Phase 1, work package B1 (docs/opera-gap-analysis/01-phase-1-plan.md; register 05.09): nights with more bookings than rooms, and what to do about them, in the
 * order of the hotel's own procedure (docs/channel-manager/H-integration-workflows.md §H.8): is it real, can a room be freed or another type given, can a sister
 * branch take the guest, and last, another hotel at this one's cost.
 *
 * The list is worked out from the room counts each time, so a night leaves it the moment it is no longer short. A night allowed to be oversold (an overbooking
 * limit) is on it too: selling beyond the rooms is a decision, and somebody still has to find the guest a bed.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const id = () => new ParseUUIDPipe();
/** How far ahead the list looks when nothing is asked: far enough to move a guest before they set out. */
const DAYS = 90;

const ListQ = z.object({ days: z.coerce.number().int().min(1).max(365).default(DAYS) });
const NightQ = z.object({ roomTypeId: uuid, date: businessDate });
const Accept = z.object({ roomTypeId: uuid, date: businessDate, reason: z.string().trim().min(3).max(300) }).strict();
const amount = z.string().trim().regex(/^\d{1,10}(\.\d{1,2})?$/, 'an amount like 5000');
const Told = z.enum(['NOT_YET', 'CALL', 'AT_DESK', 'MESSAGE']);
const Hotel = { hotelName: z.string().trim().min(2).max(120), hotelPhone: z.string().trim().regex(/^\+?[0-9 ()-]{3,29}$/, 'a phone number').nullish(), hotelReference: z.string().trim().min(1).max(80).nullish() };
const Costs = { price: amount.optional(), transport: amount.optional(), goodwill: amount.optional() };
const Walk = z.object({
  /** The rooms that go; left out, every room of the booking still to come. */
  lineIds: z.array(uuid).min(1).max(10).optional(),
  ...Hotel, ...Costs, guestTold: Told.default('NOT_YET'),
  /** For a booking from an online travel agency: it was told first. Some have their own rules and partner hotels. */
  otaTold: z.boolean().optional(),
  /** The guest comes back to us on this day for the rest of the stay, which stays booked. Left out: they stay there to the end. */
  comesBackOn: businessDate.nullish(),
  reason: z.string().trim().min(3).max(500),
  /** A guest the procedure says not to move without the manager: whoever may oversell rooms says so. */
  managerAgreed: z.boolean().default(false),
}).strict();
const WalkEdit = z.object({ hotelName: Hotel.hotelName.optional(), hotelPhone: Hotel.hotelPhone, hotelReference: Hotel.hotelReference, ...Costs, guestTold: Told.optional(), otaTold: z.boolean().optional() }).strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one thing');

/** Reasons the procedure gives not to move this guest without the manager's word. Only what is on the booking: nothing is guessed about a person. */
type Keep = 'IN_HOUSE' | 'CHILDREN' | 'VIP' | 'RETURNING' | 'SPECIAL_REQUEST';
interface NightRow { room_type_id: string; code: string; name: string; d: string; physical: number; ooo: number; oos: number; blocked: number; reserved: number; held: number; ob: number; short: number; noted: number | null; reason: string | null; noted_at: Date | null; by: string | null }

/** Nights of one branch where more rooms are promised than it has, from its business day on. */
export async function oversoldNights(trx: Trx, propertyId: string, days: number): Promise<NightRow[]> {
  return (await sql<NightRow>`SELECT x.*, n.short AS noted, n.reason, n.noted_at, u.full_name AS by FROM (
      SELECT i.tenant_id, i.property_id, i.room_type_id, rt.code, rt.name, rt.sort_order, i.business_date, i.business_date::text AS d, i.physical, i.out_of_order AS ooo, i.out_of_service AS oos, i.blocked, i.reserved, i.held, i.overbook_limit AS ob,
        (i.blocked + i.reserved + i.held) - (i.physical - i.out_of_order - i.out_of_service) AS short
      FROM inventory_day i JOIN room_type rt ON rt.tenant_id = i.tenant_id AND rt.id = i.room_type_id JOIN property p ON p.tenant_id = i.tenant_id AND p.id = i.property_id
      WHERE i.tenant_id = ${currentTenant().tenantId} AND i.property_id = ${propertyId} AND i.business_date >= p.business_date AND i.business_date < p.business_date + ${days}::int) x
    LEFT JOIN oversold_note n ON n.tenant_id = x.tenant_id AND n.property_id = x.property_id AND n.room_type_id = x.room_type_id AND n.business_date = x.business_date
    LEFT JOIN staff_user u ON u.tenant_id = n.tenant_id AND u.id = n.noted_by
    WHERE x.short > 0 AND x.reserved + x.held > 0 ORDER BY x.business_date, x.sort_order, x.code`.execute(trx)).rows;
}
/** Looked at and left as it is, and not got worse since. */
const settled = (n: NightRow) => n.noted !== null && n.short <= n.noted;
/** Oversold nights still waiting for someone, for the inbox: how many, and the first. */
export async function oversoldWaiting(trx: Trx, propertyId: string) {
  const open = (await oversoldNights(trx, propertyId, DAYS)).filter((n) => !settled(n)); const nights = [...new Set(open.map((n) => n.d))];
  return { nights: nights.length, first: nights[0] ?? null };
}
/** Is the hotel short of rooms on a night these rooms of a booking are for? Then the guest who moves is not the one cancelling. */
export async function onOversoldNight(trx: Trx, propertyId: string, lines: Array<{ room_type_id: string; arrival: string; departure: string }>): Promise<boolean> {
  for (const l of lines) {
    const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM inventory_day WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId} AND room_type_id = ${l.room_type_id}
      AND business_date >= ${l.arrival}::date AND business_date < ${l.departure}::date AND blocked + reserved + held > physical - out_of_order - out_of_service`.execute(trx);
    if (r.rows[0]!.n > 0) return true;
  }
  return false;
}

@Injectable()
export class OversoldService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(AuditService) private readonly audit: AuditService) {}

  private async may(permission: string, propertyId: string) { return (await this.authz.check(me(), { permission, scope: { propertyId } })).effect === 'ALLOW'; }

  async list(propertyId: string, q: unknown) {
    const { days } = parse(ListQ, q);
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId); const rows = await oversoldNights(trx, propertyId, days);
      const nights = [...new Set(rows.map((r) => r.d))].map((date) => ({ date, types: rows.filter((r) => r.d === date).map((r) => this.night(r)) }));
      return { businessDate: p.business_date, days, nights, waiting: rows.filter((r) => !settled(r)).length, moved: await this.moved(trx, propertyId, addDays(p.business_date, -60)) };
    });
  }
  private night(r: NightRow) {
    return { roomTypeId: r.room_type_id, code: r.code, name: r.name, short: r.short, rooms: r.physical, closed: r.ooo + r.oos, booked: r.reserved, held: r.held, groups: r.blocked, overbookLimit: r.ob,
      settled: settled(r), note: r.noted === null ? null : { short: r.noted, reason: r.reason!, at: r.noted_at!, by: r.by } };
  }

  /** One oversold night of one room type: what could solve it, in the order of the procedure. */
  async detail(propertyId: string, q: unknown) {
    const i = parse(NightQ, q); const t = currentTenant().tenantId;
    const d = await this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const inv = (await this.inv.getAvailability(trx, propertyId, i.date, addDays(i.date, 1))); const row = (await oversoldNights(trx, propertyId, 365)).find((r) => r.d === i.date && r.room_type_id === i.roomTypeId);
      const free = inv.filter((x) => x.roomTypeId !== i.roomTypeId && x.nights[0]).map((x) => ({ roomTypeId: x.roomTypeId, code: x.code, name: x.name, free: x.nights[0]!.available - x.nights[0]!.overbookLimit })).filter((x) => x.free > 0);
      const closed = (await sql<{ room: string; kind: string; reason: string; from: string; to: string }>`SELECT r.number AS room, b.block_type AS kind, b.reason, b.start_date::text AS from, b.end_date::text AS to FROM room_block b JOIN room r ON r.tenant_id = b.tenant_id AND r.id = b.room_id
        WHERE b.tenant_id = ${t} AND r.property_id = ${propertyId} AND r.room_type_id = ${i.roomTypeId} AND b.cancelled_at IS NULL AND b.start_date <= ${i.date}::date AND b.end_date > ${i.date}::date ORDER BY r.number`.execute(trx)).rows;
      const groups = (await sql<{ name: string; rooms: number }>`SELECT g.name, (n.rooms - n.picked)::int AS rooms FROM group_block b JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id JOIN reservation_group g ON g.tenant_id = b.tenant_id AND g.id = b.group_id
        WHERE b.tenant_id = ${t} AND b.property_id = ${propertyId} AND b.room_type_id = ${i.roomTypeId} AND b.released_at IS NULL AND g.holds_rooms AND n.business_date = ${i.date}::date AND n.rooms > n.picked ORDER BY g.name`.execute(trx)).rows;
      const guests = (await sql<{ line: string; rid: string; conf: string; status: string; guest: string; phone: string | null; vip: boolean; arrival: string; departure: string; adults: number; children: number; source: string; ref: string | null; risk: boolean; special: string | null; eta: string | null; grp: string | null; stays: number; rooms: number; total: string; currency: string }>`
        SELECT l.id AS line, r.id AS rid, r.confirmation_no AS conf, l.status, g.full_name AS guest, g.phone, g.vip, l.arrival::text AS arrival, l.departure::text AS departure, l.adults, l.children, r.source, r.external_ref AS ref, r.at_risk AS risk, nullif(btrim(r.special_requests), '') AS special,
          r.expected_arrival::text AS eta, gr.name AS grp, l.total_minor::text AS total, r.currency,
          (SELECT count(DISTINCT x.id) FROM reservation x JOIN reservation_room y ON y.tenant_id = x.tenant_id AND y.reservation_id = x.id WHERE x.tenant_id = r.tenant_id AND x.guest_id = r.guest_id AND x.id <> r.id AND y.status = 'CHECKED_OUT')::int AS stays,
          (SELECT count(*) FROM reservation_room y WHERE y.tenant_id = r.tenant_id AND y.reservation_id = r.id AND y.status IN ('CONFIRMED','OPTION','CHECKED_IN'))::int AS rooms
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN reservation_group gr ON gr.tenant_id = r.tenant_id AND gr.id = r.group_id
        WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.room_type_id = ${i.roomTypeId} AND l.status IN ('CONFIRMED','OPTION','CHECKED_IN') AND l.arrival <= ${i.date}::date AND l.departure > ${i.date}::date`.execute(trx)).rows;
      const others = await trx.selectFrom('property').select(['id', 'name']).where('status', '=', 'LIVE').where('id', '<>', propertyId).orderBy('name').execute();
      return { businessDate: p.business_date, row, free, closed, groups, guests, others };
    });
    // sister branches with a room that night, of those the person may book at
    const branches: Array<{ id: string; name: string; free: number }> = [];
    let unseen = 0;                // branches this person cannot book at: whether one has a room is for someone else to look up
    for (const b of d.others) {
      if (!(await this.may('reservation.create', b.id))) { unseen++; continue; }
      const free = await this.tdb.tx(async (trx) => (await this.inv.getAvailability(trx, b.id, i.date, addDays(i.date, 1))).reduce((a, x) => a + Math.max(0, (x.nights[0]?.available ?? 0) - (x.nights[0]?.overbookLimit ?? 0)), 0));
      if (free > 0) branches.push({ id: b.id, name: b.name, free });
    }
    const nights = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
    const list = d.guests.map((g) => {
      const keep: Keep[] = [...(g.status === 'CHECKED_IN' ? ['IN_HOUSE' as const] : []), ...(g.children > 0 ? ['CHILDREN' as const] : []), ...(g.vip ? ['VIP' as const] : []), ...(g.stays > 0 ? ['RETURNING' as const] : []), ...(g.special ? ['SPECIAL_REQUEST' as const] : [])];
      return { reservationId: g.rid, lineId: g.line, confirmationNo: g.conf, status: g.status, guest: g.guest, phone: g.phone, arrival: g.arrival, departure: g.departure, nights: nights(g.arrival, g.departure), adults: g.adults, children: g.children, source: g.source, ota: isOta(g.source), externalRef: g.ref,
        unconfirmed: g.status === 'OPTION' || g.risk, held: g.status === 'OPTION', expectedArrival: g.eta?.slice(0, 5) ?? null, group: g.grp, rooms: g.rooms, total: fmt(g.total, g.currency), keep, movable: g.status !== 'CHECKED_IN' && !g.grp, specialRequests: g.special };
    });
    // whom to ask first: those nothing speaks against, arriving that day, for the shortest stay, the smallest party, the latest arrival
    list.sort((a, b) => a.keep.length - b.keep.length || Number(b.arrival === i.date) - Number(a.arrival === i.date) || a.nights - b.nights || a.adults + a.children - (b.adults + b.children) || (b.expectedArrival ?? '').localeCompare(a.expectedArrival ?? '') || a.confirmationNo.localeCompare(b.confirmationNo));
    return { date: i.date, businessDate: d.businessDate, roomTypeId: i.roomTypeId, night: d.row ? this.night(d.row) : null, freeTypes: d.free, closedRooms: d.closed, groupRooms: d.groups, branches, branchesUnseen: unseen, guests: list };
  }

  accept(propertyId: string, body: unknown) {
    const i = parse(Accept, body);
    return this.tdb.tx(async (trx) => {
      const row = (await oversoldNights(trx, propertyId, 365)).find((r) => r.d === i.date && r.room_type_id === i.roomTypeId);
      if (!row) throw fail(409, 'NOT_OVERSOLD', 'This night is no longer oversold');
      const v = { short: row.short, reason: i.reason, noted_by: me(), noted_at: new Date() };
      await trx.insertInto('oversold_note').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, room_type_id: i.roomTypeId, business_date: i.date, ...v }).onConflict((c) => c.columns(['tenant_id', 'property_id', 'room_type_id', 'business_date']).doUpdateSet(v)).execute();
      await this.audit.record(trx, { action: 'oversold.accept', resourceType: 'room_type', resourceId: i.roomTypeId, propertyId, after: { date: i.date, short: row.short }, note: i.reason });
      return { date: i.date, roomTypeId: i.roomTypeId, short: row.short };
    });
  }

  // ───────────── another hotel ─────────────
  /**
   * The guest goes to another hotel at this one's cost. Their rooms here are given back: the booking ends as "we could not honour it", or, when they come back for
   * the rest, starts on that day at the price agreed. Nobody pays a cancellation fee for a room the hotel does not have, so the fee that cancelling would carry is
   * waived without the right to waive fees, and that is why this is only for a booking on a night that really is oversold.
   */
  async walk(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(Walk, body); const boss = await this.may('inventory.overbook', propertyId);
    return this.tdb.tx(async (trx) => {
      const { res, lines } = await this.res.load(trx, propertyId, reservationId, true);
      if (res.group_id) throw fail(409, 'WALK_IN_GROUP', 'A booking of a group is moved with its group; take it out of the group first');
      const open = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'OPTION'); const go = i.lineIds ? open.filter((l) => i.lineIds!.includes(l.id)) : open;
      if (!go.length || (i.lineIds && go.length !== new Set(i.lineIds).size)) throw fail(409, 'WALK_ARRIVED', 'Only rooms whose guests have not arrived can go to another hotel');
      const plain = go.map((l) => ({ room_type_id: l.room_type_id, arrival: String(l.arrival).slice(0, 10), departure: String(l.departure).slice(0, 10) }));
      if (!(await onOversoldNight(trx, propertyId, plain))) throw fail(409, 'NOT_OVERSOLD', 'None of the nights of this booking is oversold. Cancel it in the usual way instead');
      const ota = isOta(res.source);
      if (ota && !i.otaTold) throw fail(422, 'TELL_OTA_FIRST', 'Call the booking site first: it may have its own rules and partner hotels');
      const g = await sql<{ vip: boolean; stays: number }>`SELECT g.vip, (SELECT count(*) FROM reservation x JOIN reservation_room y ON y.tenant_id = x.tenant_id AND y.reservation_id = x.id WHERE x.tenant_id = g.tenant_id AND x.guest_id = g.id AND x.id <> ${reservationId} AND y.status = 'CHECKED_OUT')::int AS stays
        FROM guest g WHERE g.tenant_id = ${currentTenant().tenantId} AND g.id = ${res.guest_id}`.execute(trx);
      const keep: Keep[] = [...(go.some((l) => l.children > 0) ? ['CHILDREN' as const] : []), ...(g.rows[0]!.vip ? ['VIP' as const] : []), ...(g.rows[0]!.stays > 0 ? ['RETURNING' as const] : []), ...(res.special_requests?.trim() ? ['SPECIAL_REQUEST' as const] : [])];
      if (keep.length && !boss) throw fail(403, 'WALK_NEEDS_MANAGER', 'This guest is only moved with the manager’s agreement: ask a manager to do this step', { keep });
      if (keep.length && !i.managerAgreed) throw fail(422, 'WALK_NEEDS_AGREEMENT', 'Confirm that this guest may be moved', { keep });
      const from = plain.map((l) => l.arrival).sort()[0]!, end = plain.map((l) => l.departure).sort().at(-1)!;
      if (i.comesBackOn && plain.some((l) => i.comesBackOn! <= l.arrival || i.comesBackOn! >= l.departure)) throw fail(422, 'COMES_BACK_OUTSIDE', 'The day the guest comes back must fall inside the stay');

      const reason = `Moved to ${i.hotelName}: ${i.reason}`.slice(0, 300);
      let waived: string | null = null;
      if (i.comesBackOn) for (const l of go) await this.res.modifyIn(trx, propertyId, reservationId, l.id, me(), { arrival: i.comesBackOn, keepRate: true, reason, version: l.version } as never, { releaseRoom: true });
      else waived = (await this.res.transition(trx, propertyId, reservationId, 'CANCEL', { reason, lineIds: go.map((l) => l.id), waive: true, userId: me(), code: 'OVERBOOKED', initiator: 'PROPERTY' })).penalty.amount;
      const M = (v: string | undefined) => Money.parse(v ?? '0', res.currency as never).minor.toString();
      const w = await trx.insertInto('guest_walk').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, line_ids: go.map((l) => l.id), from_date: from, to_date: i.comesBackOn ?? end, comes_back: !!i.comesBackOn,
        hotel_name: i.hotelName, hotel_phone: i.hotelPhone ?? null, hotel_reference: i.hotelReference ?? null, guest_told: i.guestTold, ota_told: ota ? true : null, reason: i.reason, currency: res.currency,
        price_minor: M(i.price), transport_minor: M(i.transport), goodwill_minor: M(i.goodwill), created_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.res.history(trx, propertyId, reservationId, { action: 'WALKED', reason: i.reason, details: { walkId: w.id, hotel: i.hotelName, from, to: i.comesBackOn ?? end, comesBack: !!i.comesBackOn } });
      await this.audit.record(trx, { action: 'reservation.walk', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { walkId: w.id, hotel: i.hotelName, from, to: i.comesBackOn ?? end, comesBackOn: i.comesBackOn ?? null, rooms: go.length, price: i.price ?? '0', transport: i.transport ?? '0', goodwill: i.goodwill ?? '0', feeWaived: waived, ...(keep.length ? { keep } : {}) }, reasonCode: waived && waived !== '0.00' ? 'FEE_WAIVED' : undefined, note: i.reason });
      // money already taken: the hotel owes it back, or it pays the other hotel
      const held = await sql<{ n: string }>`SELECT coalesce(sum(-balance_minor) FILTER (WHERE balance_minor < 0), 0)::text AS n FROM folio WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${reservationId} AND folio_type = 'GUEST' AND status <> 'VOID'`.execute(trx);
      return { walk: (await this.walks(trx, sql`w.id = ${w.id}`))[0]!, depositHeld: !i.comesBackOn && BigInt(held.rows[0]!.n) > 0n ? fmt(held.rows[0]!.n, res.currency) : null };
    });
  }

  /** The other hotel's bill often comes later, and the guest is rung after the room is booked: both are added here. */
  edit(propertyId: string, walkId: string, body: unknown) {
    const i = parse(WalkEdit, body);
    return this.tdb.tx(async (trx) => {
      const w = await trx.selectFrom('guest_walk').selectAll().where('id', '=', walkId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst(); if (!w) throw fail(404, 'NOT_FOUND', 'No such move');
      const M = (v: string) => Money.parse(v, w.currency as never).minor.toString();
      const set = { ...(i.hotelName !== undefined ? { hotel_name: i.hotelName } : {}), ...(i.hotelPhone !== undefined ? { hotel_phone: i.hotelPhone } : {}), ...(i.hotelReference !== undefined ? { hotel_reference: i.hotelReference } : {}), ...(i.guestTold !== undefined ? { guest_told: i.guestTold } : {}),
        ...(i.otaTold !== undefined && w.ota_told !== null ? { ota_told: i.otaTold } : {}), ...(i.price !== undefined ? { price_minor: M(i.price) } : {}), ...(i.transport !== undefined ? { transport_minor: M(i.transport) } : {}), ...(i.goodwill !== undefined ? { goodwill_minor: M(i.goodwill) } : {}) };
      await trx.updateTable('guest_walk').set({ ...set, updated_by: me(), updated_at: new Date() }).where('id', '=', walkId).execute();
      const pick = (x: Selectable<DB['guest_walk']>) => ({ hotel: x.hotel_name, phone: x.hotel_phone, reference: x.hotel_reference, guestTold: x.guest_told, price: x.price_minor, transport: x.transport_minor, goodwill: x.goodwill_minor });
      await this.audit.record(trx, { action: 'reservation.walk_edit', resourceType: 'reservation', resourceId: w.reservation_id, propertyId, before: pick(w), after: pick(await trx.selectFrom('guest_walk').selectAll().where('id', '=', walkId).executeTakeFirstOrThrow()) });
      return (await this.walks(trx, sql`w.id = ${walkId}`))[0]!;
    });
  }

  private async walks(trx: Trx, where: ReturnType<typeof sql>) {
    const rows = (await sql<Record<string, never> & { id: string; rid: string; conf: string; guest: string; phone: string | null; from_date: string; to_date: string; back: boolean; hotel: string; hphone: string | null; ref: string | null; told: string; ota: boolean | null; reason: string; currency: string; price: string; transport: string; goodwill: string; at: Date; by: string | null; rooms: number; undone: boolean }>`
      SELECT w.id, r.id AS rid, r.confirmation_no AS conf, g.full_name AS guest, g.phone, w.from_date::text AS from_date, w.to_date::text AS to_date, w.comes_back AS back, w.hotel_name AS hotel, w.hotel_phone AS hphone, w.hotel_reference AS ref, w.guest_told AS told, w.ota_told AS ota, w.reason, w.currency,
        w.price_minor::text AS price, w.transport_minor::text AS transport, w.goodwill_minor::text AS goodwill, w.created_at AS at, u.full_name AS by, cardinality(w.line_ids) AS rooms,
        (NOT w.comes_back AND EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = w.tenant_id AND l.id = ANY(w.line_ids) AND l.status NOT IN ('CANCELLED','NO_SHOW'))) AS undone
      FROM guest_walk w JOIN reservation r ON r.tenant_id = w.tenant_id AND r.id = w.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN staff_user u ON u.tenant_id = w.tenant_id AND u.id = w.created_by
      WHERE w.tenant_id = ${currentTenant().tenantId} AND ${where} ORDER BY w.from_date DESC, w.created_at DESC LIMIT 200`.execute(trx)).rows;
    return rows.map((w) => ({ id: w.id, kind: 'HOTEL' as const, reservationId: w.rid, confirmationNo: w.conf, guest: w.guest, phone: w.phone, from: w.from_date, to: w.to_date, comesBack: w.back, rooms: w.rooms, where: w.hotel, hotelPhone: w.hphone, hotelReference: w.ref, guestTold: w.told, otaTold: w.ota, reason: w.reason,
      price: fmt(w.price, w.currency), transport: fmt(w.transport, w.currency), goodwill: fmt(w.goodwill, w.currency), cost: fmt(BigInt(w.price) + BigInt(w.transport) + BigInt(w.goodwill), w.currency), at: w.at, by: w.by, undone: w.undone }));
  }
  /** Guests moved because there was no room: to another hotel, or to a sister branch at the hotel's own asking. */
  private async moved(trx: Trx, propertyId: string, since: string) {
    const hotels = await this.walks(trx, sql`w.property_id = ${propertyId} AND w.to_date >= ${since}::date`);
    const branches = (await sql<{ id: string; rid: string; conf: string; guest: string; from: string; to: string; d: { branch?: string; confirmationNo?: string } | null; reason: string | null; at: Date; by: string | null }>`
      SELECT h.id, r.id AS rid, r.confirmation_no AS conf, g.full_name AS guest, l.a::text AS from, l.b::text AS to, h.details AS d, h.reason, h.occurred_at AS at, u.full_name AS by
      FROM reservation_history h JOIN reservation r ON r.tenant_id = h.tenant_id AND r.id = h.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN staff_user u ON u.tenant_id = h.tenant_id AND u.id = h.actor_id
        CROSS JOIN LATERAL (SELECT min(x.arrival) AS a, max(x.departure) AS b FROM reservation_room x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.cancel_code = 'MOVED_BRANCH' AND x.cancel_initiator = 'PROPERTY') l
      WHERE h.tenant_id = ${currentTenant().tenantId} AND h.property_id = ${propertyId} AND h.action = 'MOVED_TO_BRANCH' AND l.b >= ${since}::date ORDER BY l.a DESC LIMIT 200`.execute(trx)).rows
      .map((b) => ({ id: b.id, kind: 'BRANCH' as const, reservationId: b.rid, confirmationNo: b.conf, guest: b.guest, from: b.from, to: b.to, where: `${b.d?.branch ?? ''} · ${b.d?.confirmationNo ?? ''}`, reason: b.reason ?? '', at: b.at, by: b.by }));
    const items = [...hotels, ...branches].sort((a, b) => b.from.localeCompare(a.from));
    const live = hotels.filter((w) => !w.undone); const cur = live[0]?.cost.currency;
    return { since, items, cost: cur ? fmt(live.filter((w) => w.cost.currency === cur).reduce((a, w) => a + Money.parse(w.cost.amount, cur as never).minor, 0n), cur) : null };
  }
}

@Controller('v1/properties/:propertyId')
export class OversoldController {
  constructor(@Inject(OversoldService) private readonly svc: OversoldService) {}
  @Get('oversold') @RequirePermission('reservation.view', P) list(@Param('propertyId', id()) p: string, @Query() q: unknown) { return this.svc.list(p, q); }
  @Get('oversold/night') @RequirePermission('reservation.view', P) detail(@Param('propertyId', id()) p: string, @Query() q: unknown) { return this.svc.detail(p, q); }
  /** To leave a night short on purpose is the decision of whoever may oversell. */
  @Post('oversold/accept') @RequirePermission('inventory.overbook', P) @HttpCode(200) accept(@Param('propertyId', id()) p: string, @Body() b: unknown) { return this.svc.accept(p, b); }
  @Post('reservations/:id/walk') @RequirePermission('reservation.cancel', P) @HttpCode(201) walk(@Param('propertyId', id()) p: string, @Param('id', id()) r: string, @Body() b: unknown) { return this.svc.walk(p, r, b); }
  @Patch('oversold/walks/:walkId') @RequirePermission('reservation.cancel', P) edit(@Param('propertyId', id()) p: string, @Param('walkId', id()) w: string, @Body() b: unknown) { return this.svc.edit(p, w, b); }
}
