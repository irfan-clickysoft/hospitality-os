import { GuestAboutService } from './about.js';
import { GuestSelfService } from './self-service.js';
import { OffersService } from '../offers/offers.js';
import { LoyaltyService } from '../loyalty/loyalty.js';
import { randomBytes } from 'node:crypto';
import { ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { fmt, type Trx } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService, mediaUrl } from '../media/media.service.js';
import { forGuests } from '../property-setup/features.js';
import { readGuestInfo, rulesForGuests } from '../property-setup/guest-info.js';
import { GuestChangesService, isChange, type SendBody } from './changes.js';
import { PreCheckinService } from './pre-checkin.js';
import { GuestPricing } from './pricing.js';
import { GuestRoomService } from './room-service.js';
import { GuestProblemService } from './problems.js';
import type { GuestInstall } from './install.js';
import { requestNeeded } from './request-needed.js';
import { OnlinePaymentsService } from '../online-payments/online-payments.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { usableAt } from '../payment-accounts/payment-accounts.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import type * as S from './schemas.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;           // a made-up link need not start with a real id
const TOKEN = /^[0-9a-f]{32}-[0-9a-f]{32}$/;
/** How long a guest's link keeps working after the stay ends, and after it was made. */
export const LINK_DAYS = 30;
const toUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const MAX_REQUESTS = 20, MAX_PER_HOUR = 6;
const OPEN = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];

/**
 * The accounts a guest of this branch may pay into. Each by its bank, title and last four digits, except the one Finance chose for guests'
 * transfers (docs/booking-page.md, change 6): that one comes first, with its account number and IBAN in full, as the guest must type them.
 */
export async function payIntoFor(trx: Trx, propertyId: string, currency: string) {
  const chosen = (await trx.selectFrom('guest_bank_account').select('payment_account_id').where('property_id', '=', propertyId).executeTakeFirst())?.payment_account_id ?? null;
  const rows = await trx.selectFrom('payment_account').select(['id', 'name', 'bank_name', 'account_title', 'account_number', 'iban', sql<string | null>`coalesce(last4, right(account_number, 4), right(iban, 4))`.as('last4')])
    .where('kind', '=', 'BANK').where('status', '=', 'ACTIVE').where('currency', '=', currency).where(usableAt(propertyId)).orderBy('name').execute();
  return rows.map((a) => ({ id: a.id, bankName: a.bank_name ?? a.name, title: a.account_title, last4: a.last4, ...(a.id === chosen ? { forTransfers: true, accountNumber: a.account_number, iban: a.iban } : {}) }))
    .sort((a, b) => Number(b.id === chosen) - Number(a.id === chosen));
}

/** A link works while the stay is on and for LINK_DAYS after it ends (for a cancelled booking, after the business day its rooms were
 *  cancelled; for a no-show, after the night they did not come), while the guest's bill is still open with something owed either way,
 *  and for LINK_DAYS after it was made. */
async function linkIn(trx: Trx, where: ReturnType<typeof sql<boolean>>, now: Date, lock = false) {
  return (await sql<{ id: string; token: string | null; live: boolean }>`
    SELECT r.id::text AS id, r.guest_token AS token, (
        coalesce(r.guest_token_issued_at > ${now}::timestamptz - make_interval(days => ${LINK_DAYS}), false)
        OR p.business_date <= coalesce(CASE WHEN r.status IN ('CANCELLED', 'NO_SHOW') THEN (SELECT max(coalesce(l.cancelled_business_date, CASE WHEN l.status = 'NO_SHOW' THEN l.arrival END))
               FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) END,
             (SELECT max(l.departure) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id), p.business_date) + ${LINK_DAYS}::int
        OR EXISTS (SELECT 1 FROM folio f WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND f.folio_type IN ('GUEST','WINDOW') AND f.status = 'OPEN' AND f.balance_minor <> 0)
      ) AS live
    FROM reservation r JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id
    WHERE ${where}${lock ? sql` FOR UPDATE OF r` : sql``}`.execute(trx)).rows[0];
}

const bookingAt = (propertyId: string, reservationId: string) => sql<boolean>`r.id = ${reservationId}::uuid AND r.property_id = ${propertyId}::uuid`;

