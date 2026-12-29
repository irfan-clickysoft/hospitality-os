import { ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { FrontDeskService } from '../front-desk/front-desk.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { mediaUrl } from '../media/media.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { RatesService } from '../rates/rates.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { TaxService } from '../tax/tax.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GuestPricing } from './pricing.js';
import { requestNeeded } from './request-needed.js';
import { nightParts, nightTaxLines } from '../rates/package-split.js';
import { planPackageSnaps } from '../rates/packages.js';

type Trx = Transaction<DB>;
type Res = Selectable<DB['reservation']>; type Line = Selectable<DB['reservation_room']>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);

export const CHANGE_KINDS = ['CHANGE_DATES', 'ADD_ROOM', 'REMOVE_ROOM', 'CANCEL_BOOKING'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];
export const isChange = (kind: string): kind is ChangeKind => (CHANGE_KINDS as readonly string[]).includes(kind);
/** The reasons a guest can give for cancelling: the ones on the desk's own list that are the guest's to give. */
export const GUEST_CANCEL_CODES = ['PLANS_CHANGED', 'FOUND_ELSEWHERE', 'TRAVEL_DISRUPTION', 'ILLNESS_EMERGENCY', 'DUPLICATE', 'OTHER'] as const;

const Ask = z.discriminatedUnion('kind', [
  /** `roomIds`: only these rooms; without it, every room of the booking. A guest who has checked in can only move the departure later. */
  z.object({ kind: z.literal('CHANGE_DATES'), arrival: businessDate, departure: businessDate, roomIds: z.array(uuid).min(1).max(10).optional() }).strict(),
  z.object({ kind: z.literal('ADD_ROOM'), roomTypeId: uuid, adults: z.number().int().min(1).max(20), children: z.number().int().min(0).max(20).default(0) }).strict(),
  z.object({ kind: z.literal('REMOVE_ROOM'), roomId: uuid }).strict(),
  z.object({ kind: z.literal('CANCEL_BOOKING'), reason: z.enum(GUEST_CANCEL_CODES).default('PLANS_CHANGED') }).strict(),
]);
export type AskT = z.infer<typeof Ask>;
export const PreviewBody = z.object({ change: Ask }).strict();
/** `seen` is the price on the guest's screen when they pressed send: if it is no longer the price, they are shown the new one instead of being held to it. */
export const SendBody = z.object({ change: Ask, note: z.string().trim().max(500).optional(), seen: z.object({ total: z.string().max(40), fee: z.string().max(40).nullable() }).strict() }).strict();
export const RoomsQuery = z.object({ adults: z.coerce.number().int().min(1).max(20).default(2), children: z.coerce.number().int().min(0).max(20).default(0) });
export const ApplyBody = z.object({ acceptNewPrice: z.boolean().default(false), staffNote: z.string().trim().max(300).optional() }).strict();

type Amount = { amount: string; currency: string };
export interface Side { rooms: number; arrival: string | null; departure: string | null; nights: number; total: Amount; paid: Amount; balance: Amount }
export interface Figures { before: Side; after: Side; difference: Amount; fee: Amount | null; refund: Amount | null; anotherRoom: boolean }
interface Stored { ask: AskT; shown: Figures; askedAt: string; applied?: Figures }

class Undo { constructor(readonly result: Figures) {} }
/** Why a booking cannot be changed on the page, where there is a reason to give. */
export type Blocked = 'BOOKED_ELSEWHERE' | 'COMPANY' | 'GROUP' | 'CLOSED';

/**
 * Changes a guest makes to their own booking: other dates, one more room, one room fewer, or cancelling it.
 * The price a guest sees is not an estimate: the change is really made, by the same rules the front desk uses, on a transaction that is then undone. The guest sends it, and the front desk makes it in one press.
 */
