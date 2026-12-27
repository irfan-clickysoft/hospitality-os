import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays, civilDateIn, diffDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { chargeNight } from '../rates/extras-plan.js';
import { money } from '../rates/schemas.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { TaxService } from '../tax/tax.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D3, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): offers to guests.
 * A branch keeps a list of offers: an upgrade to a better room type for a price a night (22.07, 24.03, 09.17), a late check-out until a time, or an extra
 * from its list (a pick-up, breakfast, a cake) at an offer price (22.08, 24.06, 24.08), each for stays on some dates, from some days before arrival, with
 * a limit a day. The guest sees the ones that fit their booking on their booking page before they arrive and during the stay (24.01, 01.06); the desk
 * sees them at check-in (24.02). Taking one changes the booking (an upgrade moves it to the better room type and keeps its price, with the upgrade a
 * night on top) or books the extra, through the extras and fixed charges of D1 slice 2; nothing is paid online here. Each offer shown and taken is
 * kept, for a report of offers made, taken and what they brought in (24.09).
 */
type Trx = Transaction<DB>;
type Kind = 'UPGRADE' | 'LATE_CHECKOUT' | 'EXTRA';
type Channel = 'GUEST_PAGE' | 'DESK';
type OfferRow = Selectable<DB['offer']>;
type Line = Selectable<DB['reservation_room']>;
type Booking = Selectable<DB['reservation']>;
type Prop = { id: string; business_date: string; timezone: string; currency: string; check_out_time: string };
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 14:00');
const fmt = (m: bigint, cur: string) => ({ amount: Money.ofMinor(m, cur).toDecimalString(), currency: cur });
const hm = (t: string | null) => (t ? String(t).slice(0, 5) : null);

const Fields = {
  name: z.string().trim().min(2).max(80), description: z.string().trim().max(300).nullish(),
  addonId: uuid.nullish(), toRoomTypeId: uuid.nullish(), fromRoomTypeIds: z.array(uuid).max(20).optional(), untilTime: time.nullish(), price: money,
  validFrom: businessDate.nullish(), validTo: businessDate.nullish(), daysBefore: z.number().int().min(0).max(90).optional(), dailyLimit: z.number().int().min(1).max(100).nullish(),
};
export const CreateOffer = z.object({ kind: z.enum(['UPGRADE', 'LATE_CHECKOUT', 'EXTRA']), ...Fields }).strict();
export const UpdateOffer = z.object({ ...Object.fromEntries(Object.entries(Fields).map(([k, v]) => [k, v.optional()])) as { [K in keyof typeof Fields]: z.ZodOptional<(typeof Fields)[K]> },
  status: z.enum(['ACTIVE', 'INACTIVE']).optional(), version: z.number().int() }).strict();
export const OfferReport = z.object({ from: businessDate.optional(), to: businessDate.optional() }).strict();

/** One offer for one room of a booking: whether it can be taken now, what it comes to, and whether it was taken already. */
export interface Fit { offer: OfferRow; line: Line; day: string; nights: number; amountMinor: bigint; taken: boolean; open: boolean; why: string | null; roomType: { name: string; description: string | null } | null }