async function newTokenIn(trx: Trx, reservationId: string, now: Date) {
  const token = `${currentTenant().tenantId.replace(/-/g, '')}-${randomBytes(16).toString('hex')}`;
  await trx.updateTable('reservation').set({ guest_token: token, guest_token_issued_at: now } as never).where('id', '=', reservationId).execute();
  return token;
}

/** The booking's guest-page token, inside the caller's transaction, for staff and the booking page's emails and answers: made the first time it is
 *  asked for, and made afresh once the old one has stopped working, so a message sent long after the stay still carries a link that opens.
 *  Null if the booking is not at this property. */
export async function guestTokenIn(trx: Trx, propertyId: string, reservationId: string, now: Date): Promise<string | null> {
  const seen = await linkIn(trx, bookingAt(propertyId, reservationId), now);
  if (!seen) return null;
  if (seen.token && seen.live) return seen.token;
  const r = (await linkIn(trx, bookingAt(propertyId, reservationId), now, true))!;   // a new one: the booking held, so two at once make one
  if (r.token && r.live) return r.token;
  return newTokenIn(trx, reservationId, now);
}

@Injectable()
export class GuestPortalService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MediaService) private readonly media: MediaService, @Inject(GuestPricing) private readonly pricing: GuestPricing, @Inject(GuestChangesService) private readonly changes: GuestChangesService, @Inject(PreCheckinService) private readonly pre: PreCheckinService,
    @Inject(GuestRoomService) private readonly roomService: GuestRoomService, @Inject(GuestProblemService) private readonly problems: GuestProblemService, @Inject(OnlinePaymentsService) private readonly online: OnlinePaymentsService,
    @Inject(GuestAboutService) private readonly about: GuestAboutService, @Inject(GuestSelfService) private readonly self: GuestSelfService, @Inject(OffersService) private readonly offers: OffersService, @Inject(LoyaltyService) private readonly loyalty: LoyaltyService,
    @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** The private link's secret for staff to put in the message. Made on first use for bookings that pre-date the page, and made afresh
   *  once the old one has stopped working, so a message sent long after the stay still carries a link that opens. */
  async tokenFor(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const token = await guestTokenIn(trx, propertyId, reservationId, new Date(this.clock.now()));
      if (!token) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      return { token };
    });
  }

  /** Staff cut the link off (sent to the wrong person, or forwarded) and make a new one: the old link stops working at once. */
  async renewToken(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const now = new Date(this.clock.now());
      const r = await linkIn(trx, bookingAt(propertyId, reservationId), now, true);
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      const token = await newTokenIn(trx, reservationId, now);
      await this.audit.record(trx, { action: 'reservation.guest_link_renew', resourceType: 'reservation', resourceId: reservationId, propertyId, before: { had: !!r.token, working: !!r.token && r.live } });
      return { token };
    });
  }

  /** Runs `fn` as the hotel the link belongs to. The tenant comes from the token itself and is then enforced by row-level security like any other request. */
  async withToken<T>(token: string, fn: (reservationId: string) => Promise<T>): Promise<T> {
    if (!TOKEN.test(token)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
    const tenantId = toUuid(token.slice(0, 32));
    if (!UUID.test(tenantId)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
    return runWithTenant({ tenantId }, async () => {
      const found = await this.tdb.tx((trx) => linkIn(trx, sql<boolean>`r.guest_token = ${token}`, new Date(this.clock.now())));
      if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
      if (!found.live) throw new HttpException({ code: 'LINK_EXPIRED', message: 'This link has expired. Ask the hotel to send you a new one.' }, 410);
      return fn(found.id);
    });
  }

  /** What the guest's phone installs from the booking page: this booking, under the branch's name (see install.ts). */
  async install(reservationId: string, token: string): Promise<GuestInstall> {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation as r').innerJoin('property as p', 'p.id', 'r.property_id').select(['r.confirmation_no', 'p.name'])
        .where('r.id', '=', reservationId).executeTakeFirstOrThrow();
      const business = (await trx.selectFrom('tenant').select('name').where('id', '=', tenantId).executeTakeFirstOrThrow()).name;
      return { id: `/b/${token}`, startUrl: `/#/b/${token}`, name: r.name, shortName: business, description: `Your booking ${r.confirmation_no} at ${r.name}` };
    });
  }

  async page(reservationId: string) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').selectAll().where('id', '=', reservationId).executeTakeFirstOrThrow();
      const [p, g, lines, reqs] = await Promise.all([
        trx.selectFrom('property').select(['name', 'default_locale', 'city', 'maps_url', 'check_in_time', 'check_out_time', 'terms_text', 'registration_rules', 'phone', 'landline', 'address', 'guest_info', 'house_rules', 'house_rules_file', 'brand_color', 'logo_file', 'receipt_footer']).where('id', '=', r.property_id).executeTakeFirstOrThrow(),
        trx.selectFrom('guest').select('full_name').where('id', '=', r.guest_id).executeTakeFirstOrThrow(),
        trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute(),
        trx.selectFrom('guest_request').selectAll().where('reservation_id', '=', reservationId).orderBy('created_at').execute(),
      ]);
      const typeIds = [...new Set(lines.map((l) => l.room_type_id))];
      const [types, media, ams, assigns] = await Promise.all([
        typeIds.length ? trx.selectFrom('room_type').selectAll().where('id', 'in', typeIds).execute() : [],
        typeIds.length ? trx.selectFrom('room_type_media').selectAll().where('room_type_id', 'in', typeIds).orderBy('sort_order').orderBy('created_at').execute() : [],
        typeIds.length ? trx.selectFrom('room_type_amenity as x').innerJoin('amenity as a', 'a.id', 'x.amenity_id').select(['x.room_type_id', 'a.name_en', 'a.name_ur', 'a.category']).where('x.room_type_id', 'in', typeIds).execute() : [],
        trx.selectFrom('room_assignment as a').innerJoin('room as rm', 'rm.id', 'a.room_id').leftJoin('floor as f', 'f.id', 'rm.floor_id').select(['a.assignment_ref', 'a.room_id', 'rm.number', 'rm.bed_config', 'rm.size_sqm', 'rm.description', 'f.name as floor']).where('a.assignment_ref', 'in', lines.map((l) => l.id)).where('a.status', 'in', ['ASSIGNED', 'IN_HOUSE']).execute(),
      ]);
      const branch = await forGuests(trx, r.property_id, [...new Set(assigns.map((a) => a.room_id))]);        // the branch's own pictures and common areas, and what is special to the rooms given
      const fb = await trx.selectFrom('guest_feedback').select('id').where('reservation_id', '=', reservationId).executeTakeFirst();
      const live = lines.filter((l) => !['CANCELLED', 'NO_SHOW'].includes(l.status));
      const shown = live.length ? live : lines;
      // what the branch tells its guests; the Wi-Fi only while someone on the booking is checked in
      const info = readGuestInfo(p.guest_info); const inHouse = lines.some((l) => l.status === 'CHECKED_IN');
      const stay = { callNumber: p.phone, landline: p.landline, whatsapp: info.whatsapp, address: p.address, mealTimes: info.mealTimes, parking: info.parking, goodToKnow: info.goodToKnow,
        wifi: inHouse ? info.wifi.map((w) => ({ label: w.label || null, network: w.network, password: w.password || null })) : null, wifiAtCheckIn: !inHouse && info.wifi.length > 0 && OPEN.includes(r.status) };
      const business = await trx.selectFrom('tenant').select(['slug', 'name']).where('id', '=', tenantId).executeTakeFirst();
      return {
        account: business ? { code: String(business.slug), business: business.name } : null,
        // what the guest tells the hotel about themselves, where the branch asks; and how to leave, from the day before check-out
        selfService: await this.self.forPage(trx, r, lines),
        offers: await this.offers.forGuest(trx, r, lines),
        loyalty: await this.loyalty.forGuest(trx, r),                                             // their membership, or joining where the business offers it (D9)                                    // offers that fit the booking (D3 slice 3)                                  // checking in and out on this page, where the branch offers it
        about: await this.about.forPage(trx, r), departure: await this.about.departureFor(trx, r, lines.map((l) => ({ status: l.status, departure: String(l.departure), lateUntil: l.late_until }))),
        stay, preCheckin: await this.pre.forGuest(trx, reservationId), roomService: await this.roomService.forPage(trx, reservationId), problems: await this.problems.forPage(trx, reservationId),
        property: { name: p.name, locale: p.default_locale, city: p.city, mapsUrl: p.maps_url, checkInTime: String(p.check_in_time).slice(0, 5), checkOutTime: String(p.check_out_time).slice(0, 5), terms: p.terms_text,
          color: p.brand_color, logoUrl: p.logo_file ? mediaUrl(tenantId, p.logo_file, '') : null, footer: p.receipt_footer, photos: branch.photos },
        features: branch.features,
        // the branch's own list for guests, or the rules it prints on its registration card where it has written none; and the document, where it has uploaded one
        rules: rulesForGuests(p),
        change: this.changes.can(r, lines),
        booking: { confirmationNo: r.confirmation_no, status: r.status, guestName: g.full_name, arrival: shown.map((l) => l.arrival).sort()[0] ?? null, departure: shown.map((l) => l.departure).sort().slice(-1)[0] ?? null,
          canRequest: OPEN.includes(r.status), specialRequests: r.special_requests },
        feedback: { canGive: lines.some((l) => l.status === 'CHECKED_OUT'), given: !!fb },
        pricing: await this.pricing.of(trx, r, live), payments: await this.pricing.payments(trx, r), closed: live.length ? null : await this.pricing.closed(trx, r), onlinePayment: await this.online.forGuest(trx, reservationId),
        rooms: shown.map((l) => {
          const t = types.find((x) => x.id === l.room_type_id)!; const a = assigns.find((x) => x.assignment_ref === l.id); const own = a ? branch.ofRoom(a.room_id) : [];     // the very room, once it is given; until then, what its type is like
          return {
            id: l.id, roomType: { name: t.name, description: t.description, bedConfig: a?.bed_config || t.bed_config, sizeSqm: a?.size_sqm ?? t.size_sqm, maxOccupancy: t.max_occupancy }, about: a?.description ?? null,
            adults: l.adults, children: l.children, arrival: l.arrival, departure: l.departure, status: l.status, policy: l.policy,
            roomNumber: a?.number ?? null, floor: a?.floor ?? null,
            amenities: ams.filter((x) => x.room_type_id === t.id).map((x) => ({ en: x.name_en, ur: x.name_ur, category: x.category })),
            media: own.length ? own : media.filter((m) => m.room_type_id === t.id).map((m) => ({ kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), caption: m.caption })),
          };
        }),
        slips: (await trx.selectFrom('payment_slip').select(['id', 'status', 'claimed_amount_minor', 'reference', 'reject_reason', 'submitted_at']).where('reservation_id', '=', reservationId).where('source', '=', 'GUEST').orderBy('submitted_at').execute())
          .map((x) => ({ id: x.id, status: x.status, claimed: x.claimed_amount_minor === null ? null : fmt(x.claimed_amount_minor, r.currency), reference: x.reference, rejectReason: x.reject_reason, submittedAt: x.submitted_at })),
        // the hotel accounts a guest can pay into, so the slip says which one: bank, title and the last four digits only, never the full number;
        // except the one account Finance chose for this branch's guests to pay into by transfer, which is shown in full, first
        payInto: await payIntoFor(trx, r.property_id, r.currency),
        requests: reqs.map((q) => ({ id: q.id, kind: q.kind, neededOn: q.needed_on, neededTime: q.needed_time, flightNo: q.flight_no, passengers: q.passengers, note: q.note, status: q.status, staffNote: q.staff_note, createdAt: q.created_at, change: q.change ?? null })),
      };
    });
  }

  /** Once a stay has ended the guest can say how it was. One answer per booking. */
  async feedback(reservationId: string, i: z.infer<typeof S.GuestFeedback>) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['id', 'property_id']).where('id', '=', reservationId).forUpdate().executeTakeFirstOrThrow();
      const done = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', reservationId).where('status', '=', 'CHECKED_OUT').executeTakeFirst();
      if (!done) throw new ConflictException({ code: 'FEEDBACK_NOT_YET', message: 'You can tell us about your stay once you have checked out.' });
      if (await trx.selectFrom('guest_feedback').select('id').where('reservation_id', '=', reservationId).executeTakeFirst()) throw new ConflictException({ code: 'ALREADY_GIVEN', message: 'Thank you: we already have your feedback.' });
      await trx.insertInto('guest_feedback').values({ tenant_id: currentTenant().tenantId, property_id: r.property_id, reservation_id: reservationId, overall: i.overall, cleanliness: i.cleanliness ?? null, staff: i.staff ?? null, comfort: i.comfort ?? null, value: i.value ?? null, would_recommend: i.wouldRecommend ?? null, comment: i.comment || null } as never).execute();
      await this.audit.record(trx, { action: 'guest_feedback.create', resourceType: 'reservation', resourceId: reservationId, propertyId: r.property_id, after: { overall: i.overall } });
      return { thanks: true };
    });
  }

  /** The branch's house rules as the document it uploaded, for the guest to read. */
  async houseRules(reservationId: string) {
    const p = await this.tdb.tx((trx) => trx.selectFrom('reservation as r').innerJoin('property as p', 'p.id', 'r.property_id').select('p.house_rules_file').where('r.id', '=', reservationId).executeTakeFirst());
    if (!p?.house_rules_file) throw new NotFoundException({ code: 'NOT_FOUND', message: 'There is no document' });
    return this.media.openPrivate(p.house_rules_file);
  }

  /** One guest can only send so much: twenty requests on a booking, six in an hour, changes included. */
  private async limit(trx: Trx, reservationId: string) {
    const mine = await trx.selectFrom('guest_request').select(['created_at']).where('reservation_id', '=', reservationId).execute();
    if (mine.length >= MAX_REQUESTS || mine.filter((q) => Date.now() - new Date(q.created_at as never).getTime() < 3_600_000).length >= MAX_PER_HOUR)
      throw new ConflictException({ code: 'TOO_MANY_REQUESTS', message: 'You have sent several requests already. Please call the hotel for anything urgent.' });
  }
  sendChange(reservationId: string, i: z.infer<typeof SendBody>) { return this.changes.send(reservationId, i, (trx) => this.limit(trx, reservationId)); }

  async request(reservationId: string, i: z.infer<typeof S.GuestRequest>) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['id', 'property_id', 'status', 'confirmation_no']).where('id', '=', reservationId).forUpdate().executeTakeFirstOrThrow();
      if (!OPEN.includes(r.status)) throw new ConflictException({ code: 'BOOKING_CLOSED', message: 'This booking is no longer open for requests. Please call the hotel.' });
      await this.limit(trx, reservationId);
      const row = await trx.insertInto('guest_request').values({
        tenant_id: currentTenant().tenantId, property_id: r.property_id, reservation_id: reservationId, kind: i.kind, needed_on: i.neededOn ?? null, needed_time: i.neededTime ?? null,
        flight_no: i.flightNo ?? null, passengers: i.passengers ?? null, note: i.note || null,
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest_request.create', resourceType: 'reservation', resourceId: reservationId, propertyId: r.property_id, after: { requestId: row.id, kind: i.kind } });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: reservationId, eventType: 'GuestRequestCreated', propertyId: r.property_id, payload: { requestId: row.id, kind: i.kind, confirmationNo: r.confirmation_no } });
      return { id: row.id };
    });
  }

  // ───────── staff ─────────
  async list(propertyId: string, q: z.infer<typeof S.ListRequests>) {
    return this.tdb.tx(async (trx) => {
      const { business_date } = await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow(); const needed = requestNeeded(business_date);
      let b = trx.selectFrom('guest_request as q').innerJoin('reservation as r', 'r.id', 'q.reservation_id').innerJoin('guest as g', 'g.id', 'r.guest_id')
        .select(['q.id', 'q.reservation_id', 'q.kind', 'q.needed_on', 'q.needed_time', 'q.flight_no', 'q.passengers', 'q.note', 'q.change', 'q.status', 'q.staff_note', 'q.created_at', 'r.confirmation_no', 'r.status as booking_status', 'g.full_name', needed.as('needed')])
        .where('q.property_id', '=', propertyId);
      if (q.status === 'OPEN') b = b.where('q.status', 'in', ['NEW', 'ACKNOWLEDGED']).where(needed);
      if (q.reservationId) b = b.where('q.reservation_id', '=', q.reservationId);
      const rows = await b.orderBy('q.created_at', 'desc').limit(200).execute();
      const types = rows.some((x) => x.kind === 'ADD_ROOM') ? await trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).execute() : [];
      const roomsOf = rows.some((x) => x.change) ? await trx.selectFrom('reservation_room as l').innerJoin('room_type as t', 't.id', 'l.room_type_id').leftJoin('room_assignment as a', (j) => j.onRef('a.assignment_ref', '=', 'l.id').on('a.status', 'in', ['ASSIGNED', 'IN_HOUSE'])).leftJoin('room as rm', 'rm.id', 'a.room_id')
        .select(['l.id', 'l.reservation_id', 't.name', 'rm.number']).where('l.reservation_id', 'in', rows.filter((x) => x.change).map((x) => x.reservation_id)).orderBy('l.line_no').execute() : [];
      return { items: rows.map((x) => ({ id: x.id, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guestName: x.full_name, kind: x.kind, neededOn: x.needed_on, neededTime: x.needed_time, flightNo: x.flight_no, passengers: x.passengers, note: x.note, status: x.status, staffNote: x.staff_note, createdAt: x.created_at, bookingStatus: x.booking_status, needed: x.needed,
        change: x.change ? describe(x.change as never, types, roomsOf.filter((l) => l.reservation_id === x.reservation_id)) : null })) };
    });
  }

  async handle(propertyId: string, id: string, i: z.infer<typeof S.HandleRequest>) {
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('guest_request').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Request not found' });
      if (cur.status === 'WITHDRAWN') throw new ConflictException({ code: 'ALREADY_ANSWERED', message: 'The guest has taken this back.' });
      if (isChange(cur.kind)) {          // a change to the booking is answered once: the booking may already be different because of the answer
        if (cur.status === 'DONE' || cur.status === 'DECLINED') throw new ConflictException({ code: 'ALREADY_ANSWERED', message: 'This has already been answered.' });
        if (i.status === 'DECLINED' && !i.staffNote) throw new HttpException({ code: 'NOTE_NEEDED', message: 'Tell the guest why, in a few words: they read it on their booking page.', field: 'staffNote' }, 422);
        // done means the booking was changed: only making the change says so, or the guest's page would show a cancellation (or new dates) that never happened
        if (i.status === 'DONE') throw new ConflictException({ code: 'USE_APPLY', message: 'Make the change the guest asked for: that changes the booking and marks this done.' });
      }
      await trx.updateTable('guest_request').set({ status: i.status, staff_note: i.staffNote ?? cur.staff_note, handled_by: currentTenant().actorId!, handled_at: new Date() as never }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'guest_request.handle', resourceType: 'reservation', resourceId: cur.reservation_id, propertyId, before: { status: cur.status }, after: { requestId: id, status: i.status } });
      return { id, status: i.status };
    });
  }
}

/** A guest's change in the words the desk needs: which rooms, which kind of room, and the figures the guest was shown. */
function describe(c: { ask: { kind: string; roomTypeId?: string; roomId?: string; roomIds?: string[]; [k: string]: unknown }; shown: unknown; applied?: unknown; askedAt: string }, types: Array<{ id: string; name: string }>, rooms: Array<{ id: string; name: string; number: string | null }>) {
  const label = (id: string) => { const k = rooms.findIndex((r) => r.id === id); return k < 0 ? null : { no: k + 1, type: rooms[k]!.name, number: rooms[k]!.number }; };
  const ids = c.ask.roomId ? [c.ask.roomId] : c.ask.roomIds ?? [];
  return { ...c, roomType: c.ask.roomTypeId ? types.find((t) => t.id === c.ask.roomTypeId)?.name ?? null : null, rooms: ids.map(label).filter((x) => x !== null) };
}