@Injectable()
export class GuestChangesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FrontDeskService) private readonly desk: FrontDeskService, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(InventoryService) private readonly inv: InventoryService, @Inject(TaxService) private readonly tax: TaxService, @Inject(GuestPricing) private readonly pricing: GuestPricing,
    @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** What this booking's guest can change, for the page to offer. */
  can(r: Res, lines: Line[]) {
    const live = lines.filter((l) => l.status === 'OPTION' || l.status === 'CONFIRMED'), here = lines.filter((l) => l.status === 'CHECKED_IN');
    const none = { dates: false, stayLonger: false, addRoom: false, removeRoom: false, cancel: false };
    const blocked: Blocked | null = !live.length && !here.length ? 'CLOSED' : r.source.startsWith('OTA_') || r.source === 'TRAVEL_AGENT' || r.channel === 'OTA' || r.channel === 'AGENT' ? 'BOOKED_ELSEWHERE' : r.group_id ? 'GROUP' : r.company_id ? 'COMPANY' : null;
    if (blocked) return { ...none, blocked };
    const before = !here.length && !lines.some((l) => l.status === 'CHECKED_OUT');              // nobody has arrived yet
    return { dates: before, stayLonger: here.length > 0, addRoom: before && live.length < 10, removeRoom: before && live.length > 1, cancel: before, blocked: null };
  }

  private async load(trx: Trx, reservationId: string, lock = false) {
    let q = trx.selectFrom('reservation').selectAll().where('id', '=', reservationId); if (lock) q = q.forUpdate();
    const r = await q.executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute();
    return { r, lines };
  }

  /** The booking in figures: rooms, dates, and what it costs with tax, as the guest's page shows them. */
  private async side(trx: Trx, reservationId: string): Promise<Side> {
    const { r, lines } = await this.load(trx, reservationId);
    const live = lines.filter((l) => !['CANCELLED', 'NO_SHOW'].includes(l.status));
    const p = await this.pricing.money(trx, r, live);
    const arrival = live.map((l) => l.arrival).sort()[0] ?? null, departure = live.map((l) => l.departure).sort().slice(-1)[0] ?? null;
    return { rooms: live.length, arrival, departure, nights: arrival && departure ? Math.round((Date.parse(departure) - Date.parse(arrival)) / 86_400_000) : 0, total: fmt(p.total, r.currency), paid: fmt(p.paid, r.currency), balance: fmt(p.balance, r.currency) };
  }

  /** Makes the change with the hotel's own routines. `userId` is null when the price is only being worked out for the guest. */
  private async perform(trx: Trx, reservationId: string, ask: AskT, at: number, userId: string | null): Promise<{ fee: bigint; anotherRoom: boolean }> {
    const { r, lines } = await this.load(trx, reservationId, true);
    const can = this.can(r, lines); const pid = r.property_id;
    const no = () => fail(409, 'CHANGE_NOT_POSSIBLE', 'This booking can no longer be changed that way.');
    const live = lines.filter((l) => l.status === 'OPTION' || l.status === 'CONFIRMED');
    if (ask.kind === 'CANCEL_BOOKING') {
      if (!can.cancel) throw no();
      const x = await this.res.transition(trx, pid, reservationId, 'CANCEL', { reason: 'Cancelled by the guest on their booking page', code: ask.reason, initiator: 'GUEST', userId, at });
      return { fee: this.pricing.minor(x.penalty), anotherRoom: false };
    }
    if (ask.kind === 'REMOVE_ROOM') {
      if (!can.removeRoom) throw no();
      if (!live.some((l) => l.id === ask.roomId)) throw no();
      const x = await this.res.transition(trx, pid, reservationId, 'CANCEL', { reason: 'Room taken away by the guest on their booking page', code: 'PLANS_CHANGED', initiator: 'GUEST', lineIds: [ask.roomId], userId, at });
      return { fee: this.pricing.minor(x.penalty), anotherRoom: false };
    }
    if (ask.kind === 'ADD_ROOM') {
      if (!can.addRoom) throw no();
      await this.res.addRoomIn(trx, pid, reservationId, userId, { roomTypeId: ask.roomTypeId, adults: ask.adults, children: ask.children, reason: 'Room added by the guest on their booking page' });
      return { fee: 0n, anotherRoom: false };
    }
    if (!can.dates && !can.stayLonger) throw no();
    const here = lines.filter((l) => l.status === 'CHECKED_IN');
    const targets = (can.dates ? live : here).filter((l) => !ask.roomIds || ask.roomIds.includes(l.id));
    if (!targets.length || (ask.roomIds && targets.length !== ask.roomIds.length)) throw no();
    if (ask.departure <= ask.arrival) throw fail(422, 'VALIDATION_FAILED', 'The check-out date must be after the check-in date', { field: 'departure' });
    if (Date.parse(ask.departure) - Date.parse(ask.arrival) > 60 * 86_400_000) throw fail(422, 'STAY_TOO_LONG', 'For a stay of more than 60 nights, please contact the hotel.', { field: 'departure' });
    let anotherRoom = false, changed = 0;
    for (const l of targets) {
      if (can.stayLonger) {
        if (ask.departure <= l.departure) throw fail(422, 'ONLY_LATER', 'You can add nights here. To leave earlier, tell the front desk.', { field: 'departure' });
        const x = await this.desk.extendPlan(trx, pid, reservationId, l.id, ask.departure, true); const free = !x.cur || (x.roomFree && !x.blocked);
        const other = free ? null : (await this.desk.roomsToExtendInto(trx, pid, l.room_type_id, x.cur!.room_id, x.p.business_date, ask.departure))[0] ?? null;
        if (!free && !other) throw fail(409, 'NOT_AVAILABLE', 'We have no room free for those extra nights.');
        // staff choose the room themselves on the Extend screen; for the guest's price any room of the same kind will do
        if (!free && userId !== null) throw fail(409, 'ROOM_WANTED', 'This guest’s room is booked by someone else for the extra nights. Open the booking and extend the stay there: you choose the room they move to.');
        await this.desk.extendIn(trx, pid, reservationId, l.id, userId, { departure: ask.departure, keepPrice: true, allowNotReady: true, ...(other ? { roomId: other.id } : {}) });
        anotherRoom ||= !free; changed++;
      } else if (l.arrival !== ask.arrival || l.departure !== ask.departure) {
        await this.res.modifyIn(trx, pid, reservationId, l.id, userId, { arrival: ask.arrival, departure: ask.departure, keepRate: false, reason: 'Dates changed by the guest on their booking page', version: l.version }, { releaseRoom: true });
        changed++;
      }
    }
    if (!changed) throw fail(422, 'NO_CHANGE', 'These are the dates you already have.', { field: 'arrival' });
    return { fee: 0n, anotherRoom };
  }

  private async figures(trx: Trx, reservationId: string, ask: AskT, at: number, userId: string | null): Promise<Figures> {
    const { r } = await this.load(trx, reservationId, true);
    const before = await this.side(trx, reservationId);
    const { fee, anotherRoom } = await this.perform(trx, reservationId, ask, at, userId);
    const after = await this.side(trx, reservationId);
    const owed = this.pricing.minor(after.balance);
    return { before, after, difference: fmt(this.pricing.minor(after.total) - this.pricing.minor(before.total), r.currency), fee: fee > 0n ? fmt(fee, r.currency) : null, refund: owed < 0n ? fmt(-owed, r.currency) : null, anotherRoom };
  }

  /** What the change would cost, worked out by making it and then undoing it. Nothing is kept. */
  async preview(reservationId: string, ask: AskT, at = this.clock.now()): Promise<Figures> {
    try { await this.tdb.tx(async (trx) => { throw new Undo(await this.figures(trx, reservationId, ask, at, null)); }); }
    catch (e) { if (e instanceof Undo) return e.result; throw forGuest(e); }
    throw new Error('unreachable');
  }

  /** The kinds of room that can be added for the booking's dates: only those with a room free, each with its price for the stay, tax included. */
  async roomsToAdd(reservationId: string, q: z.infer<typeof RoomsQuery>) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const { r, lines } = await this.load(trx, reservationId);
      if (!this.can(r, lines).addRoom) throw fail(409, 'CHANGE_NOT_POSSIBLE', 'This booking can no longer be changed that way.');
      const live = lines.filter((l) => l.status === 'OPTION' || l.status === 'CONFIRMED');
      const arrival = live.map((l) => l.arrival).sort()[0]!, departure = live.map((l) => l.departure).sort().slice(-1)[0]!; const plans = [...new Set(live.map((l) => l.rate_plan_id))];
      const types = await trx.selectFrom('room_type').selectAll().where('property_id', '=', r.property_id).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
      const [avail, media] = await Promise.all([this.inv.getAvailability(trx, r.property_id, arrival, departure),
        types.length ? trx.selectFrom('room_type_media').select(['room_type_id', 'file_name']).where('room_type_id', 'in', types.map((t) => t.id)).where('kind', '=', 'IMAGE').orderBy('sort_order').orderBy('created_at').execute() : []]);
      const nights = Math.round((Date.parse(departure) - Date.parse(arrival)) / 86_400_000);
      const today = (await trx.selectFrom('property').select('business_date').where('id', '=', r.property_id).executeTakeFirstOrThrow()).business_date;
      const snaps = await planPackageSnaps(trx, plans, today);           // a room added gets what its rate includes today (D1)
      const items = [];
      for (const t of types) {
        const days = avail.find((a) => a.roomTypeId === t.id)?.nights ?? [];
        if (days.length !== nights || days.some((n) => n.available < 1)) continue;
        for (const planId of plans) {
          const { quote } = await this.rates.priceOne(trx, r.property_id, planId, { roomTypeId: t.id, arrival, departure, adults: q.adults, children: q.children, extraBeds: 0, channel: r.channel, residency: r.residency, companyId: null, guestId: r.guest_id });
          if (!quote.sellable) continue;
          let total = 0n;
          for (const n of quote.nights) { const nt = { roomMinor: n.roomMinor, extrasMinor: n.totalMinor - n.roomMinor, discountMinor: 0n };
            total += n.totalMinor + (await this.tax.previewIn(trx, r.property_id, { date: n.date, residency: r.residency, reservationId: r.id, lines: nightTaxLines(nightParts(snaps.get(planId), { adults: q.adults, children: q.children, arrival }, { date: n.date, ...nt }), nt) })).taxMinor; }
          const photo = media.find((m) => m.room_type_id === t.id);
          items.push({ id: t.id, name: t.name, description: t.description, bedConfig: t.bed_config, sizeSqm: t.size_sqm, maxOccupancy: t.max_occupancy, photo: photo ? mediaUrl(tenantId, photo.file_name, '') : null, total: fmt(total, r.currency) });
          break;
        }
      }
      return { arrival, departure, nights, items };
    });
  }

  /** The guest sends the change. The price is worked out again: if it is not what was on their screen, they are shown the new one first. */
  async send(reservationId: string, i: z.infer<typeof SendBody>, limit: (trx: Trx) => Promise<void>) {
    const at = this.clock.now(); const now = await this.preview(reservationId, i.change, at);
    if (now.after.total.amount !== i.seen.total || (now.fee?.amount ?? null) !== i.seen.fee) throw fail(409, 'PRICE_CHANGED', 'The price has changed since you looked. Please check it again.', { figures: now });
    return this.tdb.tx(async (trx) => {
      const { r } = await this.load(trx, reservationId, true);
      await limit(trx);
      const { business_date } = await trx.selectFrom('property').select('business_date').where('id', '=', r.property_id).executeTakeFirstOrThrow();
      // an earlier change whose moment has passed (every room has arrived since) must not stand in the way of a new one
      await sql`UPDATE guest_request q SET status = 'WITHDRAWN', handled_at = now() FROM reservation r WHERE q.tenant_id = ${currentTenant().tenantId} AND r.tenant_id = q.tenant_id AND r.id = q.reservation_id AND q.reservation_id = ${reservationId} AND q.change IS NOT NULL
        AND q.status IN ('NEW','ACKNOWLEDGED') AND NOT ${requestNeeded(business_date)}`.execute(trx);
      if (await trx.selectFrom('guest_request').select('id').where('reservation_id', '=', reservationId).where('change', 'is not', null).where('status', 'in', ['NEW', 'ACKNOWLEDGED']).executeTakeFirst())
        throw new ConflictException({ code: 'CHANGE_WAITING', message: 'The hotel is already looking at a change you sent. Take it back first if you want something else.' });
      const stored: Stored = { ask: i.change, shown: now, askedAt: new Date(at).toISOString() };
      const row = await trx.insertInto('guest_request').values({ tenant_id: currentTenant().tenantId, property_id: r.property_id, reservation_id: reservationId, kind: i.change.kind, needed_on: null, needed_time: null, flight_no: null, passengers: null, note: i.note || null, change: JSON.stringify(stored) }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest_request.create', resourceType: 'reservation', resourceId: reservationId, propertyId: r.property_id, after: { requestId: row.id, kind: i.change.kind, total: now.after.total.amount, fee: now.fee?.amount ?? null } });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: reservationId, eventType: 'GuestRequestCreated', propertyId: r.property_id, payload: { requestId: row.id, kind: i.change.kind, confirmationNo: r.confirmation_no } });
      return { id: row.id };
    });
  }

  /** The guest takes a change back, as long as the hotel has not answered it. */
  async withdraw(reservationId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const { r } = await this.load(trx, reservationId, true);
      const q = await trx.selectFrom('guest_request').select(['id', 'kind', 'status', 'change']).where('id', '=', id).where('reservation_id', '=', reservationId).forUpdate().executeTakeFirst();
      if (!q || !q.change) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Request not found' });
      if (q.status !== 'NEW' && q.status !== 'ACKNOWLEDGED') throw new ConflictException({ code: 'ALREADY_ANSWERED', message: 'The hotel has already answered this.' });
      await trx.updateTable('guest_request').set({ status: 'WITHDRAWN', handled_at: new Date() as never }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'guest_request.withdraw', resourceType: 'reservation', resourceId: reservationId, propertyId: r.property_id, before: { status: q.status }, after: { requestId: id, kind: q.kind } });
      return { id, status: 'WITHDRAWN' as const };
    });
  }

  // ───────── staff ─────────
  /**
   * The desk makes the change the guest asked for. A cancellation is judged by the moment the guest sent it. If the price is no longer the one the guest was shown,
   * nothing is changed until the desk says the new price is right.
   */
  async apply(propertyId: string, requestId: string, userId: string, i: z.infer<typeof ApplyBody>) {
    const kind = await this.tdb.tx(async (trx) => (await trx.selectFrom('guest_request').select('kind').where('id', '=', requestId).where('property_id', '=', propertyId).executeTakeFirst())?.kind);
    if (kind === 'CANCEL_BOOKING' || kind === 'REMOVE_ROOM') await this.res.requirePermission(userId, 'reservation.cancel', propertyId);
    return this.tdb.tx(async (trx) => {
      const q = await trx.selectFrom('guest_request').selectAll().where('id', '=', requestId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!q || !q.change) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Request not found' });
      if (q.status !== 'NEW' && q.status !== 'ACKNOWLEDGED') throw new ConflictException({ code: 'ALREADY_ANSWERED', message: q.status === 'WITHDRAWN' ? 'The guest has taken this back.' : 'This has already been answered.' });
      const s = q.change as Stored;
      const now = await this.figures(trx, q.reservation_id, s.ask, Date.parse(s.askedAt), userId);
      if (!i.acceptNewPrice && (now.after.total.amount !== s.shown.after.total.amount || (now.fee?.amount ?? null) !== (s.shown.fee?.amount ?? null)))
        throw fail(409, 'PRICE_CHANGED', 'The price is no longer the one the guest was shown.', { shown: s.shown, figures: now });
      await trx.updateTable('guest_request').set({ status: 'DONE', staff_note: i.staffNote || q.staff_note, handled_by: userId, handled_at: new Date() as never, change: JSON.stringify({ ...s, applied: now } satisfies Stored) }).where('id', '=', requestId).execute();
      await this.audit.record(trx, { action: 'guest_request.apply', resourceType: 'reservation', resourceId: q.reservation_id, propertyId, before: { total: now.before.total.amount }, after: { requestId, kind: q.kind, total: now.after.total.amount, fee: now.fee?.amount ?? null } });
      return { id: requestId, status: 'DONE' as const, figures: now, reservationId: q.reservation_id };
    });
  }
}

