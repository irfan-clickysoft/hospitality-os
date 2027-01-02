import { Body, Controller, Get, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { CreateGuest } from '../guests/schemas.js';
import { guestsOnFile, sameName } from '../guests/match.js';
import { normalizePhone } from '../guests/phone.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { QuoteSigner } from '../rates/quote-signer.js';
import { SalesControlsService } from '../rates/sales-controls.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { SOURCES } from './schemas.js';
import { ReservationsService } from './reservations.service.js';

/**
 * Phase 1, work package A7: guests waiting for a room on dates that are full. The list says, for each, whether a room has freed up (worked out when it is
 * read, so a cancellation shows at once); the desk offers it and books it from the entry, which then points to the booking.
 */
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };

export const AddWaiting = z.object({
  guestId: uuid.optional(), guestName: z.string().trim().min(2).max(120).optional(), phone: z.string().trim().max(30).optional(),
  roomTypeId: uuid.nullish(), arrival: businessDate, departure: businessDate, adults: z.number().int().min(1).max(20).default(2), children: z.number().int().min(0).max(20).default(0),
  residency: z.enum(['RESIDENT', 'NON_RESIDENT']).default('RESIDENT'), note: z.string().trim().max(500).optional(),
}).strict().refine((v) => v.departure > v.arrival, 'departure must be after arrival').refine((v) => !!v.guestId || !!v.guestName, 'Give a guest or a name');
export const Offer = z.object({ note: z.string().trim().max(300).optional() }).strict();
export const Close = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
export const BookWaiting = z.object({ quoteToken: z.string().min(40).max(4000), source: z.enum(SOURCES).default('PHONE'), holdIds: z.array(uuid).max(10).optional(),
  guest: CreateGuest.optional() }).strict();

