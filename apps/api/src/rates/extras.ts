import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { MANUAL_CHARGE_CODES } from '../folio/txn-codes.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { chargeNight } from './extras-plan.js';
import { partCount, readSnap } from './package-split.js';
import { onSale } from './packages.js';
import { money } from './schemas.js';

/**
 * Phase 2, work package D1, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): extras booked with the stay (09.16), an airport transfer with its pick-up
 * details (09.05) and a package added to one booking on top of its rate (04.26).
 * The property keeps a list of extras, each with a price and the charge code it posts to. An extra booked on a room of a booking reaches the bill through a
 * fixed charge (Phase 1, A5): once, on the night of its day, or for a package each of its parts every night. So the night audit and check-out post it, and
 * the money the booking owes counts it from the moment it is booked.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const CODES = Object.keys(MANUAL_CHARGE_CODES) as [keyof typeof MANUAL_CHARGE_CODES, ...Array<keyof typeof MANUAL_CHARGE_CODES>];
const LIVE = ['CONFIRMED', 'OPTION', 'CHECKED_IN'] as const;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 14:30');

export const CreateAddon = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{2,16}$/, '2 to 16 letters, digits, - or _'), name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).nullish(), kind: z.enum(['ITEM', 'TRANSFER']).default('ITEM'), txnCode: z.enum(CODES), price: money,
  hkPost: z.boolean().default(false),                                              // housekeeping may post it from the phone (D4 slice 2)
}).strict().refine((v) => !(v.hkPost && v.kind === 'TRANSFER'), { message: 'A transfer is booked at the desk, not posted by housekeeping', path: ['hkPost'] });
export const UpdateAddon = z.object({
  name: z.string().trim().min(2).max(80).optional(), description: z.string().trim().max(300).nullish(), kind: z.enum(['ITEM', 'TRANSFER']).optional(),
  txnCode: z.enum(CODES).optional(), price: money.optional(), status: z.enum(['ACTIVE', 'INACTIVE']).optional(), hkPost: z.boolean().optional(), version: z.number().int(),
}).strict();
const Transfer = z.object({
  direction: z.enum(['ARRIVAL', 'DEPARTURE']).optional(), flight: z.string().trim().max(20).nullish(), place: z.string().trim().max(120).nullish(), passengers: z.number().int().min(1).max(20).nullish(),
}).strict();
export const BookExtra = z.object({
  lineId: uuid, addonId: uuid.optional(), packageId: uuid.optional(), quantity: z.number().int().min(1).max(20).default(1),
  serviceDate: businessDate.optional(), serviceTime: time.nullish(), transfer: Transfer.optional(), note: z.string().trim().max(200).nullish(),
}).strict().refine((x) => !!x.addonId !== !!x.packageId, 'Choose an extra or a package');
export const DayExtras = z.object({ from: businessDate.optional(), to: businessDate.optional() }).strict();

type AddonRow = { id: string; code: string; name: string; description: string | null; kind: string; txn_code: string; price_minor: string; status: string; version: number; hk_post: boolean };
type Details = { transfer?: { direction: 'ARRIVAL' | 'DEPARTURE'; flight: string | null; place: string | null; passengers: number | null }; note?: string | null };

@Injectable()
export class ExtrasService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FolioService) private readonly folios: FolioService) {}

  private async property(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['id', 'currency', 'business_date']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return p;
  }
  private addonView(a: AddonRow, cur: string) {
    return { id: a.id, code: a.code, name: a.name, description: a.description, kind: a.kind, txnCode: a.txn_code, price: Money.ofMinor(BigInt(a.price_minor), cur).toDecimalString(), status: a.status, hkPost: a.hk_post, version: a.version };
  }

  // ───────────── the list of extras ─────────────
  async listAddons(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const rows = (await trx.selectFrom('addon').selectAll().where('property_id', '=', propertyId).orderBy('status').orderBy('name').execute()) as unknown as AddonRow[];
      return { items: rows.map((a) => this.addonView(a, p.currency)), chargeCodes: Object.entries(MANUAL_CHARGE_CODES).map(([code, name]) => ({ code, name })) };
    });
  }
  async createAddon(propertyId: string, body: unknown) {
    const i = parse(CreateAddon, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const price = Money.parse(i.price, p.currency).minor;
      if (price <= 0n) throw fail(422, 'VALIDATION_FAILED', 'An extra needs a price', { field: 'price' });
      let row;
      try {
        row = await trx.insertInto('addon').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, code: i.code, name: i.name, description: i.description ?? null, kind: i.kind,
          txn_code: i.txnCode, price_minor: price.toString(), hk_post: i.hkPost, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      } catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DUPLICATE', `An extra "${i.code}" already exists`); throw e; }
      await this.audit.record(trx, { action: 'addon.create', resourceType: 'addon', resourceId: row.id, propertyId, after: i });
      const a = (await trx.selectFrom('addon').selectAll().where('id', '=', row.id).executeTakeFirstOrThrow()) as unknown as AddonRow;
      return this.addonView(a, p.currency);
    });
  }
  async updateAddon(propertyId: string, id: string, body: unknown) {
    const i = parse(UpdateAddon, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const cur = (await trx.selectFrom('addon').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst()) as unknown as AddonRow | undefined;
      if (!cur) throw fail(404, 'NOT_FOUND', 'Extra not found');
      if (cur.version !== i.version) throw fail(409, 'STALE', 'Someone else changed this extra. Reload and try again.');
      const price = i.price === undefined ? undefined : Money.parse(i.price, p.currency).minor;
      if (price !== undefined && price <= 0n) throw fail(422, 'VALIDATION_FAILED', 'An extra needs a price', { field: 'price' });
      // extras already booked keep their price and code: they are fixed charges of their own
      await trx.updateTable('addon').set({ ...(i.name !== undefined ? { name: i.name } : {}), ...(i.description !== undefined ? { description: i.description ?? null } : {}), ...(i.kind ? { kind: i.kind } : {}),
        ...(i.txnCode ? { txn_code: i.txnCode } : {}), ...(price !== undefined ? { price_minor: price.toString() } : {}), ...(i.status ? { status: i.status } : {}),
        ...(i.hkPost !== undefined ? { hk_post: i.hkPost && (i.kind ?? cur.kind) !== 'TRANSFER' } : (i.kind === 'TRANSFER' ? { hk_post: false } : {})),
        version: sql`version + 1` as never, updated_at: new Date() }).where('id', '=', id).execute();
      const after = (await trx.selectFrom('addon').selectAll().where('id', '=', id).executeTakeFirstOrThrow()) as unknown as AddonRow;
      await this.audit.record(trx, { action: 'addon.update', resourceType: 'addon', resourceId: id, propertyId, before: this.addonView(cur, p.currency), after: this.addonView(after, p.currency) });
      return this.addonView(after, p.currency);
    });
  }

  // ───────────── extras on a booking ─────────────
  private async booking(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'currency', 'confirmation_no']).where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Reservation not found');
    return r;
  }
  /** The extras booked on a booking, with what each comes to before tax and how much of it is on the bill already. Cancelled ones stay listed. */
  private async rows(trx: Trx, reservationId: string, cur: string, only?: string) {
    let q = trx.selectFrom('stay_extra as x').innerJoin('reservation_room as l', 'l.id', 'x.reservation_room_id')
      .select(['x.id', 'x.reservation_room_id', 'l.line_no', 'l.departure', 'x.kind', 'x.name', 'x.quantity', 'x.service_date', 'x.service_time', 'x.details', 'x.addon_id', 'x.package_id',
        'x.created_by', 'x.created_at', 'x.cancelled_at', 'x.cancelled_by'])
      .where('x.reservation_id', '=', reservationId).orderBy('x.service_date').orderBy('x.created_at');
    if (only) q = q.where('x.id', '=', only);
    const xs = await q.execute();
    if (!xs.length) return [];
    const lines = [...new Map(xs.map((x) => [x.reservation_room_id, { id: x.reservation_room_id, departure: String(x.departure) }])).values()];
    const plan = (await this.folios.fixedPlan(trx, lines)).filter((c) => c.extraId);
    const names = new Map((await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', [...new Set(xs.flatMap((x) => [x.created_by, x.cancelled_by]).filter((v): v is string => !!v))]).execute())
      .map((s) => [s.id, s.full_name]));
    const fmt = (m: bigint) => ({ amount: Money.ofMinor(m, cur).toDecimalString(), currency: cur });
    return xs.map((x) => {
      const mine = plan.filter((c) => c.extraId === x.id); const d = (x.details ?? {}) as Details;
      return { id: x.id, lineId: x.reservation_room_id, lineNo: x.line_no, kind: x.kind, name: x.name, quantity: x.quantity, serviceDate: String(x.service_date),
        serviceTime: x.service_time ? String(x.service_time).slice(0, 5) : null, transfer: d.transfer ?? null, note: d.note ?? null,
        amount: fmt(mine.reduce((a, c) => a + c.amountMinor, 0n)), onBill: fmt(mine.filter((c) => c.posted).reduce((a, c) => a + c.amountMinor, 0n)),
        nights: x.kind === 'PACKAGE' ? new Set(mine.map((c) => c.date)).size : null,
        bookedBy: x.created_by ? names.get(x.created_by) ?? null : null, bookedAt: x.created_at, cancelled: x.cancelled_at ? { at: x.cancelled_at, by: x.cancelled_by ? names.get(x.cancelled_by) ?? null : null } : null };
    });
  }
  async forBooking(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.booking(trx, propertyId, reservationId);
      return { items: await this.rows(trx, reservationId, r.currency) };
    });
  }

  async book(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(BookExtra, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId); const r = await this.booking(trx, propertyId, reservationId);
      const l = await trx.selectFrom('reservation_room').select(['id', 'status', 'arrival', 'departure', 'adults', 'children', 'package_parts']).where('id', '=', i.lineId).where('reservation_id', '=', reservationId).forUpdate().executeTakeFirst();
      if (!l) throw fail(422, 'LINE_UNKNOWN', 'That room is not on this booking', { field: 'lineId' });
      if (!(LIVE as readonly string[]).includes(l.status)) throw fail(409, 'STAY_NOT_OPEN', 'This room\'s stay is over or cancelled');
      const arrival = String(l.arrival), departure = String(l.departure), bd = String(p.business_date);
      const tenant = currentTenant().tenantId;
      const fixed = (x: { extraId: string; code: string; desc: string; price: bigint; qty: number; frequency: 'NIGHTLY' | 'ONCE'; start: string; part?: { partId: string; name: string; usedOn: string; count: number } }) => {
        const fits = x.qty >= 1 && x.qty <= 20;                                       // more than twenty of a part (a large group's breakfast) goes as one amount
        return { tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, reservation_room_id: l.id, txn_code: x.code, description: x.desc, amount_minor: (fits ? x.price : x.price * BigInt(x.qty)).toString(),
          quantity: fits ? x.qty : 1, frequency: x.frequency, start_date: x.start, end_date: null, created_by: me(), stay_extra_id: x.extraId, package_part: x.part ? JSON.stringify(x.part) : null };
      };
      let extraId: string;
      if (i.addonId) {
        const a = await trx.selectFrom('addon').selectAll().where('id', '=', i.addonId).where('property_id', '=', propertyId).executeTakeFirst();
        if (!a) throw fail(422, 'VALIDATION_FAILED', 'That extra is not one of this property’s', { field: 'addonId' });
        if (a.status !== 'ACTIVE') throw fail(422, 'EXTRA_OFF', `"${a.name}" is switched off`);
        const day = i.serviceDate ?? (bd > arrival ? bd : arrival);
        if (day < arrival || day > departure) throw fail(422, 'DATE_OUTSIDE_STAY', `Choose a day of the stay (${arrival} to ${departure})`, { field: 'serviceDate' });
        if (day < bd) throw fail(422, 'DATE_PAST', 'That day has passed: post it as a charge on the bill', { field: 'serviceDate' });
        if (i.transfer && a.kind !== 'TRANSFER') throw fail(422, 'VALIDATION_FAILED', 'Pick-up details are for a transfer', { field: 'transfer' });
        const details: Details = { ...(a.kind === 'TRANSFER' ? { transfer: { direction: i.transfer?.direction ?? (day === departure ? 'DEPARTURE' : 'ARRIVAL'), flight: i.transfer?.flight || null, place: i.transfer?.place || null,
          passengers: i.transfer?.passengers ?? null } } : {}), ...(i.note ? { note: i.note } : {}) };
        const x = await trx.insertInto('stay_extra').values({ tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, reservation_room_id: l.id, addon_id: a.id, name: a.name, kind: a.kind,
          quantity: i.quantity, service_date: day, service_time: i.serviceTime ?? null, details: Object.keys(details).length ? JSON.stringify(details) : null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
        extraId = x.id;
        await trx.insertInto('fixed_charge').values(fixed({ extraId, code: a.txn_code, desc: a.name, price: BigInt(a.price_minor), qty: i.quantity, frequency: 'ONCE', start: chargeNight(day, arrival, departure) })).execute();
      } else {
        const pk = await trx.selectFrom('package').selectAll().where('id', '=', i.packageId!).where('property_id', '=', propertyId).executeTakeFirst();
        if (!pk) throw fail(422, 'VALIDATION_FAILED', 'That package is not one of this property’s', { field: 'packageId' });
        if (!onSale(pk, bd)) throw fail(422, 'PACKAGE_OFF', `"${pk.name}" is not on sale today`);
        if (i.transfer || i.serviceTime || i.serviceDate) throw fail(422, 'VALIDATION_FAILED', 'A package runs from tonight, or from the first night, to the end of the stay');
        if (readSnap(l.package_parts)?.packages.some((x) => x.id === pk.id)) throw fail(409, 'ALREADY_INCLUDED', `The rate already includes "${pk.name}"`);
        const twice = await trx.selectFrom('stay_extra').select('id').where('reservation_room_id', '=', l.id).where('package_id', '=', pk.id).where('cancelled_at', 'is', null).executeTakeFirst();
        if (twice) throw fail(409, 'DUPLICATE', `"${pk.name}" is already on this room`);
        const start = bd > arrival ? bd : arrival;
        if (start >= departure) throw fail(409, 'NO_NIGHTS_LEFT', 'No nights of this stay are left to add a package to');
        const x = await trx.insertInto('stay_extra').values({ tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, reservation_room_id: l.id, package_id: pk.id, name: pk.name, kind: 'PACKAGE',
          quantity: 1, service_date: start, details: i.note ? JSON.stringify({ note: i.note }) : null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
        extraId = x.id;
        const parts = await trx.selectFrom('package_part').selectAll().where('package_id', '=', pk.id).orderBy('sort_order').execute();
        const rows = parts.map((pt) => ({ pt, n: partCount(pt.basis as never, l.adults, l.children) })).filter((x) => BigInt(x.pt.price_minor) > 0n && x.n > 0)
          .map(({ pt, n }) => fixed({ extraId, code: pt.txn_code, desc: `${pt.name} (${pk.name})`.slice(0, 120), price: BigInt(pt.price_minor), qty: n, frequency: pt.rhythm === 'ARRIVAL_NIGHT' ? 'ONCE' : 'NIGHTLY', start,
            part: { partId: pt.id, name: pt.name, usedOn: pt.used_on, count: n } }));
        if (rows.length) await trx.insertInto('fixed_charge').values(rows).execute();
      }
      const view = (await this.rows(trx, reservationId, r.currency, extraId))[0]!;
      await this.audit.record(trx, { action: 'stay_extra.add', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { ...view, amount: view.amount.amount } });
      return view;
    });
  }

  /** Cancels an extra: nothing more of it reaches the bill. What it already put on the bill stays there, to be corrected on the bill if it was not delivered. */
  async cancel(propertyId: string, reservationId: string, extraId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.booking(trx, propertyId, reservationId);
      const x = await trx.selectFrom('stay_extra').select(['id', 'cancelled_at']).where('id', '=', extraId).where('reservation_id', '=', reservationId).forUpdate().executeTakeFirst();
      if (!x) throw fail(404, 'NOT_FOUND', 'Extra not found');
      if (!x.cancelled_at) {
        const now = new Date();
        await trx.updateTable('stay_extra').set({ cancelled_at: now, cancelled_by: me() }).where('id', '=', x.id).execute();
        await trx.updateTable('fixed_charge').set({ stopped_at: now, stopped_by: me() }).where('stay_extra_id', '=', x.id).where('stopped_at', 'is', null).execute();
      }
      const view = (await this.rows(trx, reservationId, r.currency, extraId))[0]!;
      if (!x.cancelled_at) await this.audit.record(trx, { action: 'stay_extra.cancel', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { extraId, name: view.name, onBill: view.onBill.amount } });
      return view;
    });
  }

  /** The pick-ups, drop-offs and other extras the house has to deliver on the days asked (today and tomorrow when not given), for the desk to arrange. */
  async day(propertyId: string, query: unknown) {
    const i = parse(DayExtras, query);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const from = i.from ?? String(p.business_date), to = i.to ?? addDays(from, 1);
      if (to < from || to > addDays(from, 31)) throw fail(422, 'VALIDATION_FAILED', 'Ask for up to a month, ending on or after the first day');
      const rows = await trx.selectFrom('stay_extra as x').innerJoin('reservation_room as l', 'l.id', 'x.reservation_room_id').innerJoin('reservation as r', 'r.id', 'x.reservation_id')
        .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
        .leftJoin('driver as dr', 'dr.id', 'x.driver_id')
        .select(['x.id', 'x.reservation_id', 'r.confirmation_no', 'g.full_name as guest', 'g.phone', 'l.status as line_status', 'x.kind', 'x.name', 'x.quantity', 'x.service_date', 'x.service_time', 'x.details',
          'dr.id as driver_id', 'dr.name as driver_name', 'dr.phone as driver_phone', 'dr.vehicle as driver_vehicle', 'x.trip_done_at'])
        .select(sql<string | null>`(SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE a.tenant_id = x.tenant_id AND a.assignment_ref = x.reservation_room_id AND a.ended_at IS NULL ORDER BY a.created_at DESC LIMIT 1)`.as('room'))
        .where('x.property_id', '=', propertyId).where('x.cancelled_at', 'is', null).where('x.kind', '<>', 'PACKAGE').where('l.status', 'in', LIVE)
        .where('x.service_date', '>=', from).where('x.service_date', '<=', to)
        .orderBy('x.service_date').orderBy(sql`x.service_time NULLS LAST`).orderBy('x.created_at').execute();
      return { from, to, items: rows.map((x) => { const d = (x.details ?? {}) as Details; return { id: x.id, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, phone: x.phone, room: x.room,
        stay: x.line_status, kind: x.kind, name: x.name, quantity: x.quantity, serviceDate: String(x.service_date), serviceTime: x.service_time ? String(x.service_time).slice(0, 5) : null, transfer: d.transfer ?? null, note: d.note ?? null,
        driver: x.driver_id ? { id: x.driver_id, name: x.driver_name!, phone: x.driver_phone, vehicle: x.driver_vehicle } : null, tripDone: !!x.trip_done_at }; }) };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class ExtrasController {
  constructor(@Inject(ExtrasService) private readonly svc: ExtrasService) {}
  @Get('addons') @RequirePermission('reservation.view', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.listAddons(pid); }
  @Post('addons') @RequirePermission('rate.manage', P) create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.createAddon(pid, b); }
  @Patch('addons/:id') @RequirePermission('rate.manage', P) update(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.updateAddon(pid, id, b); }
  @Get('extras') @RequirePermission('reservation.view', P) day(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query() q: unknown) { return this.svc.day(pid, q); }
  @Get('reservations/:id/extras') @RequirePermission('reservation.view', P) forBooking(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.forBooking(pid, id); }
  @Post('reservations/:id/extras') @RequirePermission('reservation.modify', P) book(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.book(pid, id, b); }
  @Post('reservations/:id/extras/:extraId/cancel') @HttpCode(200) @RequirePermission('reservation.modify', P)
  cancel(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('extraId', new ParseUUIDPipe()) x: string) { return this.svc.cancel(pid, id, x); }
}
