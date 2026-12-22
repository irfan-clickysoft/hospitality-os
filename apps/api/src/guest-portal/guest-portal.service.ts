import { randomBytes } from 'node:crypto';
import { ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { fmt, type Trx } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { mediaUrl } from '../media/media.service.js';
import { readGuestInfo } from '../property-setup/guest-info.js';
import { PreCheckinService } from './pre-checkin.js';
import { GuestRoomService } from './room-service.js';
import { GuestProblemService } from './problems.js';
import type { GuestInstall } from './install.js';
import { requestNeeded } from './request-needed.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { usableAt } from '../payment-accounts/payment-accounts.service.js';
import { TaxService } from '../tax/tax.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import type * as S from './schemas.js';

const UUID = /^[0-9a-f]{32}$/;
const TOKEN = /^[0-9a-f]{32}-[0-9a-f]{32}$/;
const toUuid = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
const MAX_REQUESTS = 20, MAX_PER_HOUR = 6;
const OPEN = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

@Injectable()
export class GuestPortalService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(TaxService) private readonly tax: TaxService, @Inject(FolioService) private readonly folios: FolioService, @Inject(PreCheckinService) private readonly pre: PreCheckinService,
    @Inject(GuestRoomService) private readonly roomService: GuestRoomService, @Inject(GuestProblemService) private readonly problems: GuestProblemService) {}

  /**
   * What the stay costs the guest: each room's rate per night (nights at the same rate shown together), its discount, the taxes worked out the way the bill will charge them,
   * what has been paid and what is still owed. A stay billed to a company shows only that, since its rates are agreed with the company.
   */
  private async pricing(trx: Trx, r: Selectable<DB['reservation']>, live: Array<Selectable<DB['reservation_room']>>) {
    if (!live.length) return null;
    const cur = r.currency;
    if (r.company_id) {
      const c = await trx.selectFrom('company').select('name').where('id', '=', r.company_id).executeTakeFirst();
      return { billedTo: 'COMPANY' as const, company: c?.name ?? null };
    }
    const [nights, plans, folio] = await Promise.all([
      trx.selectFrom('stay_night').selectAll().where('reservation_room_id', 'in', live.map((l) => l.id)).orderBy('business_date').execute(),
      trx.selectFrom('rate_plan').select(['id', 'name', 'meal_plan']).where('id', 'in', [...new Set(live.map((l) => l.rate_plan_id))]).execute(),
      trx.selectFrom('folio').select('id').where('reservation_id', '=', r.id).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst(),
    ]);
    const taxBy = new Map<string, { code: string; rateBp: number; taxMinor: bigint }>();
    for (const n of nights) {
      const t = await this.tax.previewIn(trx, r.property_id, { date: n.business_date, residency: r.residency, lines: [{ txnCode: 'ROOM', netMinor: BigInt(n.room_minor) }, { txnCode: 'ROOM_EXTRAS', netMinor: BigInt(n.extras_minor) }, { txnCode: 'ROOM', netMinor: -BigInt(n.discount_minor) }] });
      for (const e of t.byCode) { const k = `${e.code}:${e.rateBp}`; const x = taxBy.get(k) ?? { code: e.code, rateBp: e.rateBp, taxMinor: 0n }; x.taxMinor += e.taxMinor; taxBy.set(k, x); }
    }
    const taxes = [...taxBy.values()].filter((e) => e.taxMinor !== 0n);
    const names = taxes.length ? await trx.selectFrom('tax_code').select(['code', 'name']).where('code', 'in', taxes.map((e) => e.code)).execute() : [];
    const rooms = live.map((l) => {
      const ns = nights.filter((n) => n.reservation_room_id === l.id); const plan = plans.find((p) => p.id === l.rate_plan_id);
      const periods: Array<{ from: string; to: string; nights: number; rate: bigint }> = [];
      for (const n of ns) {
        const rate = BigInt(n.room_minor) + BigInt(n.extras_minor); const d = String(n.business_date).slice(0, 10); const last = periods[periods.length - 1];
        if (last && last.rate === rate && last.to === d) { last.to = nextDay(d); last.nights++; } else periods.push({ from: d, to: nextDay(d), nights: 1, rate });
      }
      const sum = (f: (n: (typeof ns)[number]) => bigint) => ns.reduce((a, n) => a + f(n), 0n);
      const discount = sum((n) => BigInt(n.discount_minor));
      return { ratePlan: plan?.name ?? null, mealPlan: plan?.meal_plan ?? null, periods: periods.map((p) => ({ from: p.from, to: p.to, nights: p.nights, rate: fmt(p.rate, cur), amount: fmt(p.rate * BigInt(p.nights), cur) })),
        subtotal: fmt(sum((n) => BigInt(n.room_minor) + BigInt(n.extras_minor)), cur), discount: discount > 0n ? fmt(discount, cur) : null, total: fmt(sum((n) => BigInt(n.total_minor)), cur) };
    });
    const roomTotal = nights.reduce((a, n) => a + BigInt(n.total_minor), 0n); const taxTotal = taxes.reduce((a, e) => a + e.taxMinor, 0n);
    const pays = folio ? await trx.selectFrom('payment').select(['kind', 'status', 'amount_minor']).where('folio_id', '=', folio.id).where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']).execute() : [];
    const paid = pays.filter((p) => p.status === 'CAPTURED').reduce((a, p) => a + (p.kind === 'REFUND' ? -BigInt(p.amount_minor) : BigInt(p.amount_minor)), 0n);
    const checking = pays.filter((p) => p.status === 'PENDING_VERIFICATION' && p.kind !== 'REFUND').reduce((a, p) => a + BigInt(p.amount_minor), 0n);
    const balance = await this.folios.bookingOwedIn(trx, r.property_id, r.id, r.residency);
    const other = balance - (roomTotal + taxTotal - paid);                  // charges added to the bill during the stay, and any corrections to it
    const depositRequired = BigInt(r.deposit_required_minor);
    // the advance still needed to guarantee the booking: never more than what is missing once every payment so far is counted
    const outstanding = depositRequired - (paid > BigInt(r.deposit_paid_minor) ? paid : BigInt(r.deposit_paid_minor));
    return {
      billedTo: 'GUEST' as const, currency: cur, rooms,
      roomTotal: fmt(roomTotal, cur), taxes: taxes.map((e) => ({ name: names.find((x) => x.code === e.code)?.name ?? e.code, ratePercent: e.rateBp / 100, amount: fmt(e.taxMinor, cur) })), taxTotal: fmt(taxTotal, cur), total: fmt(roomTotal + taxTotal, cur),
      other: other !== 0n ? fmt(other, cur) : null, paid: fmt(paid, cur), checking: checking > 0n ? fmt(checking, cur) : null, balance: fmt(balance, cur),
      deposit: !(depositRequired > 0n && ['CONFIRMED', 'OPTION'].includes(r.status)) ? null : BigInt(r.deposit_paid_minor) >= depositRequired ? { required: fmt(depositRequired, cur), outstanding: null, received: true, dueBy: null }
        : r.at_risk && outstanding > 0n ? { required: fmt(depositRequired, cur), outstanding: fmt(outstanding, cur), received: false, dueBy: r.guarantee_deadline } : null,
    };
  }

  /** The private link's secret for staff to put in the message. Made on first use for bookings that pre-date the page. */
  async tokenFor(propertyId: string, reservationId: string) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['id', 'guest_token']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      if (r.guest_token) return { token: r.guest_token };
      const token = `${tenantId.replace(/-/g, '')}-${randomBytes(16).toString('hex')}`;
      await trx.updateTable('reservation').set({ guest_token: token }).where('id', '=', reservationId).execute();
      return { token };
    });
  }

  /** Runs `fn` as the hotel the link belongs to. The tenant comes from the token itself and is then enforced by row-level security like any other request. */
  async withToken<T>(token: string, fn: (reservationId: string) => Promise<T>): Promise<T> {
    if (!TOKEN.test(token)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
    const tenantId = toUuid(token.slice(0, 32));
    if (!UUID.test(token.slice(0, 32))) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
    return runWithTenant({ tenantId }, async () => {
      const found = await this.tdb.tx((trx) => trx.selectFrom('reservation').select('id').where('guest_token', '=', token).executeTakeFirst());
      if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This link is not valid' });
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
        trx.selectFrom('property').select(['name', 'city', 'maps_url', 'check_in_time', 'check_out_time', 'terms_text', 'phone', 'address', 'guest_info']).where('id', '=', r.property_id).executeTakeFirstOrThrow(),
        trx.selectFrom('guest').select('full_name').where('id', '=', r.guest_id).executeTakeFirstOrThrow(),
        trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute(),
        trx.selectFrom('guest_request').selectAll().where('reservation_id', '=', reservationId).orderBy('created_at').execute(),
      ]);
      const typeIds = [...new Set(lines.map((l) => l.room_type_id))];
      const [types, media, ams, assigns] = await Promise.all([
        typeIds.length ? trx.selectFrom('room_type').selectAll().where('id', 'in', typeIds).execute() : [],
        typeIds.length ? trx.selectFrom('room_type_media').selectAll().where('room_type_id', 'in', typeIds).orderBy('sort_order').orderBy('created_at').execute() : [],
        typeIds.length ? trx.selectFrom('room_type_amenity as x').innerJoin('amenity as a', 'a.id', 'x.amenity_id').select(['x.room_type_id', 'a.name_en', 'a.name_ur', 'a.category']).where('x.room_type_id', 'in', typeIds).execute() : [],
        trx.selectFrom('room_assignment as a').innerJoin('room as rm', 'rm.id', 'a.room_id').leftJoin('floor as f', 'f.id', 'rm.floor_id').select(['a.assignment_ref', 'rm.number', 'f.name as floor']).where('a.assignment_ref', 'in', lines.map((l) => l.id)).where('a.status', 'in', ['ASSIGNED', 'IN_HOUSE']).execute(),
      ]);
      const fb = await trx.selectFrom('guest_feedback').select('id').where('reservation_id', '=', reservationId).executeTakeFirst();
      const live = lines.filter((l) => !['CANCELLED', 'NO_SHOW'].includes(l.status));
      const shown = live.length ? live : lines;
      // what the branch tells its guests; the Wi-Fi only while someone on the booking is checked in
      const info = readGuestInfo(p.guest_info); const inHouse = lines.some((l) => l.status === 'CHECKED_IN');
      const stay = { callNumber: p.phone, whatsapp: info.whatsapp, address: p.address, mealTimes: info.mealTimes, houseRules: info.houseRules, parking: info.parking, goodToKnow: info.goodToKnow,
        wifi: inHouse ? info.wifi.map((w) => ({ label: w.label || null, network: w.network, password: w.password || null })) : null, wifiAtCheckIn: !inHouse && info.wifi.length > 0 && OPEN.includes(r.status) };
      const business = await trx.selectFrom('tenant').select(['slug', 'name']).where('id', '=', tenantId).executeTakeFirst();
      return {
        account: business ? { code: String(business.slug), business: business.name } : null,
        stay, preCheckin: await this.pre.forGuest(trx, reservationId), roomService: await this.roomService.forPage(trx, reservationId), problems: await this.problems.forPage(trx, reservationId),
        property: { name: p.name, city: p.city, mapsUrl: p.maps_url, checkInTime: String(p.check_in_time).slice(0, 5), checkOutTime: String(p.check_out_time).slice(0, 5), terms: p.terms_text },
        booking: { confirmationNo: r.confirmation_no, status: r.status, guestName: g.full_name, arrival: shown.map((l) => l.arrival).sort()[0] ?? null, departure: shown.map((l) => l.departure).sort().slice(-1)[0] ?? null,
          canRequest: OPEN.includes(r.status), specialRequests: r.special_requests },
        feedback: { canGive: lines.some((l) => l.status === 'CHECKED_OUT'), given: !!fb },
        pricing: await this.pricing(trx, r, live),
        rooms: shown.map((l) => {
          const t = types.find((x) => x.id === l.room_type_id)!; const a = assigns.find((x) => x.assignment_ref === l.id);
          return {
            roomType: { name: t.name, description: t.description, bedConfig: t.bed_config, sizeSqm: t.size_sqm, maxOccupancy: t.max_occupancy },
            adults: l.adults, children: l.children, arrival: l.arrival, departure: l.departure, status: l.status, policy: l.policy,
            roomNumber: a?.number ?? null, floor: a?.floor ?? null,
            amenities: ams.filter((x) => x.room_type_id === t.id).map((x) => ({ en: x.name_en, ur: x.name_ur, category: x.category })),
            media: media.filter((m) => m.room_type_id === t.id).map((m) => ({ kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), caption: m.caption })),
          };
        }),
        slips: (await trx.selectFrom('payment_slip').select(['id', 'status', 'claimed_amount_minor', 'reference', 'reject_reason', 'submitted_at']).where('reservation_id', '=', reservationId).where('source', '=', 'GUEST').orderBy('submitted_at').execute())
          .map((x) => ({ id: x.id, status: x.status, claimed: x.claimed_amount_minor === null ? null : fmt(x.claimed_amount_minor, r.currency), reference: x.reference, rejectReason: x.reject_reason, submittedAt: x.submitted_at })),
        // the hotel accounts a guest can pay into, so the slip says which one: bank, title and the last four digits only, never the full number
        payInto: (await trx.selectFrom('payment_account').select(['id', 'name', 'bank_name', 'account_title', sql<string | null>`coalesce(last4, right(account_number, 4), right(iban, 4))`.as('last4')])
          .where('kind', '=', 'BANK').where('status', '=', 'ACTIVE').where('currency', '=', r.currency).where(usableAt(r.property_id)).orderBy('name').execute())
          .map((a) => ({ id: a.id, bankName: a.bank_name ?? a.name, title: a.account_title, last4: a.last4 })),
        requests: reqs.map((q) => ({ id: q.id, kind: q.kind, neededOn: q.needed_on, neededTime: q.needed_time, flightNo: q.flight_no, passengers: q.passengers, note: q.note, status: q.status, staffNote: q.staff_note, createdAt: q.created_at })),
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

  async request(reservationId: string, i: z.infer<typeof S.GuestRequest>) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['id', 'property_id', 'status', 'confirmation_no']).where('id', '=', reservationId).forUpdate().executeTakeFirstOrThrow();
      if (!OPEN.includes(r.status)) throw new ConflictException({ code: 'BOOKING_CLOSED', message: 'This booking is no longer open for requests. Please call the hotel.' });
      const mine = await trx.selectFrom('guest_request').select(['created_at']).where('reservation_id', '=', reservationId).execute();
      if (mine.length >= MAX_REQUESTS || mine.filter((q) => Date.now() - new Date(q.created_at as never).getTime() < 3_600_000).length >= MAX_PER_HOUR) {
        throw new ConflictException({ code: 'TOO_MANY_REQUESTS', message: 'You have sent several requests already. Please call the hotel for anything urgent.' });
      }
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
        .select(['q.id', 'q.reservation_id', 'q.kind', 'q.needed_on', 'q.needed_time', 'q.flight_no', 'q.passengers', 'q.note', 'q.status', 'q.staff_note', 'q.created_at', 'r.confirmation_no', 'r.status as booking_status', 'g.full_name', needed.as('needed')])
        .where('q.property_id', '=', propertyId);
      if (q.status === 'OPEN') b = b.where('q.status', 'in', ['NEW', 'ACKNOWLEDGED']).where(needed);
      if (q.reservationId) b = b.where('q.reservation_id', '=', q.reservationId);
      const rows = await b.orderBy('q.created_at', 'desc').limit(200).execute();
      return { items: rows.map((x) => ({ id: x.id, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guestName: x.full_name, kind: x.kind, neededOn: x.needed_on, neededTime: x.needed_time, flightNo: x.flight_no, passengers: x.passengers, note: x.note, status: x.status, staffNote: x.staff_note, createdAt: x.created_at, bookingStatus: x.booking_status, needed: x.needed })) };
    });
  }

  async handle(propertyId: string, id: string, i: z.infer<typeof S.HandleRequest>) {
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('guest_request').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Request not found' });
      await trx.updateTable('guest_request').set({ status: i.status, staff_note: i.staffNote ?? cur.staff_note, handled_by: currentTenant().actorId!, handled_at: new Date() as never }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'guest_request.handle', resourceType: 'reservation', resourceId: cur.reservation_id, propertyId, before: { status: cur.status }, after: { requestId: id, status: i.status } });
      return { id, status: i.status };
    });
  }
}