@Injectable()
export class WaitlistService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(InventoryService) private readonly inv: InventoryService, @Inject(ReservationsService) private readonly res: ReservationsService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner, @Inject(IdempotencyService) private readonly idem: IdempotencyService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: ClockLike, @Inject(SalesControlsService) private readonly sales: SalesControlsService,
  ) {}

  /** Open entries (waiting or offered, not yet past) or every entry, each with the rooms free for its dates right now. */
  async list(propertyId: string, which: string | undefined) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow();
      let q = trx.selectFrom('waitlist_entry as w').leftJoin('room_type as rt', (j) => j.onRef('rt.tenant_id', '=', 'w.tenant_id').onRef('rt.id', '=', 'w.room_type_id'))
        .leftJoin('reservation as r', (j) => j.onRef('r.tenant_id', '=', 'w.tenant_id').onRef('r.id', '=', 'w.reservation_id'))
        .select(['w.id', 'w.guest_id', 'w.guest_name', 'w.phone', 'w.room_type_id', 'rt.name as room_type_name', 'w.arrival', 'w.departure', 'w.adults', 'w.children', 'w.residency', 'w.note', 'w.status',
          'w.offered_at', 'w.offer_note', 'w.reservation_id', 'r.confirmation_no', 'w.closed_reason', 'w.created_at'])
        .where('w.property_id', '=', propertyId);
      q = which === 'all' ? q.orderBy('w.created_at', 'desc').limit(200) : q.where('w.status', 'in', ['WAITING', 'OFFERED']).where('w.departure', '>', p.business_date).orderBy('w.arrival').orderBy('w.created_at');
      const rows = await q.execute();
      const free = new Map<string, Array<{ roomTypeId: string; name: string; rooms: number }>>();
      const plans = await trx.selectFrom('rate_plan').select(['id', 'residency']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('promo_only', '=', false).execute();
      for (const w of rows) {
        if (w.status !== 'WAITING' && w.status !== 'OFFERED') continue;
        const from = w.arrival < p.business_date ? p.business_date : w.arrival; const k = `${from}:${w.departure}:${w.residency}`;
        if (!free.has(k)) {
          const av = await this.inv.getAvailability(trx, propertyId, from, w.departure);
          const nights = Math.round((Date.parse(w.departure) - Date.parse(from)) / 86_400_000);
          // a room only counts as free if a rate may still sell it: when every rate has reached its sell limit, the guest keeps waiting
          const mine = plans.filter((x) => x.residency === 'ANY' || x.residency === w.residency).map((x) => x.id);
          const limited = await this.sales.limitReasons(trx, propertyId, mine, 'PHONE', from, w.departure);
          if (!mine.some((id) => !limited.has(id))) { free.set(k, []); continue; }
          free.set(k, av.map((a) => ({ roomTypeId: a.roomTypeId, name: a.name, rooms: a.nights.length === nights ? Math.max(0, Math.min(...a.nights.map((n) => n.available))) : 0 })));
        }
      }
      return { businessDate: p.business_date, items: rows.map((w) => {
        const open = w.status === 'WAITING' || w.status === 'OFFERED';
        const types = open ? (free.get(`${w.arrival < p.business_date ? p.business_date : w.arrival}:${w.departure}:${w.residency}`) ?? []).filter((t) => t.rooms > 0 && (!w.room_type_id || t.roomTypeId === w.room_type_id)) : [];
        return { id: w.id, guestId: w.guest_id, guestName: w.guest_name, phone: w.phone, roomType: w.room_type_id ? { id: w.room_type_id, name: w.room_type_name } : null, arrival: w.arrival, departure: w.departure,
          adults: w.adults, children: w.children, residency: w.residency, note: w.note, status: w.status, offeredAt: w.offered_at, offerNote: w.offer_note,
          reservation: w.reservation_id ? { id: w.reservation_id, confirmationNo: w.confirmation_no } : null, closedReason: w.closed_reason, createdAt: w.created_at,
          roomFree: types.length > 0, freeTypes: types };
      }) };
    });
  }

  async add(propertyId: string, body: unknown) {
    const i = parse(AddWaiting, body);
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow();
      if (i.arrival < p.business_date) throw fail(422, 'DATE_IN_PAST', `Arrival cannot be before the business date (${p.business_date})`);
      const g = i.guestId ? await trx.selectFrom('guest').select(['id', 'full_name', 'phone', 'residency']).where('id', '=', i.guestId).executeTakeFirst() : null;
      if (i.guestId && !g) throw fail(422, 'REFERENCE_INVALID', 'Guest not found');
      if (i.roomTypeId && !(await trx.selectFrom('room_type').select('id').where('id', '=', i.roomTypeId).where('property_id', '=', propertyId).executeTakeFirst())) throw fail(404, 'NOT_FOUND', 'Room type not found');
      const row = await trx.insertInto('waitlist_entry').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, guest_id: g?.id ?? null, guest_name: g?.full_name ?? i.guestName!, phone: i.phone || g?.phone || null,
        room_type_id: i.roomTypeId ?? null, arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, residency: g ? g.residency : i.residency, note: i.note || null, created_by: me() })
        .returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'waitlist.add', resourceType: 'waitlist_entry', resourceId: row.id, propertyId, after: { guest: row.guest_name, arrival: row.arrival, departure: row.departure, roomTypeId: row.room_type_id } });
      return { id: row.id, status: row.status };
    });
  }

  private async open(trx: Parameters<Parameters<TenantDb['tx']>[0]>[0], propertyId: string, id: string) {
    const w = await trx.selectFrom('waitlist_entry').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!w) throw fail(404, 'NOT_FOUND', 'Waiting list entry not found');
    if (w.status !== 'WAITING' && w.status !== 'OFFERED') throw fail(409, 'WAITLIST_CLOSED', 'This guest is no longer waiting');
    return w;
  }

  /** The desk told the guest a room is free (by phone or message). */
  async offer(propertyId: string, id: string, body: unknown) {
    const i = parse(Offer, body ?? {});
    return this.tdb.tx(async (trx) => {
      await this.open(trx, propertyId, id);
      await trx.updateTable('waitlist_entry').set({ status: 'OFFERED', offered_at: sql`now()` as never, offered_by: me(), offer_note: i.note || null, updated_at: sql`now()` as never }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'waitlist.offer', resourceType: 'waitlist_entry', resourceId: id, propertyId, after: { note: i.note ?? null } });
      return { id, status: 'OFFERED' };
    });
  }

  async close(propertyId: string, id: string, body: unknown) {
    const i = parse(Close, body);
    return this.tdb.tx(async (trx) => {
      await this.open(trx, propertyId, id);
      await trx.updateTable('waitlist_entry').set({ status: 'CLOSED', closed_reason: i.reason, updated_at: sql`now()` as never }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'waitlist.close', resourceType: 'waitlist_entry', resourceId: id, propertyId, after: { reason: i.reason } });
      return { id, status: 'CLOSED' };
    });
  }

  /** Book the freed room for the waiting guest: same dates and guests as the entry. The entry then points to the booking. */
  async book(propertyId: string, id: string, key: string | undefined, body: unknown) {
    if (!key) throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8–200 characters) with every booking request');
    const i = parse(BookWaiting, body);
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/waitlist/${id}/book`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => {
        const w = await this.open(trx, propertyId, id);
        const c = this.signer.verify(i.quoteToken, this.clock.now());
        if (c.arrival !== w.arrival || c.departure !== w.departure || c.adults !== w.adults || c.children !== w.children || (w.room_type_id && c.roomTypeId !== w.room_type_id)) {
          throw fail(422, 'WAITLIST_MISMATCH', 'The room offered must be for the dates, guests and room type the guest is waiting for');
        }
        if (!w.guest_id && !i.guest && w.residency === 'NON_RESIDENT') throw fail(422, 'GUEST_DETAILS_NEEDED', 'Give the foreign guest’s nationality to make the booking');
        // a guest whose phone the hotel already knows books under that profile, rather than as a second one; someone else with the same phone (a family, an office) does not
        const home = await homeCountry(trx); const norm = !w.guest_id && !i.guest ? normalizePhone(w.phone, home) : null;
        const mine = norm ? (await guestsOnFile(trx, [norm], [])).filter((g) => g.names.some((x) => sameName(x, w.guest_name))) : []; const known = mine.find((g) => g.residency === w.residency);
        const who = w.guest_id ? { guestId: w.guest_id } : known ? { guestId: known.id } : { guest: i.guest ?? { fullName: w.guest_name, phone: w.phone ?? undefined, nationality: home, vip: false, allowDuplicate: !mine.length } };
        const made = await this.res.createIn(trx, propertyId, me(), { ...who, source: i.source, lines: [{ quoteToken: i.quoteToken }], notesInternal: w.note ?? undefined, holdIds: i.holdIds } as never);
        const resId = (made as { id: string }).id; const conf = (made as { confirmationNo: string }).confirmationNo;
        await trx.updateTable('waitlist_entry').set({ status: 'BOOKED', reservation_id: resId, updated_at: sql`now()` as never }).where('id', '=', id).execute();
        await this.res.history(trx, propertyId, resId, { action: 'FROM_WAITLIST', details: { waitlistId: id } });
        await this.audit.record(trx, { action: 'waitlist.book', resourceType: 'waitlist_entry', resourceId: id, propertyId, after: { reservationId: resId, confirmationNo: conf } });
        return { statusCode: 201, body: { id, status: 'BOOKED', reservation: { id: resId, confirmationNo: conf } } };
      });
      return { ...(r.body as object), replayed: r.replayed };
    });
  }

  /** For Today: guests waiting on dates where a room is free now. */
  async due(propertyId: string) {
    const l = await this.list(propertyId, undefined);
    return { items: l.items.filter((w) => w.roomFree) };
  }
}

@Controller('v1/properties/:propertyId')
export class WaitlistController {
  constructor(@Inject(WaitlistService) private readonly svc: WaitlistService) {}
  @Get('waitlist') @RequirePermission('reservation.view', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('status') s?: string) { return this.svc.list(pid, s); }
  @Get('waitlist/due') @RequirePermission('reservation.view', P) due(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.due(pid); }
  @Post('waitlist') @RequirePermission('reservation.create', P) add(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.add(pid, b); }
  @Post('waitlist/:id/offer') @RequirePermission('reservation.create', P) @HttpCode(200) offer(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.offer(pid, id, b); }
  @Post('waitlist/:id/close') @RequirePermission('reservation.create', P) @HttpCode(200) close(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.close(pid, id, b); }
  @Post('waitlist/:id/book') @RequirePermission('reservation.create', P)
  book(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown) { return this.svc.book(pid, id, key, b); }
}