@Injectable()
export class OffersService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(InventoryService) private readonly inv: InventoryService, @Inject(TaxService) private readonly tax: TaxService) {}

  private async prop(trx: Trx, id: string): Promise<Prop> {
    const p = await trx.selectFrom('property').select(['id', 'business_date', 'timezone', 'currency', 'check_out_time']).where('id', '=', id).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return { ...p, business_date: String(p.business_date), check_out_time: String(p.check_out_time) };
  }
  private view(o: OfferRow, cur: string, names: Map<string, string>) {
    return { id: o.id, kind: o.kind, name: o.name, description: o.description, addonId: o.addon_id, addon: o.addon_id ? names.get(o.addon_id) ?? null : null, toRoomTypeId: o.to_room_type_id,
      toRoomType: o.to_room_type_id ? names.get(o.to_room_type_id) ?? null : null, fromRoomTypeIds: o.from_room_type_ids, fromRoomTypes: o.from_room_type_ids.map((x) => names.get(x) ?? x), untilTime: hm(o.until_time),
      price: Money.ofMinor(BigInt(o.price_minor), cur).toDecimalString(), validFrom: o.valid_from ? String(o.valid_from) : null, validTo: o.valid_to ? String(o.valid_to) : null, daysBefore: o.days_before,
      dailyLimit: o.daily_limit, status: o.status, version: o.version };
  }

  // ───────────── the list of offers ─────────────
  async list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const [offers, types, addons] = await Promise.all([
        trx.selectFrom('offer').selectAll().where('property_id', '=', propertyId).orderBy('status').orderBy('kind').orderBy('name').execute(),
        trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
        trx.selectFrom('addon').select(['id', 'name', 'price_minor', 'status']).where('property_id', '=', propertyId).orderBy('name').execute(),
      ]);
      const names = new Map<string, string>([...types.map((t) => [t.id, t.name] as const), ...addons.map((a) => [a.id, a.name] as const)]);
      return { items: offers.map((o) => this.view(o, p.currency, names)), roomTypes: types, addons: addons.map((a) => ({ id: a.id, name: a.name, price: Money.ofMinor(BigInt(a.price_minor), p.currency).toDecimalString(), status: a.status })) };
    });
  }
  /** What an offer must have for its kind, against the branch's own room types and extras. */
  private async check(trx: Trx, propertyId: string, o: { kind: Kind; addon_id: string | null; to_room_type_id: string | null; from_room_type_ids: string[]; until_time: string | null; valid_from: string | null; valid_to: string | null }, outTime: string) {
    if (o.kind === 'UPGRADE') {
      if (!o.to_room_type_id) throw fail(422, 'VALIDATION_FAILED', 'Choose the room type the guest moves up to', { field: 'toRoomTypeId' });
      if (!o.from_room_type_ids.length) throw fail(422, 'VALIDATION_FAILED', 'Choose the room types it is offered from', { field: 'fromRoomTypeIds' });
      if (o.from_room_type_ids.includes(o.to_room_type_id)) throw fail(422, 'VALIDATION_FAILED', 'A room type cannot be upgraded to itself', { field: 'fromRoomTypeIds' });
      const ids = [o.to_room_type_id, ...o.from_room_type_ids];
      const found = await trx.selectFrom('room_type').select('id').where('property_id', '=', propertyId).where('id', 'in', ids).execute();
      if (found.length !== new Set(ids).size) throw fail(422, 'VALIDATION_FAILED', 'Those room types are not all this branch’s', { field: 'toRoomTypeId' });
    } else {
      if (!o.addon_id) throw fail(422, 'VALIDATION_FAILED', 'Choose the extra from the list that it posts as', { field: 'addonId' });
      const a = await trx.selectFrom('addon').select('id').where('id', '=', o.addon_id).where('property_id', '=', propertyId).executeTakeFirst();
      if (!a) throw fail(422, 'VALIDATION_FAILED', 'That extra is not one of this branch’s', { field: 'addonId' });
      if (o.kind === 'LATE_CHECKOUT' && !o.until_time) throw fail(422, 'VALIDATION_FAILED', 'Give the time the guest may stay until', { field: 'untilTime' });
      if (o.kind === 'LATE_CHECKOUT' && o.until_time! <= outTime) throw fail(422, 'VALIDATION_FAILED', `A late check-out is after the check-out time (${outTime})`, { field: 'untilTime' });
    }
    if (o.valid_from && o.valid_to && o.valid_to < o.valid_from) throw fail(422, 'VALIDATION_FAILED', 'The last date is before the first', { field: 'validTo' });
  }
  async create(propertyId: string, body: unknown) {
    const i = parse(CreateOffer, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const row = { kind: i.kind, addon_id: i.kind === 'UPGRADE' ? null : i.addonId ?? null, to_room_type_id: i.kind === 'UPGRADE' ? i.toRoomTypeId ?? null : null, from_room_type_ids: i.kind === 'UPGRADE' ? [...new Set(i.fromRoomTypeIds ?? [])] : [],
        until_time: i.kind === 'LATE_CHECKOUT' ? i.untilTime ?? null : null, valid_from: i.validFrom ?? null, valid_to: i.validTo ?? null };
      await this.check(trx, propertyId, row, hm(p.check_out_time)!);
      const price = Money.parse(i.price, p.currency).minor;
      if (price <= 0n) throw fail(422, 'VALIDATION_FAILED', 'An offer needs a price', { field: 'price' });
      const o = await trx.insertInto('offer').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...row, name: i.name, description: i.description || null, price_minor: price.toString(),
        days_before: i.daysBefore ?? 14, daily_limit: i.dailyLimit ?? null, created_by: currentTenant().actorId! }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'offer.create', resourceType: 'offer', resourceId: o.id, propertyId, after: { kind: o.kind, name: o.name, price: i.price } });
      return this.view(o, p.currency, new Map());
    });
  }
  async update(propertyId: string, id: string, body: unknown) {
    const i = parse(UpdateOffer, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const o = await trx.selectFrom('offer').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!o) throw fail(404, 'NOT_FOUND', 'Offer not found');
      if (o.version !== i.version) throw fail(409, 'STALE', 'Someone changed this offer meanwhile. Open it again.');
      const has = (k: keyof typeof i) => Object.prototype.hasOwnProperty.call(i, k);
      const row = { kind: o.kind, addon_id: has('addonId') && o.kind !== 'UPGRADE' ? i.addonId ?? null : o.addon_id, to_room_type_id: has('toRoomTypeId') && o.kind === 'UPGRADE' ? i.toRoomTypeId ?? null : o.to_room_type_id,
        from_room_type_ids: has('fromRoomTypeIds') && o.kind === 'UPGRADE' ? [...new Set(i.fromRoomTypeIds ?? [])] : o.from_room_type_ids, until_time: has('untilTime') && o.kind === 'LATE_CHECKOUT' ? i.untilTime ?? null : hm(o.until_time),
        valid_from: has('validFrom') ? i.validFrom ?? null : o.valid_from ? String(o.valid_from) : null, valid_to: has('validTo') ? i.validTo ?? null : o.valid_to ? String(o.valid_to) : null };
      await this.check(trx, propertyId, row, hm(p.check_out_time)!);
      const price = i.price !== undefined ? Money.parse(i.price, p.currency).minor : BigInt(o.price_minor);
      if (price <= 0n) throw fail(422, 'VALIDATION_FAILED', 'An offer needs a price', { field: 'price' });
      const next = await trx.updateTable('offer').set({ ...row, name: i.name ?? o.name, description: has('description') ? i.description || null : o.description, price_minor: price.toString(),
        days_before: i.daysBefore ?? o.days_before, daily_limit: has('dailyLimit') ? i.dailyLimit ?? null : o.daily_limit, status: i.status ?? o.status, version: o.version + 1, updated_at: new Date() })
        .where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'offer.update', resourceType: 'offer', resourceId: id, propertyId, before: { name: o.name, price: o.price_minor, status: o.status }, after: { name: next.name, price: next.price_minor, status: next.status } });
      return this.view(next, p.currency, new Map());
    });
  }

  // ───────────── which offers fit a booking ─────────────
  /**
   * Every active offer that fits a room of this booking, and the ones taken already. `open` says whether it can be taken now and `why` what stops it.
   * On the booking page: before arrival from the offer's days before, and during the stay (a late check-out, an extra); an upgrade only before check-in.
   */
  async fits(trx: Trx, p: Prop, r: Booking, lines: Line[], channel: Channel): Promise<Fit[]> {
    const live = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'CHECKED_IN');
    if (!live.length) return [];
    const offers = await trx.selectFrom('offer').selectAll().where('property_id', '=', r.property_id).where('status', '=', 'ACTIVE').orderBy('kind').orderBy('price_minor').execute();
    const taken = await trx.selectFrom('offer_event').select(['offer_id', 'reservation_room_id', 'amount_minor', 'quantity', 'service_date']).where('reservation_id', '=', r.id).where('kind', '=', 'TAKEN').execute();
    const takenOffers = taken.length ? await trx.selectFrom('offer').selectAll().where('id', 'in', [...new Set(taken.map((t) => t.offer_id))]).execute() : [];
    const all = [...offers, ...takenOffers.filter((o) => !offers.some((x) => x.id === o.id))];
    if (!all.length) return [];
    const types = new Map((await trx.selectFrom('room_type').select(['id', 'name', 'description', 'max_adults', 'max_occupancy']).where('property_id', '=', r.property_id).execute()).map((t) => [t.id, t]));
    const addons = new Map((await trx.selectFrom('addon').select(['id', 'status']).where('property_id', '=', r.property_id).execute()).map((a) => [a.id, a.status]));
    const bd = p.business_date; const today = civilDateIn(p.timezone, this.clock.now());
    const nowHm = new Intl.DateTimeFormat('en-GB', { timeZone: p.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(this.clock.now()));
    const out: Fit[] = [];
    for (const o of all) for (const l of live) {
      const done = taken.find((t) => t.offer_id === o.id && t.reservation_room_id === l.id);
      const arrival = String(l.arrival), departure = String(l.departure);
      const roomType = o.to_room_type_id ? { name: types.get(o.to_room_type_id)?.name ?? '', description: types.get(o.to_room_type_id)?.description ?? null } : null;
      if (done) { out.push({ offer: o, line: l, day: String(done.service_date), nights: done.quantity, amountMinor: BigInt(done.amount_minor), taken: true, open: false, why: null, roomType }); continue; }
      if (o.status !== 'ACTIVE') continue;
      if (o.kind === 'UPGRADE' && (l.status !== 'CONFIRMED' || !o.from_room_type_ids.includes(l.room_type_id))) continue;
      if (o.kind === 'LATE_CHECKOUT' && l.late_until) continue;
      const day = o.kind === 'UPGRADE' ? arrival : o.kind === 'LATE_CHECKOUT' ? departure : (bd > arrival ? bd : arrival);
      if (day > departure || (o.kind === 'UPGRADE' && arrival < bd)) continue;
      if ((o.valid_from && day < String(o.valid_from)) || (o.valid_to && day > String(o.valid_to))) continue;
      if (channel === 'GUEST_PAGE' && l.status === 'CONFIRMED' && bd < addDays(arrival, -o.days_before)) continue;       // not yet: shown from its days before arrival
      if (o.kind === 'LATE_CHECKOUT' && today === departure && nowHm >= hm(o.until_time)!) continue;                   // too late for it today
      if (o.kind === 'LATE_CHECKOUT' && today > departure) continue;
      if (o.addon_id && addons.get(o.addon_id) !== 'ACTIVE') continue;
      const nights = o.kind === 'UPGRADE' ? diffDays(departure, arrival) : 1;
      const amountMinor = BigInt(o.price_minor) * BigInt(nights);
      let why: string | null = null;
      if (o.kind === 'UPGRADE') {
        const t = types.get(o.to_room_type_id!);
        if (!t || t.max_adults < l.adults || t.max_occupancy < l.adults + l.children) continue;                         // the party does not fit that room
        const free = (await this.inv.getAvailability(trx, r.property_id, arrival, departure)).find((x) => x.roomTypeId === o.to_room_type_id);
        if (!free || free.nights.length < nights || free.nights.some((n) => n.sellable - n.blocked - n.reserved - n.held < 1)) why = 'SOLD_OUT';
      }
      if (!why && o.daily_limit) {
        const n = await trx.selectFrom('offer_event').select(sql<number>`count(*)::int`.as('n')).where('offer_id', '=', o.id).where('kind', '=', 'TAKEN').where('service_date', '=', day).executeTakeFirstOrThrow();
        if (n.n >= o.daily_limit) why = 'SOLD_OUT';
      }
      out.push({ offer: o, line: l, day, nights, amountMinor, taken: false, open: !why, why, roomType });
    }
    return out;
  }

  /** An offer as the guest or the desk sees it: what it is, what it comes to with tax, and whether it is taken. */
  private async show(trx: Trx, p: Prop, r: Booking, f: Fit) {
    const code = f.offer.kind === 'UPGRADE' ? 'ROOM' : (await trx.selectFrom('addon').select('txn_code').where('id', '=', f.offer.addon_id!).executeTakeFirst())?.txn_code ?? 'MISC';
    const tax = await this.tax.previewIn(trx, p.id, { date: f.day, residency: r.residency, reservationId: r.id, lines: [{ txnCode: code, netMinor: f.amountMinor }] });
    return { id: f.offer.id, lineId: f.line.id, kind: f.offer.kind, name: f.offer.name, description: f.offer.description, price: fmt(BigInt(f.offer.price_minor), r.currency), per: f.offer.kind === 'UPGRADE' ? 'NIGHT' as const : 'STAY' as const,
      nights: f.nights, total: fmt(f.amountMinor + tax.taxMinor, r.currency), withTax: tax.taxMinor > 0n, day: f.day, untilTime: hm(f.offer.until_time), roomType: f.roomType, taken: f.taken, open: f.open, why: f.why };
  }
  /** Each offer shown on a booking is counted once a booking and a channel, on the business date it was first shown. */
  private async shown(trx: Trx, p: Prop, r: Booking, fits: Fit[], channel: Channel) {
    const ids = [...new Set(fits.filter((f) => !f.taken).map((f) => f.offer.id))];
    if (!ids.length) return;
    await sql`INSERT INTO offer_event (tenant_id, property_id, offer_id, reservation_id, kind, channel, business_date, created_by)
      SELECT ${currentTenant().tenantId}, ${r.property_id}, x, ${r.id}, 'SHOWN', ${channel}, ${p.business_date}::date, ${currentTenant().actorId ?? null} FROM unnest(${ids}::uuid[]) AS x
      ON CONFLICT (tenant_id, offer_id, reservation_id, channel) WHERE kind = 'SHOWN' DO NOTHING`.execute(trx);
  }

  /** For the booking page: offers for a booking of one room that the guest pays themselves. Showing them is counted, once a booking. */
  async forGuest(trx: Trx, r: Booking, lines: Line[]) {
    const live = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'CHECKED_IN');
    if (live.length !== 1 || r.company_id) return null;
    const p = await this.prop(trx, r.property_id);
    const fits = (await this.fits(trx, p, r, lines, 'GUEST_PAGE')).filter((f) => f.taken || f.open);
    if (!fits.length) return null;
    await this.shown(trx, p, r, fits, 'GUEST_PAGE');
    return { items: await Promise.all(fits.map((f) => this.show(trx, p, r, f))) };
  }
  /** For the desk: the offers that fit this room. Counted as offered to the guest only when shown at check-in, not each time the booking is opened. */
  async forDesk(propertyId: string, reservationId: string, lineId: string, atCheckIn = false) {
    return this.tdb.tx(async (trx) => {
      const { r, lines, p } = await this.load(trx, propertyId, reservationId);
      if (!lines.some((l) => l.id === lineId)) throw fail(404, 'NOT_FOUND', 'Room line not found on this reservation');
      const fits = (await this.fits(trx, p, r, lines, 'DESK')).filter((f) => f.line.id === lineId);
      if (atCheckIn) await this.shown(trx, p, r, fits, 'DESK');
      return { items: await Promise.all(fits.map((f) => this.show(trx, p, r, f))) };
    });
  }
  private async load(trx: Trx, propertyId: string | null, reservationId: string) {
    let q = trx.selectFrom('reservation').selectAll().where('id', '=', reservationId);
    if (propertyId) q = q.where('property_id', '=', propertyId);
    const r = await q.forUpdate().executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Reservation not found');
    const lines = await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute();
    return { r, lines, p: await this.prop(trx, r.property_id) };
  }

  // ───────────── taking an offer ─────────────
  /** The guest takes an offer on their booking page. */
  async takeAsGuest(reservationId: string, offerId: string) {
    return this.tdb.tx(async (trx) => {
      const { r, lines, p } = await this.load(trx, null, reservationId);
      const live = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'CHECKED_IN');
      if (live.length !== 1 || r.company_id) throw fail(409, 'SEE_DESK', 'Please ask the front desk for this.');
      const f = (await this.fits(trx, p, r, lines, 'GUEST_PAGE')).find((x) => x.offer.id === offerId);
      const done = await this.take(trx, p, r, f, 'GUEST_PAGE', null);
      return { taken: done, offers: await this.forGuest(trx, (await trx.selectFrom('reservation').selectAll().where('id', '=', r.id).executeTakeFirstOrThrow()),
        await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', r.id).orderBy('line_no').execute()) };
    });
  }
  /** The desk takes an offer for the guest, at check-in or on the booking. */
  async takeAtDesk(propertyId: string, reservationId: string, lineId: string, offerId: string) {
    return this.tdb.tx(async (trx) => {
      const { r, lines, p } = await this.load(trx, propertyId, reservationId);
      const f = (await this.fits(trx, p, r, lines, 'DESK')).find((x) => x.offer.id === offerId && x.line.id === lineId);
      return { taken: await this.take(trx, p, r, f, 'DESK', currentTenant().actorId!) };
    });
  }

  private async take(trx: Trx, p: Prop, r: Booking, f: Fit | undefined, channel: Channel, userId: string | null) {
    if (!f) throw fail(409, 'OFFER_GONE', 'This offer is no longer available for this booking.');
    if (f.taken) throw fail(409, 'OFFER_TAKEN', 'This offer is on the booking already.');
    if (!f.open) throw fail(409, 'OFFER_GONE', 'This offer is no longer available for this booking.', { why: f.why });
    const o = f.offer; const l = f.line; const tenant = currentTenant().tenantId;
    await this.shown(trx, p, r, [f], channel);                                                // taken where it was seen: counted as shown too
    const arrival = String(l.arrival), departure = String(l.departure);
    let stayExtraId: string | null = null; let fixedId: string | null = null;
    if (o.kind === 'UPGRADE') {
      // the booking moves to the better room type and keeps the price agreed for it; the upgrade is a charge each night on top
      await this.res.modifyIn(trx, p.id, r.id, l.id, userId, { roomTypeId: o.to_room_type_id!, keepRate: true, reason: `Upgrade offer: ${o.name}`.slice(0, 300), version: l.version }, { releaseRoom: true });
      const fc = await trx.insertInto('fixed_charge').values({ tenant_id: tenant, property_id: p.id, reservation_id: r.id, reservation_room_id: l.id, txn_code: 'ROOM', description: `Upgrade: ${f.roomType?.name ?? o.name}`.slice(0, 120),
        amount_minor: o.price_minor, quantity: 1, frequency: 'NIGHTLY', start_date: arrival, end_date: null, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      fixedId = fc.id;
    } else {
      const a = await trx.selectFrom('addon').selectAll().where('id', '=', o.addon_id!).executeTakeFirstOrThrow();
      const late = o.kind === 'LATE_CHECKOUT';
      const x = await trx.insertInto('stay_extra').values({ tenant_id: tenant, property_id: p.id, reservation_id: r.id, reservation_room_id: l.id, addon_id: a.id, name: (late ? `${o.name}` : a.name).slice(0, 80), kind: a.kind,
        quantity: 1, service_date: f.day, service_time: late ? o.until_time : null, details: JSON.stringify({ note: `Offer: ${o.name}`.slice(0, 200) }), created_by: userId }).returning('id').executeTakeFirstOrThrow();
      stayExtraId = x.id;
      const fc = await trx.insertInto('fixed_charge').values({ tenant_id: tenant, property_id: p.id, reservation_id: r.id, reservation_room_id: l.id, txn_code: a.txn_code, description: (late ? o.name : a.name).slice(0, 120),
        amount_minor: o.price_minor, quantity: 1, frequency: 'ONCE', start_date: chargeNight(f.day, arrival, departure), end_date: null, created_by: userId, stay_extra_id: x.id }).returning('id').executeTakeFirstOrThrow();
      fixedId = fc.id;
      if (late) await trx.updateTable('reservation_room').set({ late_until: o.until_time }).where('id', '=', l.id).execute();   // the late check-out fee starts from then
    }
    await trx.insertInto('offer_event').values({ tenant_id: tenant, property_id: p.id, offer_id: o.id, reservation_id: r.id, reservation_room_id: l.id, kind: 'TAKEN', channel, service_date: f.day, quantity: f.nights,
      amount_minor: f.amountMinor.toString(), stay_extra_id: stayExtraId, fixed_charge_id: fixedId, business_date: p.business_date, created_by: userId }).execute();
    if (channel === 'GUEST_PAGE') {                                                           // the desk hears of it: an upgrade needs a room of the new type
      const due = l.status === 'CHECKED_IN' ? p.business_date : arrival > p.business_date ? arrival : p.business_date;
      await trx.insertInto('trace').values({ tenant_id: tenant, property_id: p.id, reservation_id: r.id, department: 'FRONT_DESK', due_date: due, created_by: null,
        message: `Taken on their booking page: ${o.name}${o.kind === 'UPGRADE' ? ' (give a room of the new type)' : o.kind === 'LATE_CHECKOUT' ? ` (until ${hm(o.until_time)})` : ''}`.slice(0, 300) }).execute();
    }
    await this.audit.record(trx, { action: 'offer.take', resourceType: 'reservation', resourceId: r.id, propertyId: p.id, after: { offerId: o.id, kind: o.kind, name: o.name, channel, amount: f.amountMinor.toString(), lineId: l.id } });
    return { offerId: o.id, kind: o.kind, name: o.name, amount: fmt(f.amountMinor, r.currency) };
  }

  // ───────────── how offers did ─────────────
  /** Offers made (bookings shown each), offers taken and what they brought in before tax, for offers shown or taken between two business dates. A taken offer on a booking cancelled since, or an extra cancelled, brings nothing in. */
  async report(propertyId: string, query: unknown) {
    const q = parse(OfferReport, query);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const to = q.to ?? p.business_date; const from = q.from ?? addDays(to, -29);
      if (from > to) throw fail(422, 'VALIDATION_FAILED', 'The first date is after the last', { field: 'from' });
      const rows = (await sql<{ offer_id: string; name: string; kind: Kind; status: string; shown: number; taken: number; kept: number; revenue: string }>`
        SELECT o.id AS offer_id, o.name, o.kind, o.status,
          count(DISTINCT e.reservation_id) FILTER (WHERE e.kind = 'SHOWN')::int AS shown,
          count(*) FILTER (WHERE e.kind = 'TAKEN')::int AS taken,
          count(*) FILTER (WHERE e.kind = 'TAKEN' AND r.status NOT IN ('CANCELLED','NO_SHOW') AND x.cancelled_at IS NULL)::int AS kept,
          coalesce(sum(e.amount_minor) FILTER (WHERE e.kind = 'TAKEN' AND r.status NOT IN ('CANCELLED','NO_SHOW') AND x.cancelled_at IS NULL), 0)::text AS revenue
        FROM offer o
        JOIN offer_event e ON e.tenant_id = o.tenant_id AND e.offer_id = o.id
          AND e.business_date BETWEEN ${from}::date AND ${to}::date
        JOIN reservation r ON r.tenant_id = e.tenant_id AND r.id = e.reservation_id
        LEFT JOIN stay_extra x ON x.tenant_id = e.tenant_id AND x.id = e.stay_extra_id
        WHERE o.tenant_id = ${currentTenant().tenantId} AND o.property_id = ${propertyId}
        GROUP BY o.id, o.name, o.kind, o.status`.execute(trx)).rows
        .sort((a, b) => (BigInt(b.revenue) > BigInt(a.revenue) ? 1 : BigInt(b.revenue) < BigInt(a.revenue) ? -1 : b.taken - a.taken || a.name.localeCompare(b.name)));
      const rate = (taken: number, shown: number) => (shown ? Math.round((taken / shown) * 1000) / 10 : null);
      const sum = (k: 'shown' | 'taken' | 'kept') => rows.reduce((a, x) => a + x[k], 0);
      const revenue = rows.reduce((a, x) => a + BigInt(x.revenue), 0n);
      return { from, to, items: rows.map((x) => ({ offerId: x.offer_id, name: x.name, kind: x.kind, status: x.status, shown: x.shown, taken: x.taken, kept: x.kept, takeRate: rate(x.taken, x.shown), revenue: fmt(BigInt(x.revenue), p.currency) })),
        totals: { shown: sum('shown'), taken: sum('taken'), kept: sum('kept'), takeRate: rate(sum('taken'), sum('shown')), revenue: fmt(revenue, p.currency) } };
    });
  }
}