/** What the guest is told when a change cannot be made. The staff wording can name rooms or another booking, so it never travels as it is. */
function forGuest(e: unknown): unknown {
  if (!(e instanceof HttpException)) return e;
  const b = e.getResponse() as { code?: string; reasons?: Array<{ code: string; message: string }> };
  const why = b.reasons?.find((x) => ['MIN_LOS', 'MAX_LOS', 'OCCUPANCY_EXCEEDED'].includes(x.code));
  if (why) return fail(409, why.code, why.message);
  if (['AVAILABILITY_CHANGED', 'NOT_SELLABLE', 'DATES_OUTSIDE_INVENTORY', 'ROOM_NOT_FREE', 'ROOM_NOT_FREE_FOR_EXTENSION', 'ROOM_NOT_FREE_FOR_NEW_DATES', 'ROOM_NOT_READY', 'NO_SEASON', 'NO_RATE'].includes(b.code ?? '')) return fail(409, 'NOT_AVAILABLE', 'We have no room free for that. Try other dates, or ask us and we will help.');
  if (['CHANGE_NOT_POSSIBLE', 'VALIDATION_FAILED', 'STAY_TOO_LONG', 'ONLY_LATER', 'NOT_AVAILABLE', 'NO_CHANGE', 'DATE_IN_PAST', 'TOO_MANY_ROOMS'].includes(b.code ?? '')) return e;
  return e.getStatus() >= 500 ? e : fail(409, 'CHANGE_NOT_POSSIBLE', 'We cannot make this change here. Please contact the hotel.');
}