const id = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId')
export class OffersController {
  constructor(@Inject(OffersService) private readonly svc: OffersService) {}
  @Get('offers') @RequirePermission('reservation.view', P) list(@Param('propertyId', id()) pid: string) { return this.svc.list(pid); }
  @Post('offers') @RequirePermission('rate.manage', P) create(@Param('propertyId', id()) pid: string, @Body() b: unknown) { return this.svc.create(pid, b); }
  @Patch('offers/:id') @RequirePermission('rate.manage', P) update(@Param('propertyId', id()) pid: string, @Param('id', id()) x: string, @Body() b: unknown) { return this.svc.update(pid, x, b); }
  @Get('offers-report') @RequirePermission('report.view', P) report(@Param('propertyId', id()) pid: string, @Query() q: unknown) { return this.svc.report(pid, q); }
  @Get('reservations/:id/rooms/:lineId/offers') @RequirePermission('frontdesk.check_in', P)
  forDesk(@Param('propertyId', id()) pid: string, @Param('id', id()) r: string, @Param('lineId', id()) l: string, @Query('at') at?: string) { return this.svc.forDesk(pid, r, l, at === 'check-in'); }
  @Post('reservations/:id/rooms/:lineId/offers/:offerId') @HttpCode(200) @RequirePermission('frontdesk.check_in', P)
  take(@Param('propertyId', id()) pid: string, @Param('id', id()) r: string, @Param('lineId', id()) l: string, @Param('offerId', id()) o: string) { return this.svc.takeAtDesk(pid, r, l, o); }
}
