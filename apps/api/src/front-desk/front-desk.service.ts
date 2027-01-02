import { ConflictException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays, diffDays, hoursBeforeArrival, nightsOf } from '@hos/domain-types';
import { homeCountry } from '../common/home-country.js';
import { ComplianceService } from '../compliance/compliance.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { SecretBox } from '../common/secret-box.js';
import { TenantDb } from '../db/tenant-db.js';
import { residencyOf } from '../guests/schemas.js';
import { FolioService, fmt } from '../folio/folio.service.js';
import { PaymentsService } from '../folio/payments.service.js';
import { GuestsService } from '../guests/guests.service.js';
import { foodChangesRoom, foodFollows, foodList, openFood } from '../fnb/open-food.js';
import { laundryFollows, laundryList, openLaundry } from '../housekeeping/guest-laundry.js';
import { arrivalDay, chargedUntil, datedByCalendar, leavingChoices, leavingDates, openFrom } from '../folio/leaving-date.js';
import { openRefundTotal } from '../folio/refund-request-view.js';
import { HousekeepingService } from '../housekeeping/housekeeping.service.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { AvailabilityError, InventoryService } from '../inventory/inventory.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { promoNights } from '../rates/sales-controls.js';
import { RatesService } from '../rates/rates.service.js';
import { QuoteRequest } from '../rates/schemas.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { assertNoOpenAlerts } from '../reservations/alerts.js';
import { agentIdOn } from '../reservations/agents.js';
import { nextStatus } from '../reservations/state-machine.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { heldLastNight, resolveHolds } from '../night-audit/late-arrivals.js';
import { evaluateCard, noMatrix, suggestGuestType, type CardPerson, type DocumentKey, type GuestType } from '../registration/rules.js';
import { toCsv } from '../reports/csv.js';
import { TimingFeesService } from './timing-fees.service.js';
import { DEFAULT_RULES } from './registration-card.js';
import { notReady } from '../housekeeping/status.js';
import { idHash, last4, maskId, normaliseIdNumber, type IdType } from './id-documents.js';
import { PreCheckinService } from '../guest-portal/pre-checkin.js';
import { parseRule, percentFor, share } from './short-stay.js';
import { readSnap, withoutArrivalParts } from '../rates/package-split.js';
import type * as S from './schemas.js';
import { callOffMoves } from './move-calloff.js';

type Trx = Transaction<DB>;
type Occupant = z.infer<typeof S.Occupant>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
/** A step only a member of staff may take: a guest checking themselves in or out on their booking page (no one signed in) is sent to the desk. */
const staffOnly = (userId: string | null): string => { if (!userId) throw fail(409, 'SEE_DESK', 'This needs someone at the front desk'); return userId; };
type Amt = { amount: string; currency: string };
/** The parts of a priced option the stay-on uses. */
type StayOnOption = { roomType: { id: string }; plan: { id: string }; quoteToken: string | null; nights: Array<{ date: string; total: string; payable: string }>; subtotal: Amt; discount: { pct: number; amount: string; status: 'APPLIED' | 'APPROVAL_REQUIRED' } | null;
  totalExTax: Amt; taxTotal: Amt; totalIncTax: Amt; reasons: Array<{ code: string; message: string }> };

@Injectable()
export class FrontDeskService {
  private readonly box = SecretBox.fromEnv();
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(ReservationsService) private readonly res: ReservationsService,
    @Inject(RatesService) private readonly rates: RatesService,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(HousekeepingService) private readonly hk: HousekeepingService,
    @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(TimingFeesService) private readonly timing: TimingFeesService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ComplianceService) private readonly compliance: ComplianceService,
    @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PreCheckinService) private readonly pre: PreCheckinService,
    @Inject(GuestsService) private readonly guests: GuestsService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
  ) {}

  /** The day a guest who arrives now is booked from: today, also while last night's audit has not been run. */
  private arrivalDay(p: { business_date: string; timezone: string }) { return arrivalDay({ businessDate: p.business_date, timezone: p.timezone, now: this.clock.now() }); }
  private aad(lineId: string) { return `${currentTenant().tenantId}:${lineId}`; }
  private async needOverride(userId: string, propertyId: string) {
    await this.res.requirePermission(userId, 'frontdesk.override_room', propertyId);
    await this.res.requireFreshMfa();
  }

  /** Validates the registration card and returns the canonical occupants. Foreign guests must be registered with a passport. */
  private checkOccupants(occupants: Occupant[], line: { adults: number; children: number }, residency: 'RESIDENT' | 'NON_RESIDENT', bd: string, home: string): Array<Occupant & { canonical: string | null; primary: boolean }> {
    const primaries = occupants.filter((o) => o.isPrimary).length;
    if (primaries > 1) throw fail(422, 'ID_INVALID', 'Only one guest can be the primary guest');
    const list = occupants.map((o, k) => {
      let canonical: string | null = null;
      if (o.idType && o.idNumber) {
        try { canonical = normaliseIdNumber(o.idType, o.idNumber); } catch (e) { throw fail(422, 'ID_INVALID', `${o.fullName}: ${(e as { response?: { message?: string } }).response?.message ?? 'the ID number is not valid'}`); }
      }
      return { ...o, canonical, primary: primaries === 0 ? k === 0 : o.isPrimary };
    });
    const adults = list.filter((o) => o.ageGroup === 'ADULT').length;
    if (adults < 1) throw fail(422, 'ID_INVALID', 'At least one adult must be registered');
    if (adults > line.adults || list.length > line.adults + line.children) throw fail(422, 'OCCUPANCY_EXCEEDED', `This room is booked for ${line.adults} adult(s) and ${line.children} child(ren). Change the booking first to add more guests.`);
    const seen = new Set<string>();
    for (const o of list) { if (!o.canonical) continue; const k = `${o.idType}:${o.canonical}`; if (seen.has(k)) throw fail(422, 'ID_INVALID', 'The same identity document is entered twice'); seen.add(k); }
    const main = list.find((o) => o.primary)!;
    if (main.ageGroup !== 'ADULT') throw fail(422, 'ID_INVALID', 'The primary guest must be an adult');
    if (!main.canonical) throw fail(422, 'ID_REQUIRED', 'The main guest\'s ID is needed. Other family members may share it.');
    if (residency === 'NON_RESIDENT' && main.idType !== 'PASSPORT') throw fail(422, 'PASSPORT_REQUIRED', 'Foreign guests are registered with their passport');
    if (residency === 'RESIDENT' && main.nationality && main.nationality !== home) throw fail(422, 'RESIDENCY_MISMATCH', 'This booking is on the local (resident) rate but the primary guest is a foreign national. Re-book on the international rate.');
    for (const o of list) if (o.idExpiry && o.idType === 'PASSPORT' && o.idExpiry < bd) throw fail(422, 'ID_EXPIRED', `${o.fullName}'s passport has expired`);
    return list;
  }

  /** The kind of guest of each person and how complete their card is, by the hotel's document matrix. */
  private evaluateRegistration(list: Array<Occupant & { canonical: string | null; primary: boolean }>, corporate: boolean, nicopAloneOk: boolean, home: string) {
    if (home !== 'PK') return noMatrix(list.map((o) => o.fullName));
    const people: CardPerson[] = list.map((o, k) => {
      const g = o.guardianIndex;
      return { name: o.fullName, ageGroup: o.ageGroup, guestType: (o.guestType ?? suggestGuestType({ nationality: o.nationality, ageGroup: o.ageGroup, idType: o.idType })) as GuestType, hasId: !!o.canonical, documents: o.documents as CardPerson['documents'], foreign: o.foreign ?? null,
        hasGuardian: g !== null && g !== undefined && g !== k && !!list[g] && list[g]!.ageGroup === 'ADULT' && !!list[g]!.canonical, idExpiry: o.idExpiry ?? null };
    });
    return evaluateCard(people, { corporate, nicopAloneOk });
  }

  private async liveAssignment(trx: Trx, lineId: string) {
    return trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['a.id as assignmentId', 'a.room_id', 'a.status', 'a.stay_range', 'r.number', 'r.hk_status'])
      .where('a.assignment_ref', '=', lineId).where('a.status', 'in', ['ASSIGNED', 'IN_HOUSE']).executeTakeFirst();
  }
  /** The room must be usable right now: active, not blocked for the rest of the stay, not still occupied, and clean. */
  /** `continuing`: the guest is already in this room (moving onto a booking of their own), so it need not be freshly cleaned. */
  private async checkRoomReady(trx: Trx, propertyId: string, roomId: string, lineId: string, bd: string, departure: string, allowNotReady: boolean, userId: string | null, continuing = false) {
    const room = await trx.selectFrom('room').select(['id', 'number', 'status', 'hk_status']).where('id', '=', roomId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!room) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room not found' });
    if (room.status !== 'ACTIVE') throw fail(422, 'ROOM_INACTIVE', 'This room is retired');
    const blocked = await trx.selectFrom('room_block').select('id').where('room_id', '=', roomId).where('cancelled_at', 'is', null).where('start_date', '<', departure).where('end_date', '>', bd).executeTakeFirst();
    if (blocked) throw fail(409, 'ROOM_BLOCKED', `Room ${room.number} is out of order / out of service during this stay`);
    const occupied = (await sql<{ no: string }>`SELECT r.confirmation_no AS no FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${roomId} AND a.status = 'IN_HOUSE' AND a.assignment_ref <> ${lineId} LIMIT 1`.execute(trx)).rows[0];
    if (occupied) throw fail(409, 'ROOM_OCCUPIED', `Room ${room.number} still has a guest in it (booking ${occupied.no}). Check that guest out first.`);
    // a guest who came last night while the audit is late: the room must not be one that another guest slept in last night and left this morning
    const slept = (await sql<{ no: string }>`SELECT r.confirmation_no AS no FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${roomId} AND a.status = 'ENDED' AND a.end_reason = 'CHECK_OUT' AND a.assignment_ref <> ${lineId}
        AND l.status = 'CHECKED_OUT' AND l.kept_from < ${departure}::date AND l.kept_to > ${bd}::date LIMIT 1`.execute(trx)).rows[0];
    if (slept) throw fail(409, 'ROOM_SLEPT_IN', `A guest of booking ${slept.no} slept in room ${room.number} on the night of ${bd}, which the night audit has not closed yet. Choose another room.`);
    if (!continuing && notReady(room.hk_status)) {
      if (!allowNotReady) throw fail(409, 'ROOM_NOT_READY', `Room ${room.number} has not been cleaned yet`, { roomId, hkStatus: room.hk_status });
      await this.needOverride(staffOnly(userId), propertyId);
    }
    return room;
  }

  // ───────────── check-in ─────────────
  async checkIn(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.CheckIn>) {
    return this.tdb.tx(async (trx) => {
      const flags = await this.checkInIn(trx, propertyId, id, lineId, userId, i);
      return { ...(await this.res.detail(trx, propertyId, id)), checkIn: flags };
    });
  }

  /** `userId` is null when the guest checks themselves in on their booking page (D3): every step that needs a member of staff then refuses. */
  async checkInIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string | null, i: { roomId?: string; occupants: Occupant[]; purposeOfVisit?: string | null; allowNotReady: boolean; complianceApproval?: { reason: string }; walkIn?: boolean; /** set for a guest who moves onto a booking of their own: the day it starts */ continuing?: string }) {
    const p = await this.res.prop(trx, propertyId);
    const { res, lines } = await this.res.load(trx, propertyId, id, true);
    const line = lines.find((l) => l.id === lineId);
    if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
    nextStatus(line.status, 'CHECK_IN');                                                  // 409 INVALID_STATE_TRANSITION unless CONFIRMED
    await assertNoOpenAlerts(trx, id, 'CHECK_IN');
    if (!i.walkIn && !i.continuing) await this.timing.require(trx, propertyId, line as never, 'EARLY_CHECKIN');          // an early arrival the property charges for is charged or waived first (a same-day walk-in is booked as arriving now)
    // a booking for today can be checked in although last night's audit has not been run: the stay then starts today, and last night is not charged.
    // A stay whose first night is a day the audit has not reached yet (two or more audits late: a guest who came on a day still open) starts on its own arrival,
    // so that the audit of that day charges it and its check-in can no longer be undone once that day is closed
    const today = i.continuing ?? this.arrivalDay(p);
    const bd = line.arrival <= p.business_date ? p.business_date : !i.continuing && line.arrival < today ? line.arrival : today;
    if (bd < line.arrival) throw fail(422, 'TOO_EARLY', `This booking arrives on ${line.arrival}. Change the arrival date first.`);
    const held = bd > line.arrival && await heldLastNight(trx, lineId, bd);                // the night audit kept the room for this late arrival and charged last night
    if (bd > line.departure || (bd === line.departure && !held)) throw fail(422, 'STAY_ENDED', `This booking's departure date (${line.departure}) has passed. Extend the stay first.`);
    const guest = await this.guestOf(trx, res.guest_id);
    if (guest.do_not_rent) throw fail(422, 'GUEST_BLOCKED', 'This guest is flagged "do not rent". Ask a manager.');
    const home = await homeCountry(trx);
    const occupants = this.checkOccupants(await this.applyPreCheckin(trx, id, userId, await this.applyIdOnFile(trx, res.guest_id, bd, i.occupants)), line, res.residency, bd, home);
    const registration = this.evaluateRegistration(occupants, !!res.company_id, p.nicop_alone_ok, home);
    if (p.registration_strict && !registration.complete) throw fail(422, 'REGISTRATION_INCOMPLETE', `The registration card is incomplete: ${registration.people.filter((x) => x.missing.length).map((x) => x.name).join(', ')}. Complete it, or ask a manager to switch off strict registration.`, { registration });

    // compliance rules for the people actually arriving: blocked, held for approval, a document the main guest must show, tasks to do
    const mainOcc = occupants.find((o) => o.primary)!;
    const cctx = { propertyId, stage: 'CHECK_IN' as const, nationality: mainOcc.nationality ?? guest.nationality ?? null, residency: res.residency as 'RESIDENT' | 'NON_RESIDENT', guests: occupants.length, nights: nightsOf(line.arrival, line.departure).length, businessDate: bd };
    const enforced = await this.compliance.enforce(trx, cctx, userId, id, i.complianceApproval);
    this.compliance.assertDocuments(enforced.matches, mainOcc.idType!);

    const current = await this.liveAssignment(trx, lineId);
    const roomId = i.roomId ?? current?.room_id;
    if (!roomId) throw fail(422, 'ROOM_REQUIRED', 'Choose a room for this guest');
    if (current && roomId !== current.room_id) await this.res.endAssignment(trx, lineId, 'REASSIGNED');
    if (!current || roomId !== current.room_id) await this.res.assignIn(trx, propertyId, line, roomId, 'CHECK_IN');
    const room = await this.checkRoomReady(trx, propertyId, roomId, lineId, bd, line.departure, i.allowNotReady, userId, !!i.continuing);

    const tenantId = currentTenant().tenantId;
    const ids: string[] = [];
    for (const [k, o] of occupants.entries()) {
      const row = await trx.insertInto('stay_guest').values({ tenant_id: tenantId, property_id: propertyId, reservation_room_id: lineId, full_name: o.fullName, is_primary: o.primary, age_group: o.ageGroup,
        id_type: o.idType ?? null, id_number_sealed: o.canonical ? this.box.seal(o.canonical, this.aad(lineId)) : null, id_last4: o.canonical ? last4(o.canonical) : null, id_hash: o.canonical ? idHash(o.idType!, o.canonical) : null, nationality: o.nationality ?? null, id_expiry: o.idExpiry ?? null, created_by: userId,
        guest_type: registration.people[k]!.guestType, documents: JSON.stringify(o.documents ?? {}), foreign_details: o.foreign ? JSON.stringify(o.foreign) : null, relationship: o.primary ? null : (o.relationship?.trim() || null) } as never).returning('id').executeTakeFirstOrThrow();
      ids.push(row.id);
    }
    if (i.purposeOfVisit?.trim()) await trx.updateTable('reservation_room').set({ purpose_of_visit: i.purposeOfVisit.trim() }).where('tenant_id', '=', tenantId).where('id', '=', lineId).execute();
    for (const [k, o] of occupants.entries()) {
      const g = o.guardianIndex;
      if (g !== null && g !== undefined && g !== k && ids[g]) await trx.updateTable('stay_guest').set({ guardian_id: ids[g] } as never).where('id', '=', ids[k]!).execute();
    }
    const main = occupants.find((o) => o.primary)!;
    if (!guest.nationality && main.nationality) await trx.updateTable('guest').set({ nationality: main.nationality, version: sql`version + 1` as never }).where('id', '=', guest.id).execute();

    await this.res.transition(trx, propertyId, id, 'CHECK_IN', { reason: 'Checked in', lineIds: [lineId], userId });
    const at = new Date(this.clock.now());
    await trx.updateTable('reservation_room').set({ checked_in_at: at, checked_in_business_date: bd }).where('id', '=', lineId).execute();
    await this.folios.ensureGuestFolio(trx, propertyId, id);
    await trx.updateTable('reservation').set({ at_risk: false }).where('id', '=', id).where('at_risk', '=', true).execute();          // a guest who has arrived is no longer a no-show risk
    await trx.updateTable('room_assignment').set({ status: 'IN_HOUSE' }).where('assignment_ref', '=', lineId).where('status', '=', 'ASSIGNED').execute();
    await resolveHolds(trx, lineId, 'ARRIVED', at);

    const early = bd === line.arrival && hoursBeforeArrival(line.arrival, p.check_in_time, p.timezone, this.clock.now()) > 0;
    const lateArrival = bd > line.arrival;
    await this.res.history(trx, propertyId, id, { lineId, action: 'CHECK_IN_DETAILS', details: { room: room.number, occupants: occupants.length, early, lateArrival, byCalendar: datedByCalendar({ businessDate: p.business_date, timezone: p.timezone, now: this.clock.now() }), ...(held ? { heldNight: true } : {}), ...(bd !== p.business_date || bd !== today ? { arrivedOn: bd, businessDate: p.business_date, today } : {}) } });
    await this.audit.record(trx, { action: 'frontdesk.check_in', resourceType: 'reservation', resourceId: id, propertyId, after: { room: room.number, occupants: occupants.length, early, lateArrival, ...(held ? { heldNight: true } : {}), notReadyOverride: !i.continuing && room.hk_status === 'DIRTY', ...(i.continuing ? { continuing: true } : {}), ...(bd !== p.business_date || bd !== today ? { arrivedOn: bd, businessDate: p.business_date, today } : {}) } });
    const complianceHits = await this.compliance.record(trx, cctx, userId, id, enforced);
    return { room: { id: room.id, number: room.number }, earlyCheckIn: early, lateArrival, occupants: occupants.length, compliance: complianceHits, registration };
  }

  /** The ID this guest showed on a recent stay and that has not expired: the newest main-guest document of their earlier bookings. */
  private async idOnFileRow(trx: Trx, guestId: string, businessDate: string) {
    return sql<{ stay_guest_id: string; line_id: string; full_name: string; id_type: IdType; sealed: string; expiry: string | null; nationality: string | null; last4: string }>`
      SELECT s.id AS stay_guest_id, l.id AS line_id, s.full_name, s.id_type, s.id_number_sealed AS sealed, s.id_expiry::text AS expiry, s.nationality, s.id_last4 AS last4
      FROM stay_guest s JOIN reservation_room l ON l.tenant_id = s.tenant_id AND l.id = s.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.guest_id = ${guestId} AND s.is_primary AND s.voided_at IS NULL AND s.id_type IS NOT NULL AND s.id_number_sealed IS NOT NULL AND (s.id_expiry IS NULL OR s.id_expiry >= ${businessDate}::date)
      ORDER BY s.created_at DESC LIMIT 1`.execute(trx).then((x) => x.rows[0] ?? null);
  }
  /** For the check-in screen: whether there is an ID on file for a returning guest, shown masked (the number itself never leaves the server until it is used). */
  async idOnFile(propertyId: string, guestId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId); const r = await this.idOnFileRow(trx, guestId, p.business_date);
      return r ? { found: true, fullName: r.full_name, idType: r.id_type, masked: maskId(r.id_type, r.last4), expiry: r.expiry, nationality: r.nationality } : { found: false };
    });
  }
  /** Replaces "use the ID on file" with the stored document, after checking it is the same person's and has not expired. */
  private async applyIdOnFile(trx: Trx, guestId: string, businessDate: string, occupants: Occupant[]): Promise<Occupant[]> {
    if (!occupants.some((o) => o.useIdOnFile)) return occupants;
    const row = await this.idOnFileRow(trx, guestId, businessDate);
    return Promise.all(occupants.map(async (o, k) => {
      if (!o.useIdOnFile) return o;
      const main = o.isPrimary || (k === 0 && !occupants.some((x) => x.isPrimary));
      if (!main) throw fail(422, 'ID_ON_FILE_MAIN_ONLY', 'Only the main guest’s ID on file can be used.');
      if (!row) throw fail(422, 'ID_ON_FILE_NOT_FOUND', 'There is no valid ID on file for this guest (it may have expired). Enter the ID.');
      if (row.full_name.trim().toLowerCase() !== o.fullName.trim().toLowerCase()) throw fail(422, 'ID_ON_FILE_NAME', `The ID on file belongs to ${row.full_name}. Use the same name, or enter this guest’s own ID.`);
      return { ...o, idType: row.id_type, idNumber: this.box.open(row.sealed, this.aad(row.line_id)), idExpiry: o.idExpiry ?? row.expiry, nationality: o.nationality ?? row.nationality } as Occupant;
    }));
  }

  /** People the desk took from the guest's pre-check-in: the ID number they sent is filled in here, on the server, so the full number never travels to the desk's screen. */
  private async applyPreCheckin(trx: Trx, reservationId: string, userId: string | null, occupants: Occupant[]): Promise<Occupant[]> {
    const wanted = occupants.flatMap((o) => (o.fromPreCheckin !== null && o.fromPreCheckin !== undefined && !o.idNumber && !o.useIdOnFile ? [o.fromPreCheckin] : []));
    if (!wanted.length) return occupants;
    if (new Set(wanted).size !== wanted.length) throw fail(422, 'ID_INVALID', 'The same person from the guest\'s details is on the card twice');
    const ids = await this.pre.idsForCheckIn(trx, reservationId, wanted, userId);
    return occupants.map((o) => {
      const x = o.fromPreCheckin !== null && o.fromPreCheckin !== undefined && !o.idNumber && !o.useIdOnFile ? ids.get(o.fromPreCheckin) : undefined;
      return x ? { ...o, idType: x.idType, idNumber: x.idNumber, nationality: o.nationality ?? x.nationality, idExpiry: o.idExpiry ?? x.idExpiry } as Occupant : o;
    });
  }

  private async guestOf(trx: Trx, guestId: string) {
    return trx.selectFrom('guest').select(['id', 'nationality', 'do_not_rent', 'residency']).where('id', '=', guestId).executeTakeFirstOrThrow();
  }

  async undoCheckIn(propertyId: string, id: string, lineId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const { lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      nextStatus(line.status, 'UNDO_CHECK_IN');
      if (!line.checked_in_business_date || line.checked_in_business_date < p.business_date) throw fail(422, 'TOO_LATE', 'A check-in can only be undone on the day it happened');
      const food = await openFood(trx, id, lineId, true); const all = [...food.toApprove, ...food.open];       // otherwise the kitchen cooks for a room with nobody in it
      if (all.length) throw fail(409, 'FOOD_ON_THE_WAY', `The kitchen still has an order for this room: ${foodList(all)}. Cancel it under Kitchen, or mark it as delivered, and then undo the check-in.`, { food: all });
      const bags = await openLaundry(trx, lineId, true);                                                      // a bag taken for a stay that then never was would have no bill to go on
      if (bags.length) throw fail(409, 'LAUNDRY_OPEN', `A laundry ticket is still open for this room: ${laundryList(bags)}. Hand it back or cancel it under Housekeeping, Guest laundry, and then undo the check-in.`, { laundry: bags });
      await this.res.transition(trx, propertyId, id, 'UNDO_CHECK_IN', { reason, lineIds: [lineId], userId });
      // a night the audit held for this late arrival stays charged: the room is still kept for them. Only a night charged after the check-in comes off (after a reopened day)
      const lastHeld = (await trx.selectFrom('late_arrival_hold').select(sql<string | null>`max(business_date)::text`.as('d')).where('reservation_room_id', '=', lineId).where('outcome', '=', 'ARRIVED').executeTakeFirst())?.d ?? null;
      await resolveHolds(trx, lineId, 'HELD', new Date(this.clock.now()));
      await this.folios.reverseNightsFromIn(trx, propertyId, id, lineId, lastHeld ? addDays(lastHeld, 1) : line.arrival, userId, `Check-in undone: ${reason}`);
      await trx.updateTable('room_assignment').set({ status: 'ASSIGNED' }).where('assignment_ref', '=', lineId).where('status', '=', 'IN_HOUSE').execute();
      await trx.updateTable('stay_guest').set({ voided_at: new Date(this.clock.now()) }).where('reservation_room_id', '=', lineId).where('voided_at', 'is', null).execute();
      await trx.updateTable('reservation_room').set({ checked_in_at: null, checked_in_business_date: null }).where('id', '=', lineId).execute();
      return this.res.detail(trx, propertyId, id);
    });
  }

  // ───────────── short stay ─────────────
  /** A guest who checks in and leaves on the same day, before the booked departure, has had a short stay rather than a night: what that costs under the property's rule. The day they came in may be ahead of the open business date (the audit was late). */
  private async shortStay(trx: Trx, propertyId: string, line: { id: string; arrival: string; departure: string; status: string; checked_in_at: Date | string | null; checked_in_business_date: string | null }, bd: string, leaves: string) {
    const p = await trx.selectFrom('property').select(['short_stay_rule', 'currency', 'timezone']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const rule = parseRule(p.short_stay_rule);
    const came = line.checked_in_business_date;
    const eligible = line.status === 'CHECKED_IN' && !!line.checked_in_at && !!came && came >= bd && came === line.arrival && came < line.departure;
    if (!eligible) return { eligible: false as const, rule, currency: p.currency };
    // a guest the desk entered after their first night was over (came last night, entered this morning while the audit was late): the hours since they were
    // entered are not the hours they stayed, and the walk-in was told the night is charged
    if (arrivalDay({ businessDate: String(came).slice(0, 10), timezone: p.timezone, now: new Date(line.checked_in_at!).getTime() }) > line.arrival) return { eligible: false as const, rule, currency: p.currency };
    const night = await trx.selectFrom('stay_night').select(['room_minor', 'extras_minor', 'discount_minor', 'total_minor']).where('reservation_room_id', '=', line.id).where('business_date', '=', line.arrival).executeTakeFirst();
    if (!night) return { eligible: false as const, rule, currency: p.currency };
    const hours = Math.max(0, (this.clock.now() - new Date(line.checked_in_at!).getTime()) / 3_600_000);
    const percent = percentFor(rule, hours);
    if (leaves > came && percent >= 100) return { eligible: false as const, rule, currency: p.currency };       // past midnight it is a night's stay, unless the branch's own steps charge less for so few hours
    return { eligible: true as const, rule, currency: p.currency, hours, night, total: BigInt(night.total_minor), percent };
  }
  async checkOutPreview(propertyId: string, id: string, lineId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const { lines } = await this.res.load(trx, propertyId, id);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const s = await this.shortStay(trx, propertyId, line as never, p.business_date, (await leavingDates(trx, propertyId, [lineId], this.clock.now())).get(lineId)!);
      const food = await openFood(trx, id, lines.some((l) => l.id !== lineId && l.status === 'CHECKED_IN') ? lineId : null);
      const dayUse = line.day_use_from ? { from: String(line.day_use_from).slice(0, 5), to: String(line.day_use_to).slice(0, 5) } : null;   // priced for its hours already: no short-stay choice
      const laundryOpen = await openLaundry(trx, lineId);
      if (!s.eligible || dayUse) return { eligible: false, rule: s.rule, foodToApprove: food.toApprove, foodOpen: food.open, laundryOpen, dayUse };
      return { eligible: true, rule: s.rule, foodToApprove: food.toApprove, foodOpen: food.open, laundryOpen, hoursStayed: Math.round(s.hours * 10) / 10, night: fmt(s.total, s.currency), default: s.rule ? 'RULE' : 'FULL_NIGHT',
        options: [...(s.rule ? [{ mode: 'RULE', percent: s.percent, charge: fmt(share(s.total, s.percent), s.currency) }] : []), { mode: 'FULL_NIGHT', percent: 100, charge: fmt(s.total, s.currency) }] };
    });
  }

  // ───────────── check-out ─────────────
  async checkOut(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.CheckOut>) {
    return this.tdb.tx((trx) => this.checkOutIn(trx, propertyId, id, lineId, userId, i));
  }
  /** A check-out inside a transaction the caller holds; `userId` null for a guest checking out on their booking page (D3). */
  checkOutTx(trx: Trx, propertyId: string, id: string, lineId: string, userId: string | null, i: z.infer<typeof S.CheckOut>) { return this.checkOutIn(trx, propertyId, id, lineId, userId, i); }
  /** `continuing`: the guest stays in the room on a booking of their own (a stay-on after a group), so there is no late check-out fee, the room is not marked for cleaning, and food still on its way goes with them. */
  private async checkOutIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string | null, i: z.infer<typeof S.CheckOut>, continuing = false) {
    {
      const p = await this.res.prop(trx, propertyId);
      const bd = p.business_date;
      const { lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      nextStatus(line.status, 'CHECK_OUT');
      await assertNoOpenAlerts(trx, id, 'CHECK_OUT');
      // food goes on the bill when it is handed over; once the guest has left and the bill is closed, nobody can put it there
      const food = await openFood(trx, id, lines.some((l) => l.id !== lineId && l.status === 'CHECKED_IN') ? lineId : null, true);
      if (food.toApprove.length) throw fail(409, 'FOOD_TO_APPROVE', `${foodList(food.toApprove)} from the kitchen still waits for approval. The head chef or a manager approves or refuses it first, or it is cancelled under Kitchen.`, { food: food.toApprove });
      if (food.open.length && !continuing) throw fail(409, 'FOOD_OPEN', `${foodList(food.open)} from the kitchen is not on the bill yet. Say at check-out whether the guest had it, or cancel it under Kitchen.`, { food: food.open });
      // a bag of laundry goes on the bill when it is handed back; a guest who stays on in the room on their own booking takes it with them
      if (!continuing) {
        const bags = await openLaundry(trx, lineId, true);
        if (bags.length) throw fail(409, 'LAUNDRY_OPEN', `Laundry ${laundryList(bags)} for room ${bags[0]!.room} is not on the bill yet. Hand it back, which charges it, or cancel it under Housekeeping, Guest laundry.`, { laundry: bags });
      }
      // a correction the desk asked for is decided before the guest pays and goes: afterwards the bill is closed and the guest has paid the wrong amount.
      // The bills are locked first, so that a correction asked for in the same moment is either seen here or finds the bill closed.
      if (!continuing) {
        const bills = (await trx.selectFrom('folio').select('id').where('reservation_id', '=', id).where('status', '<>', 'VOID').forUpdate().execute()).map((x) => x.id);
        const others = lines.some((l) => l.id !== lineId && l.status === 'CHECKED_IN');
        const waiting = bills.length ? await trx.selectFrom('bill_correction as c').innerJoin('folio_posting as p', 'p.id', 'c.posting_id').select('c.seq')
          .where('c.folio_id', 'in', bills).where('c.status', '=', 'REQUESTED').$if(others, (q) => q.where('p.reservation_room_id', '=', lineId)).orderBy('c.seq').execute() : [];
        if (waiting.length) {
          const nos = waiting.map((x) => `BCR-${String(x.seq).padStart(4, '0')}`);
          throw fail(409, 'CORRECTION_WAITING', `${nos.join(', ')} on this bill still ${nos.length > 1 ? 'wait' : 'waits'} for a decision. Branch finance or a manager approves or refuses ${nos.length > 1 ? 'them' : 'it'} first, or the desk withdraws ${nos.length > 1 ? 'them' : 'it'}, so that the guest pays the right amount.`, { corrections: nos });
        }
      }
      // the day the guest leaves: until the night audit is run the business date is still yesterday's, and last night belongs on the bill all the same
      let leaves = continuing ? line.departure : (await leavingDates(trx, propertyId, [lineId], this.clock.now())).get(lineId)!;
      const lastNight = leaves; const choices = leavingChoices(leaves, bd, line);
      if (i.leftOn && i.leftOn !== choices[0]) {
        if (!choices.includes(i.leftOn)) throw fail(422, 'VALIDATION_FAILED', choices.length > 1 ? `The guest can have left between ${choices.at(-1)} and ${choices[0]}.` : 'There is no other date this guest can have left on: the nights before it are closed, or are the first night of the stay.', { field: 'leftOn' });
        await this.res.requirePermission(staffOnly(userId), 'reservation.override_rate', propertyId); await this.res.requireFreshMfa();      // a night off the bill is a price change, as everywhere else
        leaves = i.leftOn;
      }
      if (!continuing) await this.timing.require(trx, propertyId, line as never, 'LATE_CHECKOUT', leaves);
      const dayUse = !!line.day_use_from;                                            // D4: a day-use booking is priced for its hours already, and leaving the day it came is the plan
      if (i.shortStay && dayUse) throw fail(422, 'SHORT_STAY_NOT_ELIGIBLE', 'This is a day-use booking: its price is already set for the hours booked.');
      if (i.shortStay && !(await this.shortStay(trx, propertyId, line as never, bd, leaves)).eligible) throw fail(422, 'SHORT_STAY_NOT_ELIGIBLE', 'A short stay is a guest who checked in today and leaves today, before the booked departure');
      if (leaves < line.departure && !i.reason && !dayUse) throw fail(422, 'REASON_REQUIRED', `This guest is booked until ${line.departure}. Give a reason for the early departure.`);
      const newDeparture = chargedUntil(leaves, line);                                  // a stay is never shorter than one night
      const overstayNights = Math.max(0, diffDays(leaves, line.departure));
      const assignment = await this.liveAssignment(trx, lineId);

      await this.res.transition(trx, propertyId, id, 'CHECK_OUT', { reason: i.reason ?? (dayUse ? 'Day use over' : 'Checked out'), lineIds: [lineId], userId });   // releases the whole booked range, so unused nights become sellable again
      // but not the nights the guest slept that the night audit has not closed yet (the audit is late, and last night is still the open day): they were sold,
      // and a guest who says they came last night must not be sold them again. Only nights that are over by the calendar: a guest who leaves before the
      // night is over (a short stay, that evening) gives it back to be sold again, as before
      // the day of this check-out is the day the guest leaves, by the same rule as a check-in: the calendar day from 6 AM while the audit is late. A morning check-out
      // before a late audit is then still this morning's departure once that audit has run, on Today and in the Day Review, and can be undone today like a check-in
      const over = this.arrivalDay(p);
      const inDay = line.checked_in_business_date ? String(line.checked_in_business_date).slice(0, 10) : null;
      const outDay = inDay && inDay > over ? inDay : over;
      const keptFrom = inDay && inDay > bd ? inDay : bd, keptTo = newDeparture < over ? newDeparture : over;
      const kept = keptFrom < keptTo ? { from: keptFrom, to: keptTo } : null;
      if (kept) await this.inv.reserve(trx, { propertyId, roomTypeId: line.room_type_id, arrival: kept.from, departure: kept.to, ref: { type: 'reservation', id } });
      const early = newDeparture < line.departure;
      let shortInfo: { mode: string; percent: number; hours: number; charged: string; waived: string } | null = null;
      if (early) {
        await trx.deleteFrom('stay_night').where('reservation_room_id', '=', lineId).where('business_date', '>=', newDeparture).execute();
        await this.folios.reverseNightsFromIn(trx, propertyId, id, lineId, newDeparture, staffOnly(userId), `Left on ${leaves}: night not stayed`);   // only after a reopened day: a night the audit already charged
      }
      const ss = await this.shortStay(trx, propertyId, line as never, bd, leaves);         // also when only one night was booked: there is no other night to release, but the share of it is the same
      if (ss.eligible && !dayUse) {
        const mode = i.shortStay?.mode ?? (ss.rule ? 'RULE' : 'FULL_NIGHT');
        let target = mode === 'RULE' ? share(ss.total, ss.percent) : ss.total;
        if (mode === 'CUSTOM') {
          await this.res.requirePermission(staffOnly(userId), 'reservation.override_rate', propertyId); await this.res.requireFreshMfa();
          target = Money.parse(i.shortStay!.amount!, ss.currency).minor;
          if (target < 0n || target > ss.total) throw fail(422, 'VALIDATION_FAILED', 'The charge cannot be more than the night', { field: 'amount' });
        }
        const cut = ss.total - target;
        if (cut > 0n && (await trx.selectFrom('folio_posting').select('id').where('source_type', '=', 'ROOM_NIGHT').where('source_ref', '=', `${lineId}:${line.arrival}`).executeTakeFirst()))
          throw fail(409, 'NIGHT_ALREADY_CHARGED', `The night of ${line.arrival} was already charged when the day was closed. Check the guest out with the full night, then take the difference off on the bill.`);
        if (cut > 0n) await trx.updateTable('stay_night').set({ discount_minor: (BigInt(ss.night.discount_minor) + cut).toString(), total_minor: target.toString(), source: 'SHORT_STAY' }).where('reservation_room_id', '=', lineId).where('business_date', '=', line.arrival).execute();
        shortInfo = { mode, percent: mode === 'RULE' ? ss.percent : mode === 'FULL_NIGHT' ? 100 : Number((target * 10000n / (ss.total || 1n))) / 100, hours: Math.round(ss.hours * 10) / 10, charged: target.toString(), waived: cut.toString() };
      }
      if (early || (ss.eligible && !dayUse)) {
        const sums = await sql<{ gross: string; disc: string; total: string }>`SELECT coalesce(sum(room_minor + extras_minor),0)::text AS gross, coalesce(sum(discount_minor),0)::text AS disc, coalesce(sum(total_minor),0)::text AS total FROM stay_night WHERE reservation_room_id = ${lineId}`.execute(trx);
        const s = sums.rows[0]!;
        await trx.updateTable('reservation_room').set({ ...(early ? { departure: newDeparture, original_departure: line.departure } : {}), subtotal_minor: s.gross, discount_minor: s.disc, total_minor: s.total }).where('id', '=', lineId).execute();
      }
      await trx.updateTable('reservation_room').set({ checked_out_at: new Date(this.clock.now()), checked_out_business_date: outDay, kept_from: kept?.from ?? null, kept_to: kept?.to ?? null }).where('id', '=', lineId).execute();
      // bring the folio up to date, then the money must agree before the guest leaves
      await this.folios.postRoomNights(trx, propertyId, { id: lineId, reservation_id: id }, addDays(newDeparture, -1), userId ?? undefined);
      const after = await this.res.load(trx, propertyId, id);
      const lastRoom = !after.lines.some((l) => l.id !== lineId && (l.status === 'CHECKED_IN'));
      const folio = await this.folios.ensureGuestFolio(trx, propertyId, id);
      let balance = BigInt((await this.folios.folioRow(trx, propertyId, folio.id)).balance_minor);
      let settledWithBalance = false;
      // a guest leaving with a credit need not wait for finance: once a refund of exactly that credit has been asked for, they may go, and the bill closes when it is paid
      const refundPending = lastRoom && balance < 0n && !i.balanceReason ? await openRefundTotal(trx, folio.id) : 0n;
      if (refundPending > 0n && refundPending !== -balance) throw fail(409, 'REFUND_NOT_CREDIT', `The refund asked for (${fmt(refundPending, folio.currency).amount}) is not the guest's credit (${fmt(-balance, folio.currency).amount}). Withdraw it and ask for the right amount.`, { balance: fmt(balance, folio.currency), requested: fmt(refundPending, folio.currency) });
      if (lastRoom && balance !== 0n && refundPending === 0n) {
        if (!i.balanceReason) throw fail(409, 'BALANCE_DUE', balance > 0n ? `The guest still owes ${fmt(balance, folio.currency).amount}. Take payment before check-out.` : `The folio is overpaid by ${fmt(-balance, folio.currency).amount}. Refund it before check-out.`,
          { balance: fmt(balance, folio.currency) });
        await this.res.requirePermission(staffOnly(userId), 'folio.checkout_with_balance', propertyId);
        await this.res.requireFreshMfa();
        settledWithBalance = true;
        await this.audit.record(trx, { action: 'frontdesk.checkout_with_balance', resourceType: 'reservation', resourceId: id, propertyId, after: { balance: balance.toString() }, reasonCode: 'CHECKOUT_WITH_BALANCE', note: i.balanceReason });
        await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: folio.id, eventType: 'CheckedOutWithBalance', propertyId, payload: { folioId: folio.id, reservationId: id, balanceMinor: balance.toString(), currency: folio.currency, reason: i.balanceReason } });
      }
      // bill windows (15.02): the guest leaves when every window is settled, paid or billed to its company; each closes with the stay's bill
      const windows = lastRoom ? (await this.folios.stayFolios(trx, id)).filter((w) => w.folio_type === 'WINDOW' && w.status === 'OPEN') : [];
      const owing = windows.find((w) => BigInt(w.balance_minor) !== 0n);
      if (owing) throw fail(409, 'WINDOW_BALANCE_DUE', `Window ${owing.window_no}${owing.label ? ` (${owing.label})` : ''} still shows ${fmt(BigInt(owing.balance_minor), owing.currency).amount}. Take payment on it, bill it to its company, or move its charges, before check-out.`,
        { window: owing.window_no, folioId: owing.id, balance: fmt(BigInt(owing.balance_minor), owing.currency) });
      let folioClosed = false;
      if (lastRoom && balance === 0n && !after.lines.some((l) => l.id !== lineId && (l.status === 'CONFIRMED' || l.status === 'OPTION'))) {
        await this.folios.closeIn(trx, propertyId, folio.id, userId); folioClosed = true;
        for (const w of windows) await this.folios.closeIn(trx, propertyId, w.id, userId);
      }
      balance = BigInt((await this.folios.folioRow(trx, propertyId, folio.id)).balance_minor);
      if (assignment) {
        await callOffMoves(trx, lineId, 'The guest checked out');
        await trx.updateTable('room_assignment').set({ end_reason: continuing ? 'STAY_ON' : 'CHECK_OUT', ...(early ? { stay_range: this.until(newDeparture) as never } : {}) }).where('id', '=', assignment.assignmentId).execute();
        if (!continuing) await this.hk.onRoomVacated(trx, propertyId, assignment.room_id, lineId, 'CHECK_OUT', userId ?? undefined);
      }
      const leftInfo = leaves === bd && lastNight === bd ? {} : { leftOn: leaves, businessDate: bd, ...(leaves < lastNight ? { nightsTakenOff: diffDays(chargedUntil(lastNight, line), newDeparture) } : {}) };   // the night audit was late: what the day of leaving was taken to be, and by whom it was changed
      await this.res.history(trx, propertyId, id, { lineId, action: 'CHECK_OUT_DETAILS', reason: i.reason, details: { room: assignment?.number ?? null, earlyDeparture: early, originalDeparture: early ? line.departure : null, overstayNights, shortStay: shortInfo, ...leftInfo } });
      await this.audit.record(trx, { action: 'frontdesk.check_out', resourceType: 'reservation', resourceId: id, propertyId, after: { room: assignment?.number ?? null, earlyDeparture: early, overstayNights, shortStay: shortInfo, ...leftInfo, ...(refundPending > 0n ? { refundPending: refundPending.toString() } : {}) }, note: i.shortStay?.reason ?? i.reason });
      if (shortInfo) await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ShortStayCharged', propertyId, businessDate: bd, payload: { reservationId: id, lineId, ...shortInfo } });
      return { ...(await this.res.detail(trx, propertyId, id)), checkOut: { refundPending: refundPending > 0n ? fmt(refundPending, folio.currency) : null, earlyDeparture: early, originalDeparture: early ? line.departure : null, overstayNights, leftOn: leaves, shortStay: shortInfo ? { mode: shortInfo.mode, percent: shortInfo.percent, hoursStayed: shortInfo.hours, charged: fmt(shortInfo.charged, folio.currency), waived: fmt(shortInfo.waived, folio.currency) } : null, roomMarkedDirty: !!assignment, folio: { id: folio.id, balance: fmt(balance, folio.currency), closed: folioClosed, checkedOutWithBalance: settledWithBalance } } };
    }
  }

  // ───────────── in-house room move ─────────────
  /** The dates of a room the guest has left: up to the day they left it, and never less than the one night it was theirs. */
  private until(date: string) { return sql`daterange(lower(stay_range), GREATEST(lower(stay_range) + 1, ${date}::date))`; }
  /** Closes the old room's occupancy (keeping the history) and opens the new one from today until `to`. Food still on its way goes to the new room. */
  private async rehouse(trx: Trx, propertyId: string, lineId: string, assignmentId: string, target: { id: string; number: string }, bd: string, to: string) {
    await callOffMoves(trx, lineId, 'The guest moved to another room');
    await trx.updateTable('room_assignment').set({ status: 'ENDED', ended_at: new Date(this.clock.now()), end_reason: 'ROOM_MOVE', stay_range: this.until(bd) as never }).where('id', '=', assignmentId).execute();
    try {
      await sql`INSERT INTO room_assignment (tenant_id, property_id, room_id, assignment_ref, stay_range, status)
        VALUES (${currentTenant().tenantId}, ${propertyId}, ${target.id}, ${lineId}, daterange(${bd}::date, ${to}::date), 'IN_HOUSE')`.execute(trx);
    } catch (e) {
      if ((e as { code?: string }).code === '23P01') throw fail(409, 'ROOM_NOT_FREE', `Room ${target.number} is booked by someone else during this stay`);
      throw e;
    }
    await foodChangesRoom(trx, lineId, target.number);
  }
  async moveRoom(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.MoveRoom>) {
    return this.tdb.tx(async (trx) => this.moveRoomIn(trx, propertyId, id, lineId, userId, i));
  }
  /** The in-house move inside a caller's transaction: a room move planned for today (D4) runs it with the plan's room and reason. */
  async moveRoomIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.MoveRoom>) {
    {
      const p = await this.res.prop(trx, propertyId);
      const { lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const bd = openFrom(p.business_date, line);
      if (line.status !== 'CHECKED_IN') throw new ConflictException({ code: 'NOT_IN_HOUSE', message: 'Only an in-house guest can be moved. Use room assignment for future bookings.' });
      const cur = await this.liveAssignment(trx, lineId);
      if (!cur) throw new ConflictException({ code: 'NOT_IN_HOUSE', message: 'This guest has no room' });
      if (cur.room_id === i.roomId) throw fail(422, 'SAME_ROOM', 'The guest is already in that room');
      if (bd >= line.departure) throw fail(422, 'STAY_ENDS_TODAY', `This stay ends on ${line.departure}, so there are no nights left to move. To keep the guest longer, extend the stay: another room can be chosen there.`);
      const target = await this.checkRoomReady(trx, propertyId, i.roomId, lineId, bd, line.departure, i.allowNotReady, userId);
      const full = await trx.selectFrom('room').select(['room_type_id']).where('id', '=', i.roomId).executeTakeFirstOrThrow();
      // A different room type (a free upgrade or downgrade, for example when the room has a fault): only with the manager's say-so, and the guest keeps the price they are paying
      const typeChange = full.room_type_id !== line.room_type_id;
      if (typeChange) {
        if (!i.changeRoomType) throw fail(422, 'ROOM_TYPE_DIFFERS', 'That room is a different room type. Confirm the change of room type to move the guest there; the guest keeps the price they are paying.');
        await this.needOverride(userId, propertyId);
      }
      await this.rehouse(trx, propertyId, lineId, cur.assignmentId, target, bd, line.departure);
      let types: { from: string; to: string } | null = null;
      if (typeChange) {
        // the rest of the stay now takes a room of the new type, and gives the old type's room back to sale
        try { await this.inv.changeRoomType(trx, { propertyId, fromTypeId: line.room_type_id, toTypeId: full.room_type_id, arrival: line.arrival, today: bd, departure: line.departure, ref: { type: 'reservation', id } }); }
        catch (e) { if (e instanceof HttpException && !(e instanceof AvailabilityError)) throw e; throw fail(409, 'ROOM_TYPE_FULL', `No room of that type is free in the booking system for the rest of the stay. Another booking is counted against it.`); }
        await trx.updateTable('reservation_room').set({ room_type_id: full.room_type_id, version: sql`version + 1` as never } as never).where('id', '=', lineId).execute();
        await trx.updateTable('reservation').set({ version: sql`version + 1` as never } as never).where('id', '=', id).execute();
        const names = await trx.selectFrom('room_type').select(['id', 'name']).where('id', 'in', [line.room_type_id, full.room_type_id]).execute();
        types = { from: names.find((x) => x.id === line.room_type_id)?.name ?? '', to: names.find((x) => x.id === full.room_type_id)?.name ?? '' };
      }
      await this.hk.onRoomVacated(trx, propertyId, cur.room_id, lineId, 'ROOM_MOVE', userId);
      await this.res.history(trx, propertyId, id, { lineId, action: 'ROOM_MOVED', reason: i.reason, details: { from: cur.number, to: target.number, ...(types ? { fromType: types.from, toType: types.to, rateKept: true } : {}) } });
      await this.audit.record(trx, { action: types ? 'frontdesk.room_move_type_change' : 'frontdesk.room_move', resourceType: 'reservation', resourceId: id, propertyId, before: { room: cur.number, ...(types ? { roomType: types.from } : {}) }, after: { room: target.number, ...(types ? { roomType: types.to, rateKept: true } : {}) }, note: i.reason });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'RoomChanged', propertyId, payload: { reservationId: id, lineId, roomId: i.roomId, roomNumber: target.number, previousRoomNumber: cur.number, inHouse: true } });
      return this.res.detail(trx, propertyId, id);
    }
  }

  /** What the rest of a stay costs now, and what it would cost in another room type: lets the desk see the new room's rate before moving the guest there. */
  async movePricePreview(propertyId: string, id: string, lineId: string, roomId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const { res, lines } = await this.res.load(trx, propertyId, id, false);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (line.status !== 'CHECKED_IN') throw fail(409, 'NOT_CHECKED_IN', 'Only a guest who is in the house can be moved with a price change.');
      const room = await trx.selectFrom('room as r').innerJoin('room_type as t', 't.id', 'r.room_type_id').select(['r.room_type_id as typeId', 't.name']).where('r.id', '=', roomId).where('r.property_id', '=', propertyId).executeTakeFirst();
      if (!room) throw fail(422, 'REFERENCE_INVALID', 'Room not found');
      const cur = await trx.selectFrom('room_type').select('name').where('id', '=', line.room_type_id).executeTakeFirstOrThrow();
      const rows = await trx.selectFrom('stay_night').select(['business_date', 'total_minor']).where('reservation_room_id', '=', lineId).where('business_date', '>=', p.business_date).orderBy('business_date').execute();
      let rates: Map<string, bigint> | null = null;
      if (room.typeId !== line.room_type_id) {
        try {
          const { quote } = await this.rates.priceOne(trx, propertyId, line.rate_plan_id, { roomTypeId: room.typeId, arrival: line.arrival, departure: line.departure, adults: line.adults, children: line.children, extraBeds: line.extra_beds, channel: res.channel, residency: res.residency, companyId: res.company_id, agentId: await agentIdOn(trx, res.id), guestId: res.guest_id, exceptLineId: line.id, sell: { line: line.id } });
          rates = new Map(quote.nights.map((n) => [n.date, n.totalMinor] as const));
        } catch { rates = null; }
      }
      return { currentType: cur.name, newType: room.name, changesType: room.typeId !== line.room_type_id,
        nights: rows.map((n) => ({ date: n.business_date, current: fmt(BigInt(n.total_minor), res.currency), newRate: rates?.has(n.business_date) ? fmt(rates.get(n.business_date)!, res.currency) : null })) };
    });
  }

  // ───────────── walk-in: price → book → check in, in one transaction ─────────────
  async walkIn(propertyId: string, userId: string, key: string, i: z.infer<typeof S.WalkIn>) {
    await this.res.requirePermission(userId, 'reservation.create', propertyId);
    if (i.companyId) await this.authz.requireCompanyChoice(userId);
    if (i.payment) await this.res.requirePermission(userId, 'payment.take', propertyId);
    if (i.guestAddress && !(await this.authz.holdsAnywhere(userId, 'guest.manage'))) throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'You may not change a guest\'s profile', permission: 'guest.manage' });
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/front-desk/walk-ins`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.walkInIn(trx, propertyId, userId, i) }));
      return { replayed: r.replayed, body: r.body as Record<string, unknown> };
    });
  }
  private async walkInIn(trx: Trx, propertyId: string, userId: string, i: z.infer<typeof S.WalkIn>) {
    const p = await this.res.prop(trx, propertyId);
    // booked from today, also while last night's audit has not been run. Then the desk may still say the guest came in last night (it was busy, or the guest came at 4 AM): the days since the open date are offered
    // last night at the earliest, however many audits are still to be run: a guest who came before that is booked as a booking, by someone who may date one
    const today = this.arrivalDay(p); const arrival = i.arrival ?? today, departure = addDays(arrival, i.nights);
    const earliest = addDays(today, -1) > p.business_date ? addDays(today, -1) : p.business_date;
    if (arrival < earliest || arrival > today) throw fail(422, 'WALK_IN_DATE', today === p.business_date ? `A walk-in arrives today, ${today}. For another date, make a booking.` : `This guest can have arrived last night (${earliest}) or today (${today}). For another date, make a booking.`, { field: 'arrival' });
    let residency: 'RESIDENT' | 'NON_RESIDENT';
    if (i.guestId) { const g = await trx.selectFrom('guest').select(['residency']).where('id', '=', i.guestId).executeTakeFirst(); if (!g) throw fail(422, 'REFERENCE_INVALID', 'Guest not found'); residency = g.residency; }
    else residency = residencyOf(i.guest!.nationality, await homeCountry(trx));
    let planId = i.ratePlanId; let negotiated: string | null = null;
    if (i.quoteToken) {                                                                    // a negotiated price: the quote the desk already priced, signed by the server; it must be for exactly this walk-in
      const c = this.rates.verifyQuote(i.quoteToken);
      if (c.propertyId !== propertyId || c.roomTypeId !== i.roomTypeId || c.arrival !== arrival || c.departure !== departure || c.adults !== i.adults || c.children !== i.children || c.extraBeds !== i.extraBeds || c.channel !== 'WALKIN' || (c.companyId ?? null) !== (i.companyId ?? null) || c.residency !== residency) throw fail(422, 'QUOTE_MISMATCH', 'That price was for different dates, guests or room. Price it again.');
      negotiated = i.quoteToken; planId = c.planId;
    }
    if (!planId) {                                                                         // the company's own rate where it has one for these nights; otherwise the walk-in rack rate: the first public plan that matches the guest's residency
      if (i.companyId) planId = (await this.rates.firstPlan(trx, propertyId, 'COMPANY', { roomTypeId: i.roomTypeId, arrival, departure, adults: i.adults, children: i.children, extraBeds: i.extraBeds, channel: 'WALKIN', residency, companyId: i.companyId }))?.id;
      const plans = planId ? [] : await trx.selectFrom('rate_plan').select(['id', 'residency', 'audience', 'channels']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('promo_only', '=', false).orderBy('sort_order').orderBy('code').execute();   // never a plan only a promotion code opens
      planId ??= plans.find((x) => x.audience === 'PUBLIC' && (x.residency === 'ANY' || x.residency === residency) && x.channels.includes('WALKIN'))?.id;
      if (!planId) throw fail(422, 'NO_RATE_PLAN', 'No public rate plan is set up for walk-ins');
    }
    const token = negotiated ?? await this.rates.issueQuoteToken(trx, propertyId, planId, { roomTypeId: i.roomTypeId, arrival, departure, adults: i.adults, children: i.children, extraBeds: i.extraBeds, channel: 'WALKIN', residency, companyId: i.companyId ?? null });
    let roomId = i.roomId;
    if (!roomId) {                                                                         // first clean, vacant room of the type that is free for the whole stay
      const free = await sql<{ id: string }>`SELECT r.id FROM room r
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.room_type_id = ${i.roomTypeId} AND r.status = 'ACTIVE' AND r.hk_status NOT IN ('DIRTY', 'CLEANING', 'PICKUP')
          AND NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.room_id = r.id AND (a.status = 'IN_HOUSE' OR (a.status = 'ASSIGNED' AND a.stay_range && daterange(${arrival}::date, ${departure}::date))))
          AND NOT EXISTS (SELECT 1 FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
            WHERE a.room_id = r.id AND a.status = 'ENDED' AND a.end_reason = 'CHECK_OUT' AND l.status = 'CHECKED_OUT' AND l.kept_from < ${departure}::date AND l.kept_to > ${arrival}::date)
          AND NOT EXISTS (SELECT 1 FROM room_block b WHERE b.room_id = r.id AND b.cancelled_at IS NULL AND b.start_date < ${departure}::date AND b.end_date > ${arrival}::date)
        ORDER BY lpad(regexp_replace(r.number, '\\D', '', 'g'), 8, '0'), r.number LIMIT 1`.execute(trx);
      roomId = free.rows[0]?.id;
      if (!roomId) throw fail(409, 'NO_ROOM_READY', 'No clean, free room of this type is available right now. Check housekeeping, or choose another type.');
    }
    const created = await this.res.createIn(trx, propertyId, userId, { guestId: i.guestId, guest: i.guest, lines: [{ quoteToken: token }], source: 'WALK_IN', discountReason: i.discountReason, complianceApproval: i.complianceApproval, notesInternal: i.notesInternal, specialRequests: i.specialRequests, companyId: i.companyId ?? undefined, agentId: i.agentId } as never);
    const flags = await this.checkInIn(trx, propertyId, created.id, created.lines[0]!.id, userId, { roomId, occupants: i.occupants, purposeOfVisit: i.purposeOfVisit, allowNotReady: i.allowNotReady, complianceApproval: i.complianceApproval, walkIn: true });
    if (i.guestAddress) await this.guests.setAddressIn(trx, created.guest.id, i.guestAddress);
    if (i.signature) await this.signIn(trx, propertyId, created.id, created.lines[0]!.id, userId, i.signature);
    const paid = i.payment ? (await this.payments.recordIn(trx, propertyId, created.id, userId, i.payment)).payment : null;
    return { ...(await this.res.detail(trx, propertyId, created.id)), checkIn: flags, signed: !!i.signature, payment: paid };
  }

  // ───────────── discount for the rest of a stay ─────────────
  /** What a discount for the rest of a checked-in stay would do, night by night. Only nights not yet on the bill can change: the night audit
   *  charges each night at the price stored for it, so a night already charged is corrected on the bill instead. */
  private async stayDiscountPlan(trx: Trx, propertyId: string, id: string, lineId: string, i: z.infer<typeof S.StayDiscount>, lock: boolean) {
    const p = await this.res.prop(trx, propertyId);
    const { res, lines } = await this.res.load(trx, propertyId, id, lock);
    const line = lines.find((l) => l.id === lineId);
    if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
    if (line.day_use_from) throw fail(409, 'DAY_USE_SET', 'This is a day-use booking. Take day use off first, then change it.');
    // a guest in the house, or a booking not yet arrived: nothing is on the bill yet for a booking to come, so every night of it can be changed
    const inHouse = line.status === 'CHECKED_IN';
    if (!inHouse && line.status !== 'CONFIRMED' && line.status !== 'OPTION') throw fail(409, 'NOT_CHECKED_IN', 'The price can only be changed for a booking to come or a guest in the house. For a finished stay, correct the bill.');
    if (inHouse && i.from < p.business_date) throw fail(422, 'NIGHT_ALREADY_CHARGED', `Nights before ${p.business_date} are already on the bill. Discount them on the bill.`, { field: 'from' });
    if (!inHouse && i.from < line.arrival) throw fail(422, 'BEFORE_ARRIVAL', `The booking starts on ${line.arrival}: there is no night before that to change.`, { field: 'from' });
    if (i.from >= line.departure) throw fail(422, 'NO_NIGHTS_LEFT', `The guest leaves on ${line.departure}: there is no night from ${i.from} to discount.`, { field: 'from' });
    if (lock && inHouse) { const f = await this.folios.ensureGuestFolio(trx, propertyId, id); await this.folios.folioRow(trx, propertyId, f.id, true); }   // the night audit waits while the prices change
    const rows = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', lineId).where('business_date', '>=', i.from).orderBy('business_date').execute();
    if (!rows.length) throw fail(422, 'NO_NIGHTS_LEFT', 'There is no night left to discount on this stay', { field: 'from' });
    const charged = await trx.selectFrom('folio_posting').select('source_ref').where('source_type', '=', 'ROOM_NIGHT').where('source_ref', 'in', rows.map((n) => `${lineId}:${n.business_date}`)).execute();
    if (charged.length) {
      const first = charged.map((c) => c.source_ref!.split(':')[1]!).sort()[0]!;
      throw fail(409, 'NIGHT_ALREADY_CHARGED', `The night of ${first} is already on the bill. Discount it on the bill, and start this discount from the next night.`, { field: 'from' });
    }
    let newRate: Map<string, bigint> | null = null;       // the new room type's own price for each night, when the guest is charged that
    if (i.kind === 'NEW_RATE' || i.kind === 'NEW_RATE_OFF') {
      try {
        const { quote } = await this.rates.priceOne(trx, propertyId, line.rate_plan_id, { roomTypeId: line.room_type_id, arrival: line.arrival, departure: line.departure, adults: line.adults, children: line.children, extraBeds: line.extra_beds, channel: res.channel, residency: res.residency, companyId: res.company_id, agentId: await agentIdOn(trx, res.id), guestId: res.guest_id, exceptLineId: line.id, sell: { line: line.id } });
        newRate = new Map(quote.nights.map((n) => [n.date, n.totalMinor] as const));
      } catch { throw fail(422, 'NO_RATE_FOR_ROOM_TYPE', 'This room type has no price on the guest\'s rate plan. Give an amount on or off the price instead.'); }
      if (rows.some((n) => !newRate!.has(n.business_date))) throw fail(422, 'NO_RATE_FOR_ROOM_TYPE', 'This room type has no price for some of these nights. Give an amount on or off the price instead.');
    }
    let pctBp = 0n, price = 0n;
    if (i.kind === 'PCT' || i.kind === 'RAISE_PCT' || i.kind === 'NEW_RATE') {
      const v = Number(i.value);
      if (!(v >= 0 && v <= (i.kind === 'RAISE_PCT' ? 300 : 100))) throw fail(422, 'VALIDATION_FAILED', i.kind !== 'RAISE_PCT' ? 'A percentage is between 0 and 100' : 'A raise is between 0 and 300 percent', { field: 'value' });
      pctBp = BigInt(Math.round(v * 100));
    } else price = Money.parse(i.value, res.currency).minor;   // PRICE: the nightly price; OFF: the amount taken off each night
    let maxPct = 0; let raises = false;
    const nights = rows.map((n) => {
      const room = BigInt(n.room_minor), extras = BigInt(n.extras_minor); const gross = room + extras; const was = BigInt(n.discount_minor);
      // the total the night should come to; below the rate it is a discount, above the rate the room charge itself goes up
      const target = i.kind === 'PCT' ? gross - (gross * pctBp) / 10000n : i.kind === 'RAISE_PCT' ? (gross - was) + ((gross - was) * pctBp) / 10000n : i.kind === 'OFF' ? (gross > price ? gross - price : 0n)
        : i.kind === 'ADD' ? (gross - was) + price : i.kind === 'LESS' ? (gross - was > price ? gross - was - price : 0n)
        : i.kind === 'NEW_RATE' ? newRate!.get(n.business_date)! - (newRate!.get(n.business_date)! * pctBp) / 10000n : i.kind === 'NEW_RATE_OFF' ? (newRate!.get(n.business_date)! > price ? newRate!.get(n.business_date)! - price : 0n) : price;
      let disc: bigint; let newRoom = room;
      if (target <= gross) disc = gross - target; else { disc = 0n; newRoom = room + (target - gross); raises = true; }
      if (gross > 0n) maxPct = Math.max(maxPct, Number((disc * 10000n) / gross) / 100);
      return { date: n.business_date, gross, before: was, after: disc, room: newRoom, roomBefore: room, extras };
    });
    return { p, res, line, nights, maxPct, raises };
  }

  /** A checked-in guest asks for a better price from a night onwards (say, from the second day of six): every night from then to departure gets the
   *  same percentage off, or the same agreed price. It replaces whatever discount those nights had, and 0% takes it off again (the way to undo a
   *  mistake on nights not yet charged). The same limits as a booking discount: above what the person may give, a manager gives it. */
  async stayDiscount(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.StayDiscount>) {
    const draft = await this.tdb.tx((trx) => this.stayDiscountPlan(trx, propertyId, id, lineId, i, false));
    if (draft.raises) { await this.res.requirePermission(userId, 'reservation.override_rate', propertyId); await this.res.requireFreshMfa(); }      // putting a price up is a manager's decision
    const d = await this.authz.check(userId, { permission: 'reservation.modify', scope: { propertyId }, discountPct: draft.maxPct });
    if (d.effect !== 'ALLOW') throw fail(403, 'APPROVAL_REQUIRED', 'This discount is above what you may give. Ask a manager to give it.');
    return this.tdb.tx(async (trx) => {
      const { p, res, line, nights, maxPct, raises } = await this.stayDiscountPlan(trx, propertyId, id, lineId, i, true);
      if (maxPct > draft.maxPct) throw fail(412, 'VERSION_CONFLICT', 'The stay changed while you were working. Reload and try again.');
      const removing = i.kind === 'PCT' && Number(i.value) === 0;
      if (removing && !i.reason.note) throw fail(422, 'REASON_REQUIRED', 'Say why the discount is taken off.', { field: 'note' });
      for (const n of nights) {
        await trx.updateTable('stay_night').set({ room_minor: n.room.toString(), discount_minor: n.after.toString(), total_minor: (n.room + n.extras - n.after).toString() }).where('reservation_room_id', '=', lineId).where('business_date', '=', n.date).execute();
      }
      const sums = (await sql<{ gross: string; disc: string; total: string }>`SELECT coalesce(sum(room_minor + extras_minor),0)::text AS gross, coalesce(sum(discount_minor),0)::text AS disc, coalesce(sum(total_minor),0)::text AS total FROM stay_night WHERE reservation_room_id = ${lineId}`.execute(trx)).rows[0]!;
      const gross = BigInt(sums.gross), disc = BigInt(sums.disc);
      await trx.updateTable('reservation_room').set({ subtotal_minor: sums.gross, discount_minor: sums.disc, total_minor: sums.total, discount_pct: String(gross > 0n ? Number((disc * 10000n) / gross) / 100 : 0),
        ...(disc > 0n ? { discount_code: i.reason.code, discount_note: i.reason.note ?? null, discount_given_by: userId, discount_approved_by: null, discount_approved_at: null, discount_approval_id: null }
          : { discount_code: null, discount_note: null, discount_given_by: null, discount_approved_by: null, discount_approved_at: null, discount_approval_id: null }),
        version: sql`version + 1` as never } as never).where('id', '=', lineId).execute();
      await trx.updateTable('reservation').set({ version: sql`version + 1` as never }).where('id', '=', id).execute();
      const before = { total: fmt(line.total_minor, res.currency).amount, nights: nights.map((n) => ({ date: n.date, discount: fmt(n.before, res.currency).amount })) };
      const after = { total: fmt(BigInt(sums.total), res.currency).amount, nights: nights.map((n) => ({ date: n.date, discount: fmt(n.after, res.currency).amount })) };
      const how = i.kind === 'PCT' ? `${i.value}% off` : i.kind === 'RAISE_PCT' ? `${i.value}% more` : i.kind === 'OFF' ? `${i.value} off a night` : i.kind === 'ADD' ? `${i.value} more a night` : i.kind === 'LESS' ? `${i.value} less a night` : i.kind === 'NEW_RATE' ? `the new room's rate${Number(i.value) > 0 ? `, ${i.value}% off` : ''}` : i.kind === 'NEW_RATE_OFF' ? `the new room's rate, ${i.value} off` : `${i.value} a night`;
      const note = `${removing ? 'Discount taken off' : i.kind === 'PCT' || i.kind === 'OFF' || (i.kind === 'PRICE' && !raises) ? `Discount ${how}` : `Price changed: ${how}`} from ${i.from} (${nights.length} night${nights.length === 1 ? '' : 's'})${i.reason.note ? `: ${i.reason.note}` : ''}`;
      await this.res.history(trx, propertyId, id, { lineId, action: 'STAY_DISCOUNT', from: line.status, to: null, reason: note, details: { from: i.from, kind: i.kind, value: i.value, code: i.reason.code, before, after } });
      await this.audit.record(trx, { action: 'reservation.stay_discount', resourceType: 'reservation', resourceId: id, propertyId, before, after, reasonCode: i.reason.code, note });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationModified', propertyId, businessDate: p.business_date, payload: { reservationId: id, lineId, before: { total: before.total }, after: { total: after.total } } });
      const difference = BigInt(sums.total) - BigInt(line.total_minor);
      return { reservation: await this.res.detail(trx, propertyId, id), change: { previousTotal: fmt(line.total_minor, res.currency), newTotal: fmt(BigInt(sums.total), res.currency), difference: fmt(difference, res.currency), nights: nights.length } };
    });
  }

  // ───────────── extend an in-house stay ─────────────
  /** Works out an extension without changing anything: the extra nights at the rates in force now and at the guest's own price (the share off the rate their last night has),
   *  whether the guest's own room is free for them, and whether the room type has room. */
  async extendPlan(trx: Trx, propertyId: string, id: string, lineId: string, departure: string, lock: boolean) {
    const p = await this.res.prop(trx, propertyId);
    const { res, lines } = await this.res.load(trx, propertyId, id, lock);
    const line = lines.find((l) => l.id === lineId);
    if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
    if (line.day_use_from) throw fail(409, 'DAY_USE_SET', 'This is a day-use booking. Take day use off first: then the night is charged in full and the stay can be extended.');
    if (line.status !== 'CHECKED_IN') throw fail(409, 'NOT_CHECKED_IN', 'Only a guest who is in the house can be extended here. Before check-in, change the dates on the booking.');
    if (res.group_id) throw fail(409, 'GROUP_BOOKING_STAY_ON', 'This booking is part of a group, and the group booking stays as agreed. Book the extra nights as a booking of the guest’s own (Stay on).');
    if (line.departure < p.business_date) throw fail(422, 'STAY_OVERDUE', `This guest should have left on ${line.departure}. Check them out and make a new booking for the extra nights.`);
    if (departure <= line.departure) throw fail(422, 'EXTEND_NOT_LATER', `Choose a departure date after ${line.departure}. To shorten the stay, check the guest out early.`, { field: 'departure' });
    nightsOf(line.arrival, departure);
    const from = line.departure;
    const { quote } = await this.rates.priceOne(trx, propertyId, line.rate_plan_id, { roomTypeId: line.room_type_id, arrival: line.arrival, departure, adults: line.adults, children: line.children, extraBeds: line.extra_beds,
      channel: res.channel, residency: res.residency, companyId: res.company_id, agentId: await agentIdOn(trx, res.id), guestId: res.guest_id, exceptLineId: line.id, sell: { line: line.id } });
    // The guest is already here, so the rules about booking ahead, arrival days and minimum stay (met already) do not apply to the extra nights; closed nights, the longest stay and the rate's own limits still do.
    const real = quote.reasons.filter((r) => !['BOOK_TOO_LATE', 'BOOK_TOO_EARLY', 'CLOSED_TO_ARRIVAL', 'MIN_LOS'].includes(r.code));
    if (real.length) throw new HttpException({ code: 'NOT_SELLABLE', message: 'These nights cannot be sold on this rate', reasons: real }, 409);
    const added = quote.nights.filter((n) => n.date >= from).map((n) => ({ date: n.date, source: n.source, room: n.roomMinor, extras: n.totalMinor - n.roomMinor }));
    const subtotal = added.reduce((a, n) => a + n.room + n.extras, 0n);
    // the guest's price: the share off the rate their last night has. A guest given 7,000 off a 14,000 room keeps paying 7,000 a night; at another rate, the same share off it.
    const last = await trx.selectFrom('stay_night').select(['room_minor', 'extras_minor', 'discount_minor']).where('reservation_room_id', '=', lineId).where('business_date', '<', from).orderBy('business_date', 'desc').limit(1).executeTakeFirst();
    const lastGross = last ? BigInt(last.room_minor) + BigInt(last.extras_minor) : 0n, lastCut = last ? BigInt(last.discount_minor) : 0n;
    const carry = lastGross > 0n && lastCut > 0n ? { gross: lastGross, cut: lastCut, pct: Number((lastCut * 10000n) / lastGross) / 100 } : null;
    const promo = await promoNights(trx, res.promo_code_id, line);          // a promotion's share off is for its own nights only
    const guestCuts = added.map((n) => (carry && !(promo && (n.date < promo.from || n.date > promo.to)) ? ((n.room + n.extras) * carry.cut) / carry.gross : 0n));
    // the guest's own room: free for the extra nights?
    const cur = await this.liveAssignment(trx, lineId);
    let roomFree = true; let blocked = false;
    type Conflict = { from: string; guest: string; no: string; reservation_id: string; line_id: string; status: string }; let conflict = null as Conflict | null;
    if (cur) {
      conflict = (await sql<Conflict>`SELECT lower(a.stay_range)::text AS "from", g.full_name AS guest, r.confirmation_no AS no, r.id AS reservation_id, l.id AS line_id, l.status
        FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${cur.room_id} AND a.status IN ('ASSIGNED','IN_HOUSE') AND a.assignment_ref <> ${lineId} AND a.stay_range && daterange(${from}::date, ${departure}::date) ORDER BY lower(a.stay_range) LIMIT 1`.execute(trx)).rows[0] ?? null;
      roomFree = !conflict;
      blocked = !!(await trx.selectFrom('room_block').select('id').where('room_id', '=', cur.room_id).where('cancelled_at', 'is', null).where('start_date', '<', departure).where('end_date', '>', from).executeTakeFirst());
    }
    return { p, res, line, from, added, subtotal, carry, guestCuts, cur, roomFree, conflict, conflictFrom: conflict?.from ?? null, blocked };
  }
  /** Rooms of the guest's type with nobody in them and nothing booked or blocked from today to the new departure: where the guest can go when their own room is wanted. */
  async roomsToExtendInto(trx: Trx, propertyId: string, roomTypeId: string, notRoom: string, from: string, to: string) {
    return (await sql<{ id: string; number: string; hk: string }>`SELECT r.id, r.number, r.hk_status AS hk FROM room r
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.room_type_id = ${roomTypeId} AND r.status = 'ACTIVE' AND r.id <> ${notRoom}
        AND NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.room_id = r.id AND (a.status = 'IN_HOUSE' OR (a.status = 'ASSIGNED' AND a.stay_range && daterange(${from}::date, ${to}::date))))
        AND NOT EXISTS (SELECT 1 FROM room_block b WHERE b.room_id = r.id AND b.cancelled_at IS NULL AND b.start_date < ${to}::date AND b.end_date > ${from}::date)
      ORDER BY lpad(regexp_replace(r.number, '\\D', '', 'g'), 8, '0'), r.number`.execute(trx)).rows.map((r) => ({ id: r.id, number: r.number, hkStatus: r.hk }));
  }
  async extendPreview(propertyId: string, id: string, lineId: string, departure: string) {
    return this.tdb.tx(async (trx) => {
      const x = await this.extendPlan(trx, propertyId, id, lineId, departure, false);
      const cur = x.res.currency;
      const kept = x.guestCuts.reduce((a, c) => a + c, 0n);
      return { currentDeparture: x.line.departure, newDeparture: departure, nights: x.added.map((n, k) => ({ date: n.date, price: fmt(n.room + n.extras, cur), guestPrice: fmt(n.room + n.extras - x.guestCuts[k]!, cur) })), subtotal: fmt(x.subtotal, cur), previousTotal: fmt(BigInt(x.line.total_minor), cur), newTotal: fmt(BigInt(x.line.total_minor) + x.subtotal, cur),
        // what the guest pays now: the extra nights at that price, unless the desk chooses today's rate
        guest: x.carry ? { discountPct: x.carry.pct, rate: fmt(x.carry.gross, cur), discount: fmt(x.carry.cut, cur), price: fmt(x.carry.gross - x.carry.cut, cur), subtotal: fmt(x.subtotal - kept, cur), newTotal: fmt(BigInt(x.line.total_minor) + x.subtotal - kept, cur) } : null,
        room: x.cur ? { number: x.cur.number, free: x.roomFree && !x.blocked, conflictFrom: x.conflictFrom, blocked: x.blocked,
          // who has the room for those nights, and where this guest could go instead
          conflict: x.conflict ? { guestName: x.conflict.guest, confirmationNo: x.conflict.no, reservationId: x.conflict.reservation_id, lineId: x.conflict.line_id, status: x.conflict.status, from: x.conflict.from } : null,
          others: x.roomFree && !x.blocked ? [] : await this.roomsToExtendInto(trx, propertyId, x.line.room_type_id, x.cur.room_id, openFrom(x.p.business_date, x.line), departure) } : null };
    });
  }
  async extendStay(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.ExtendStay>) {
    return this.tdb.tx((trx) => this.extendIn(trx, propertyId, id, lineId, userId, i));
  }
  /** `userId` null: a price being worked out for the guest, on a transaction that is always undone, so nobody's discount limit applies. */
  async extendIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string | null, i: z.infer<typeof S.ExtendStay>) {
    {
      const probe = await this.extendPlan(trx, propertyId, id, lineId, i.departure, true);
      const { p, res, line, from, added, carry, cur } = probe;
      // what each extra night is charged: a discount given now, else the guest's own price carried on, else today's rate
      let bp = 0n, off = 0n;
      if (i.discount) {
        if (i.discount.kind === 'PCT') { const v = Number(i.discount.value); if (!(v > 0 && v <= 100)) throw fail(422, 'VALIDATION_FAILED', 'A percentage is between 0 and 100', { field: 'discount' }); bp = BigInt(Math.round(v * 100)); }
        else { off = Money.parse(i.discount.value, res.currency).minor; if (off <= 0n) throw fail(422, 'VALIDATION_FAILED', 'Give the amount taken off each night', { field: 'discount' }); }
      }
      const how: 'DISCOUNT' | 'GUEST' | 'RATE' = i.discount ? 'DISCOUNT' : i.keepPrice && carry ? 'GUEST' : 'RATE';
      const cuts = added.map((n, k) => { const g = n.room + n.extras; return how === 'DISCOUNT' ? (bp > 0n ? (g * bp) / 10000n : off > g ? g : off) : how === 'GUEST' ? probe.guestCuts[k]! : 0n; });
      const topPct = Math.max(0, ...added.map((n, k) => (n.room + n.extras > 0n ? Number((cuts[k]! * 10000n) / (n.room + n.extras)) / 100 : 0)));
      if (topPct > 0 && userId !== null) {          // the same limits as any discount: carrying the guest's discount onto more nights is giving it again
        const d = await this.authz.check(userId, { permission: 'reservation.modify', scope: { propertyId }, discountPct: topPct });
        if (d.effect !== 'ALLOW') throw fail(403, 'APPROVAL_REQUIRED', how === 'GUEST' ? `This guest pays ${carry!.pct}% less than the rate. Keeping that price for more nights is above what you may give: ask a manager to extend the stay, or extend it at today's rate.` : 'This discount is above what you may give. Ask a manager to give it.', { discountPct: topPct });
      }
      const f = await this.folios.ensureGuestFolio(trx, propertyId, id); await this.folios.folioRow(trx, propertyId, f.id, true);       // the night audit waits while the stay changes
      // the guest's own room for the extra nights, or another room of the type from today on, when theirs is wanted by someone else
      let target: { id: string; number: string } | null = null;
      if (i.roomId && cur && i.roomId !== cur.room_id) {
        const wanted = await trx.selectFrom('room').select(['room_type_id']).where('id', '=', i.roomId).where('property_id', '=', propertyId).executeTakeFirst();
        if (wanted && wanted.room_type_id !== line.room_type_id) throw fail(422, 'ROOM_TYPE_DIFFERS', 'That room is a different room type. Extend the stay in a room of the same type, then move the guest.');
        target = await this.checkRoomReady(trx, propertyId, i.roomId, lineId, openFrom(p.business_date, line), i.departure, i.allowNotReady, userId!);
      } else {
        if (!probe.roomFree) throw fail(409, 'ROOM_NOT_FREE_FOR_EXTENSION', `Room ${cur!.number} is booked by someone else (${probe.conflict!.no}) from ${probe.conflictFrom}. Choose another room for this guest, or change the room of that booking first.`, { conflictFrom: probe.conflictFrom });
        if (probe.blocked) throw fail(409, 'ROOM_BLOCKED', `Room ${cur!.number} is out of order / out of service on some of the extra nights. Choose another room for this guest.`);
      }
      // stock: the extra nights come from the room type
      await this.inv.ensureHorizon(trx, propertyId, from, i.departure, line.room_type_id);
      try { await this.inv.reserve(trx, { propertyId, roomTypeId: line.room_type_id, arrival: from, departure: i.departure, ref: { type: 'reservation', id } }); }
      catch (e) { if (e instanceof HttpException && !(e instanceof AvailabilityError)) throw e; throw fail(409, 'NOT_AVAILABLE', 'No room of this type is free in the booking system for all of the extra nights. Try fewer nights, or another room type.'); }
      if (cur && target) {
        await this.rehouse(trx, propertyId, lineId, cur.assignmentId, target, openFrom(p.business_date, line), i.departure);
        await this.hk.onRoomVacated(trx, propertyId, cur.room_id, lineId, 'ROOM_MOVE', userId!);
        const why = `Room ${cur.number} was not free for the extra nights`;
        await this.res.history(trx, propertyId, id, { lineId, action: 'ROOM_MOVED', reason: why, details: { from: cur.number, to: target.number } });
        await this.audit.record(trx, { action: 'frontdesk.room_move', resourceType: 'reservation', resourceId: id, propertyId, before: { room: cur.number }, after: { room: target.number }, note: why });
        await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'RoomChanged', propertyId, payload: { reservationId: id, lineId, roomId: target.id, roomNumber: target.number, previousRoomNumber: cur.number, inHouse: true } });
      } else if (cur) {
        await callOffMoves(trx, lineId, 'The stay was extended');
        await trx.updateTable('room_assignment').set({ stay_range: sql`daterange(lower(stay_range), ${i.departure}::date)` as never }).where('id', '=', cur.assignmentId).execute()
          .catch((e) => { if ((e as { code?: string }).code === '23P01') throw fail(409, 'ROOM_NOT_FREE_FOR_EXTENSION', `Room ${cur.number} is booked by someone else for some of the extra nights. Move the guest first.`); throw e; });
      }
      await trx.insertInto('stay_night').values(added.map((n, k) => ({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_room_id: lineId, business_date: n.date, source: n.source, room_minor: n.room.toString(), extras_minor: n.extras.toString(), discount_minor: cuts[k]!.toString(), total_minor: (n.room + n.extras - cuts[k]!).toString() }))).execute();
      const sums = (await sql<{ gross: string; disc: string; total: string }>`SELECT coalesce(sum(room_minor + extras_minor),0)::text AS gross, coalesce(sum(discount_minor),0)::text AS disc, coalesce(sum(total_minor),0)::text AS total FROM stay_night WHERE reservation_room_id = ${lineId}`.execute(trx)).rows[0]!;
      const gross = BigInt(sums.gross), disc = BigInt(sums.disc);
      await trx.updateTable('reservation_room').set({ departure: i.departure, subtotal_minor: sums.gross, discount_minor: sums.disc, total_minor: sums.total, discount_pct: String(gross > 0n ? Number((disc * 10000n) / gross) / 100 : 0),
        ...(how === 'DISCOUNT' && cuts.some((c) => c > 0n) ? { discount_code: i.discount!.reason.code, discount_note: i.discount!.reason.note ?? null, discount_given_by: userId, discount_approved_by: null, discount_approved_at: null, discount_approval_id: null } : {}),
        version: sql`version + 1` as never } as never).where('id', '=', lineId).execute();
      await trx.updateTable('reservation').set({ version: sql`version + 1` as never } as never).where('id', '=', id).execute();
      const before = { departure: line.departure, total: fmt(BigInt(line.total_minor), res.currency).amount }; const after = { departure: i.departure, total: fmt(BigInt(sums.total), res.currency).amount };
      const priced = how === 'GUEST' ? `at the guest's price (${carry!.pct}% off, as before)` : how === 'DISCOUNT' ? (bp > 0n ? `${i.discount!.value}% off the rate` : `${i.discount!.value} off each night`) : 'at the rates in force';
      await this.res.history(trx, propertyId, id, { lineId, action: 'STAY_EXTENDED', from: line.status, to: line.status, reason: `Extended from ${line.departure} to ${i.departure} (${added.length} night${added.length === 1 ? '' : 's'}), ${priced}${how === 'DISCOUNT' && i.discount!.reason.note ? `: ${i.discount!.reason.note}` : ''}`,
        details: { before, after, price: how, ...(how === 'DISCOUNT' ? { kind: i.discount!.kind, value: i.discount!.value, code: i.discount!.reason.code } : {}), added: added.map((n, k) => ({ date: n.date, price: fmt(n.room + n.extras, res.currency).amount, discount: fmt(cuts[k]!, res.currency).amount })) } });
      await this.audit.record(trx, { action: 'frontdesk.extend_stay', resourceType: 'reservation', resourceId: id, propertyId, before, after, ...(how === 'DISCOUNT' ? { reasonCode: i.discount!.reason.code } : {}), note: `${added.length} night(s) ${priced}` });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationModified', propertyId, businessDate: p.business_date, payload: { reservationId: id, lineId, before, after } });
      const difference = BigInt(sums.total) - BigInt(line.total_minor);
      return { reservation: await this.res.detail(trx, propertyId, id), change: { previousTotal: fmt(BigInt(line.total_minor), res.currency), newTotal: fmt(BigInt(sums.total), res.currency), difference: fmt(difference, res.currency), nights: added.length, firstNewNight: from, price: how, movedTo: target?.number ?? null } };
    }
  }

  // ───────────── stay on after a group booking ─────────────
  /** The group booking's room line, checked for a stay-on, with the price the guest paid a night in the group and whether their room is free for the extra nights. */
  private async stayOnBase(trx: Trx, propertyId: string, id: string, lineId: string, departure: string, lock: boolean) {
    const p = await this.res.prop(trx, propertyId);
    const { res, lines } = await this.res.load(trx, propertyId, id, lock);
    const line = lines.find((l) => l.id === lineId);
    if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
    const group = res.group_id ? await trx.selectFrom('reservation_group').select(['id', 'seq', 'name']).where('id', '=', res.group_id).executeTakeFirst() : undefined;
    if (!group) throw fail(422, 'NOT_A_GROUP_BOOKING', 'This booking is not part of a group. Extend the stay instead.');
    if (line.status !== 'CONFIRMED' && line.status !== 'CHECKED_IN') throw fail(409, 'STAY_ON_NOT_POSSIBLE', 'Only a guest who is booked or in the house can stay on.');
    if (line.departure < p.business_date) throw fail(422, 'STAY_OVERDUE', `This guest should have left on ${line.departure}. Check them out and make a new booking for the extra nights.`);
    if (departure <= line.departure) throw fail(422, 'EXTEND_NOT_LATER', `Choose a departure date after ${line.departure}.`, { field: 'departure' });
    nightsOf(line.departure, departure, 90);
    const room = await this.liveAssignment(trx, lineId);
    if (!room) throw fail(422, 'ROOM_REQUIRED', 'Give this guest a room first: the booking of their own continues in the same room.');
    const existing = (await sql<{ id: string; reservation_id: string; confirmation_no: string; status: string }>`
      SELECT l.id, l.reservation_id, r.confirmation_no, l.status FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      WHERE l.tenant_id = ${currentTenant().tenantId} AND l.continues_line_id = ${lineId} AND l.status IN ('OPTION','CONFIRMED','CHECKED_IN','CHECKED_OUT') LIMIT 1`.execute(trx)).rows[0] ?? null;
    const last = await trx.selectFrom('stay_night').select(['total_minor']).where('reservation_room_id', '=', lineId).orderBy('business_date', 'desc').limit(1).executeTakeFirst();
    const groupPrice = last ? BigInt(last.total_minor) : null;                     // what the guest paid for a night in the group: their last night
    const other = (await sql<{ from: string; conf: string }>`
      SELECT lower(a.stay_range)::text AS "from", r.confirmation_no AS conf FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${room.room_id} AND a.status IN ('ASSIGNED','IN_HOUSE') AND a.assignment_ref <> ${lineId} AND (${existing?.id ?? null}::uuid IS NULL OR a.assignment_ref <> ${existing?.id ?? null}::uuid)
        AND a.stay_range && daterange(${line.departure}::date, ${departure}::date) ORDER BY lower(a.stay_range) LIMIT 1`.execute(trx)).rows[0] ?? null;
    const blocked = !!(await trx.selectFrom('room_block').select('id').where('room_id', '=', room.room_id).where('cancelled_at', 'is', null).where('start_date', '<', departure).where('end_date', '>', line.departure).executeTakeFirst());
    return { p, res, line, group: { id: group.id, code: `GRP-${String(group.seq).padStart(4, '0')}`, name: group.name }, room, existing, groupPrice, other, blocked };
  }
  /** Prices the nights after the group the way any booking is priced (rate, restrictions, taxes, the person's discount limit), starting on the group booking's last day. */
  private async stayOnQuote(propertyId: string, userId: string, b: Awaited<ReturnType<FrontDeskService['stayOnBase']>>, departure: string, price: 'RATE' | 'GROUP', discount?: { kind: 'PCT' | 'OFF'; value: string }) {
    const cur = b.res.currency; const nights = nightsOf(b.line.departure, departure, 90);
    let extra: Record<string, unknown> = {};
    if (discount?.kind === 'PCT') { const v = Number(discount.value); if (!(v > 0 && v <= 100)) throw fail(422, 'VALIDATION_FAILED', 'A percentage is between 0 and 100', { field: 'discount' }); extra = { discountPct: v }; }
    else if (discount?.kind === 'OFF') { const off = Money.parse(discount.value, cur).minor; if (off <= 0n) throw fail(422, 'VALIDATION_FAILED', 'Give the amount taken off each night', { field: 'discount' }); extra = { discountAmount: fmt(off * BigInt(nights.length), cur).amount }; }
    else if (price === 'GROUP' && b.groupPrice !== null) extra = { nightPrices: nights.map((d) => ({ date: d, price: fmt(b.groupPrice!, cur).amount })) };
    const channel = ['DIRECT', 'PHONE', 'WALKIN'].includes(b.res.channel) ? b.res.channel : 'WALKIN';
    const q = await this.rates.quote(propertyId, userId, QuoteRequest.parse({ arrival: b.line.departure, departure, adults: b.line.adults, children: b.line.children, extraBeds: b.line.extra_beds, channel, residency: b.res.residency, roomTypeId: b.line.room_type_id, ...extra }));
    const mine = (q.options as unknown as StayOnOption[]).filter((o) => o.roomType.id === b.line.room_type_id);
    const opt = mine.find((o) => o.plan.id === b.line.rate_plan_id && o.quoteToken) ?? mine.find((o) => o.quoteToken) ?? mine.find((o) => o.plan.id === b.line.rate_plan_id) ?? mine[0];
    if (!opt) throw fail(409, 'NOT_SELLABLE', 'This room type cannot be sold for these nights');
    return opt;
  }
  private stayOnRoom(b: Awaited<ReturnType<FrontDeskService['stayOnBase']>>) { return { number: b.room.number, free: !b.other && !b.blocked, conflictFrom: b.other?.from ?? null, conflictBooking: b.other?.conf ?? null, blocked: b.blocked }; }
  async stayOnPreview(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.StayOnPreview>) {
    const b = await this.tdb.tx((trx) => this.stayOnBase(trx, propertyId, id, lineId, i.departure, false));
    const opt = await this.stayOnQuote(propertyId, userId, b, i.departure, i.price, i.discountKind && i.discountValue ? { kind: i.discountKind, value: i.discountValue } : undefined);
    const cur = b.res.currency;
    return { group: { code: b.group.code, name: b.group.name }, groupBooking: b.res.confirmation_no, from: b.line.departure, departure: i.departure, price: i.price,
      groupPrice: b.groupPrice !== null ? fmt(b.groupPrice, cur) : null,
      nights: opt.nights.map((n) => ({ date: n.date, rate: n.total, price: n.payable })), subtotal: opt.subtotal, discount: opt.discount, total: opt.totalExTax, taxTotal: opt.taxTotal, totalIncTax: opt.totalIncTax,
      bookable: !!opt.quoteToken || opt.discount?.status === 'APPROVAL_REQUIRED', reasons: opt.reasons, approvalRequired: opt.discount?.status === 'APPROVAL_REQUIRED', room: this.stayOnRoom(b),
      existing: b.existing ? { reservationId: b.existing.reservation_id, confirmationNo: b.existing.confirmation_no, status: b.existing.status } : null };
  }
  /** Books the nights after the group as a booking of the guest's own, in the same room. The group booking does not change. */
  async stayOn(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.StayOn>) {
    const probe = await this.tdb.tx((trx) => this.stayOnBase(trx, propertyId, id, lineId, i.departure, false));
    const refuse = (b: typeof probe) => {
      if (b.existing) throw fail(409, 'STAY_ON_EXISTS', `This guest already has a booking of their own after the group: ${b.existing.confirmation_no}. Change that booking instead.`, { reservationId: b.existing.reservation_id, confirmationNo: b.existing.confirmation_no });
      if (b.other) throw fail(409, 'ROOM_NOT_FREE_FOR_STAY_ON', `Room ${b.room.number} is booked by someone else (${b.other.conf}) from ${b.other.from}. Move that booking to another room first, or book this guest separately.`, { conflictFrom: b.other.from, conflictBooking: b.other.conf });
      if (b.blocked) throw fail(409, 'ROOM_BLOCKED', `Room ${b.room.number} is out of order / out of service on some of these nights. Book the guest separately in another room.`);
    };
    refuse(probe);
    const opt = await this.stayOnQuote(propertyId, userId, probe, i.departure, i.price, i.discount);
    if (opt.discount?.status === 'APPROVAL_REQUIRED') throw fail(403, 'APPROVAL_REQUIRED', `This is ${opt.discount.pct}% below the rate, more than you may give. Ask a manager to book the extra nights, or use today's rate.`);
    if (!opt.quoteToken) throw new HttpException({ code: 'NOT_SELLABLE', message: 'These nights cannot be sold on this rate', reasons: opt.reasons }, 409);
    const priced = i.discount ? (i.discount.kind === 'PCT' ? `${i.discount.value}% off the rate` : `${i.discount.value} off each night`) : i.price === 'GROUP' && opt.discount ? 'at the group price' : 'at the rates in force';
    return this.tdb.tx(async (trx) => {
      const b = await this.stayOnBase(trx, propertyId, id, lineId, i.departure, true); refuse(b);
      const reason = i.discount ? i.discount.reason : { code: 'CORPORATE' as const, note: `${b.group.code}: the group's price, kept for the nights after the group` };
      const made = await this.res.createIn(trx, propertyId, userId, { guestId: b.res.guest_id, lines: [{ quoteToken: opt.quoteToken! }], source: b.res.source as never, ...(opt.discount ? { discountReason: reason } : {}),
        notesInternal: `Stays on after group ${b.group.code} (booking ${b.res.confirmation_no}, room ${b.room.number}).` } as never);
      const newLine = await trx.selectFrom('reservation_room').select(['id', 'room_type_id', 'arrival', 'departure', 'package_parts']).where('reservation_id', '=', made.id as string).executeTakeFirstOrThrow();
      // the guest arrived with the group: what the rate gives only on the arrival night (an airport pick-up) is not given, nor charged, again
      const kept = withoutArrivalParts(readSnap(newLine.package_parts));
      await trx.updateTable('reservation_room').set({ continues_line_id: lineId, package_parts: kept ? JSON.stringify(kept) : null } as never).where('id', '=', newLine.id).execute();
      try { await this.res.assignIn(trx, propertyId, { id: newLine.id, room_type_id: newLine.room_type_id, arrival: String(newLine.arrival).slice(0, 10), departure: String(newLine.departure).slice(0, 10) }, b.room.room_id, 'STAY_ON'); }
      catch (e) { if ((e as { response?: { code?: string } }).response?.code === 'ROOM_NOT_FREE') throw fail(409, 'ROOM_NOT_FREE_FOR_STAY_ON', `Room ${b.room.number} is booked by someone else for some of these nights. Move that booking first, or book this guest separately.`); throw e; }
      const n = nightsOf(b.line.departure, i.departure).length;
      await this.res.history(trx, propertyId, id, { lineId, action: 'STAY_ON_BOOKED', reason: `Stays on in a booking of their own, ${made.confirmationNo as string}: ${b.line.departure} to ${i.departure} (${n} night${n === 1 ? '' : 's'}), ${priced}. This booking is unchanged.`,
        details: { reservationId: made.id, confirmationNo: made.confirmationNo, from: b.line.departure, departure: i.departure, price: i.discount ? 'DISCOUNT' : i.price } });
      await this.audit.record(trx, { action: 'frontdesk.stay_on', resourceType: 'reservation', resourceId: id, propertyId, after: { reservationId: made.id, confirmationNo: made.confirmationNo, from: b.line.departure, departure: i.departure, room: b.room.number, total: opt.totalExTax.amount }, ...(i.discount ? { reasonCode: i.discount.reason.code } : {}), note: `${n} night(s) ${priced}` });
      return { reservation: await this.res.detail(trx, propertyId, made.id as string), groupBooking: { reservationId: id, confirmationNo: b.res.confirmation_no, departure: b.line.departure } };
    });
  }
  /** The people registered for the group stay, as check-in takes them, with their documents: the guest does not show them again to move onto their own booking. */
  private async carryOccupants(trx: Trx, lineId: string): Promise<Occupant[]> {
    const rows = await trx.selectFrom('stay_guest').selectAll().where('reservation_room_id', '=', lineId).where('voided_at', 'is', null).orderBy('is_primary', 'desc').orderBy('created_at').execute();
    return rows.map((r) => ({ fullName: r.full_name, isPrimary: r.is_primary, ageGroup: r.age_group as 'ADULT' | 'CHILD', idType: (r.id_type ?? null) as never, idNumber: r.id_type && r.id_number_sealed ? this.box.open(r.id_number_sealed, this.aad(lineId)) : null,
      nationality: r.nationality ?? null, idExpiry: r.id_expiry ? String(r.id_expiry).slice(0, 10) : null, guestType: (r.guest_type ?? null) as never, documents: (r.documents ?? {}) as never, foreign: (r.foreign_details ?? null) as never,
      relationship: r.relationship ?? null, guardianIndex: r.guardian_id ? Math.max(-1, rows.findIndex((x) => x.id === r.guardian_id)) : null, useIdOnFile: false } as unknown as Occupant)).map((o) => ((o as { guardianIndex: number | null }).guardianIndex === -1 ? { ...o, guardianIndex: null } : o));
  }
  /**
   * On the last day of a group booking, moves the guest onto the booking of their own that continues it: the group room is checked out (its bill goes where the group's bills go)
   * and the new booking is checked in to the same room with the same registered people, in one step. The room is not marked for cleaning, and there is no early or late fee.
   */
  async changeover(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.Changeover>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId); const bd = p.business_date;
      const { res, lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const next = await trx.selectFrom('reservation_room as l').innerJoin('reservation as r', 'r.id', 'l.reservation_id').select(['l.id', 'l.reservation_id', 'l.status', 'l.arrival', 'r.confirmation_no'])
        .where('l.continues_line_id', '=', lineId).where('l.status', 'in', ['OPTION', 'CONFIRMED']).executeTakeFirst();
      if (!next) throw fail(404, 'NO_STAY_ON', 'This guest has no booking of their own to move onto. Book the nights after the group first (Stay on).');
      if (line.status !== 'CHECKED_IN') throw fail(409, 'NOT_CHECKED_IN', 'The guest is not in the house on the group booking.');
      if (next.status !== 'CONFIRMED') throw fail(409, 'STAY_ON_NOT_CONFIRMED', `Booking ${next.confirmation_no} is still on hold. Confirm it first.`);
      // the last day of the group booking counts as come although the night before it has not been closed yet
      const left = (await leavingDates(trx, propertyId, [lineId], this.clock.now())).get(lineId)!, today = this.arrivalDay(p); const day = left < today ? left : today;
      if (day < line.departure) throw fail(422, 'CHANGEOVER_TOO_EARLY', `The guest moves onto their own booking on ${line.departure}, the last day of the group booking.`);
      if (bd > line.departure || String(next.arrival).slice(0, 10) !== line.departure) throw fail(422, 'CHANGEOVER_DATES', `The group booking ended on ${line.departure} and ${next.confirmation_no} starts on ${String(next.arrival).slice(0, 10)}. Check the guest out and in by hand.`);
      const room = await this.liveAssignment(trx, lineId);
      if (!room) throw fail(422, 'ROOM_REQUIRED', 'The group booking has no room.');
      const people = await this.carryOccupants(trx, lineId);
      if (!people.length) throw fail(422, 'REGISTRATION_INCOMPLETE', 'Nobody is registered on the group booking. Check the guest in to their own booking by hand.');
      await this.checkOutIn(trx, propertyId, id, lineId, userId, {}, true);
      const flags = await this.checkInIn(trx, propertyId, next.reservation_id, next.id, userId, { roomId: room.room_id, occupants: people, purposeOfVisit: line.purpose_of_visit, allowNotReady: false, complianceApproval: i.complianceApproval, continuing: line.departure });
      const orders = await foodFollows(trx, lineId, { reservationId: next.reservation_id, lineId: next.id, folioId: (await this.folios.ensureGuestFolio(trx, propertyId, next.reservation_id)).id });
      const bags = await laundryFollows(trx, lineId, { reservationId: next.reservation_id, lineId: next.id });
      await this.res.history(trx, propertyId, id, { lineId, action: 'MOVED_TO_OWN_BOOKING', reason: `Checked out of the group and continues in room ${room.number} on ${next.confirmation_no}`, details: { reservationId: next.reservation_id, confirmationNo: next.confirmation_no } });
      await this.res.history(trx, propertyId, next.reservation_id, { lineId: next.id, action: 'CONTINUES_GROUP_STAY', reason: `Continues the group stay of ${res.confirmation_no} in room ${room.number}`, details: { reservationId: id, confirmationNo: res.confirmation_no, ...(orders.length ? { orders } : {}), ...(bags.length ? { laundry: bags } : {}) } });
      await this.audit.record(trx, { action: 'frontdesk.changeover', resourceType: 'reservation', resourceId: next.reservation_id, propertyId, after: { from: res.confirmation_no, to: next.confirmation_no, room: room.number, people: people.length, ...(orders.length ? { orders } : {}), ...(bags.length ? { laundry: bags } : {}) } });
      return { groupBooking: await this.res.detail(trx, propertyId, id), reservation: await this.res.detail(trx, propertyId, next.reservation_id), checkIn: flags };
    });
  }

  // ───────────── registration card ─────────────
  /** `onCard`: the registration card, which the law requires to show the full ID number. People who hold the view-ID right get it without a second-factor prompt each time (the desk prints a card for every guest); each printing is recorded. */
  async occupants(propertyId: string, id: string, lineId: string, userId: string, reveal: boolean, onCard = false) {
    if (reveal) { await this.res.requirePermission(userId, 'frontdesk.view_id', propertyId); if (!onCard) await this.res.requireFreshMfa(); }
    return this.tdb.tx(async (trx) => {
      await this.res.prop(trx, propertyId);
      const { lines } = await this.res.load(trx, propertyId, id);
      if (!lines.find((l) => l.id === lineId)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const rows = await trx.selectFrom('stay_guest').selectAll().where('reservation_room_id', '=', lineId).where('voided_at', 'is', null).orderBy('is_primary', 'desc').orderBy('created_at').execute();
      if (reveal) await this.audit.record(trx, { action: 'frontdesk.view_id', resourceType: 'reservation', resourceId: id, propertyId, note: onCard ? `${rows.length} document(s) printed on the registration card` : `${rows.length} document(s) revealed` });
      return { items: rows.map((r) => ({ id: r.id, fullName: r.full_name, isPrimary: r.is_primary, ageGroup: r.age_group, idType: r.id_type, idNumber: !r.id_type || !r.id_number_sealed ? null : reveal ? this.box.open(r.id_number_sealed, this.aad(lineId)) : maskId(r.id_type as IdType, r.id_last4!),
        nationality: r.nationality, idExpiry: r.id_expiry, guestType: r.guest_type, documents: r.documents ?? {}, foreign: r.foreign_details ?? null, guardianId: r.guardian_id, relationship: r.relationship })), registration: await this.registrationOf(trx, propertyId, id, rows) };
    });
  }

  /** The foreign-guest register for a period, as a spreadsheet to hand to the FRO / Hotel Eye. Shows the full passport numbers, so it needs the view-ID permission and a fresh second factor, and is recorded. */
  async foreignRegister(propertyId: string, userId: string, from: string, to: string) {
    await this.res.requirePermission(userId, 'frontdesk.view_id', propertyId); await this.res.requireFreshMfa();
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const rows = await sql<{ line: string; conf: string; arrival: string; departure: string; room: string | null; name: string; type: string | null; nat: string | null; id_type: string | null; sealed: string | null; expiry: string | null; foreign: Record<string, unknown> | null }>`
        SELECT l.id AS line, r.confirmation_no AS conf, l.arrival::text AS arrival, l.departure::text AS departure, rm.number AS room, s.full_name AS name, s.guest_type AS type, s.nationality AS nat, s.id_type, s.id_number_sealed AS sealed, s.id_expiry::text AS expiry, s.foreign_details AS foreign
        FROM stay_guest s JOIN reservation_room l ON l.tenant_id = s.tenant_id AND l.id = s.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND a.status IN ('IN_HOUSE','DEPARTED') LEFT JOIN room rm ON rm.id = a.room_id
        WHERE s.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND s.voided_at IS NULL AND l.status IN ('CHECKED_IN','CHECKED_OUT')
          AND (s.guest_type IN ('FOREIGN_ADULT','FOREIGN_MINOR','POC_HOLDER') OR s.foreign_details IS NOT NULL) AND l.arrival <= ${to}::date AND l.departure >= ${from}::date
        ORDER BY l.arrival, r.confirmation_no, s.created_at`.execute(trx);
      await this.audit.record(trx, { action: 'frontdesk.view_id', resourceType: 'property', resourceId: propertyId, propertyId, note: `foreign-guest register ${from}..${to}: ${rows.rows.length} record(s) revealed` });
      const f = (r: { foreign: Record<string, unknown> | null }, k: string) => { const v = r.foreign?.[k]; return v === undefined || v === null ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v); };
      const keys = ['passportIssuePlace', 'visaType', 'stayExpiry', 'entryDate', 'entryPort', 'localAddress', 'nextDestination', 'froInstruction', 'formCRef', 'residentialPermitRef', 'remarks'];
      return { filename: `${p.code}-foreign-guest-register-${from}_${to}.csv`, count: rows.rows.length, csv: toCsv(['Booking', 'Room', 'Arrival', 'Departure', 'Name', 'Guest type', 'Nationality', 'ID type', 'ID number', 'ID expiry', 'Passport issued at', 'Visa type', 'Permitted stay until', 'Entry date', 'Entry port', 'Local address', 'Next destination', 'FRO instruction', 'Form C ref', 'Residential permit ref', 'Remarks'],
        rows.rows.map((r) => [r.conf, r.room, r.arrival, r.departure, r.name, r.type, r.nat, r.id_type, r.sealed ? this.box.open(r.sealed, this.aad(r.line)) : '', r.expiry, ...keys.map((k) => f(r, k))])) };
    });
  }

  // ───────────── Hotel Eye (entered by hand on the police portal) ─────────────
  /** Everyone who stayed recently or is here now, with whether they have been entered on Hotel Eye. IDs are masked. */
  async hotelEyeList(propertyId: string, qIn: { state: 'pending' | 'done' | 'all'; from?: string; to?: string }) {
    return this.tdb.tx(async (trx) => {
      const bd = (await this.res.prop(trx, propertyId)).business_date;
      const q = { state: qIn.state, to: qIn.to ?? bd, from: qIn.from ?? new Date(new Date(`${bd}T00:00:00Z`).getTime() - 3 * 86_400_000).toISOString().slice(0, 10) };
      const rows = await sql<{ id: string; line: string; reservation: string; conf: string; arrival: string; departure: string; room: string | null; name: string; type: string | null; nat: string | null; id_type: string | null; last4: string | null; age: string; at: string | null; by: string | null; ref: string | null }>`
        SELECT s.id, l.id AS line, r.id AS reservation, r.confirmation_no AS conf, l.arrival::text AS arrival, l.departure::text AS departure, rm.number AS room, s.full_name AS name, s.guest_type AS type, s.nationality AS nat,
               s.id_type, s.id_last4 AS last4, s.age_group AS age, s.he_entered_at::text AS at, u.full_name AS by, s.he_ref AS ref
        FROM stay_guest s JOIN reservation_room l ON l.tenant_id = s.tenant_id AND l.id = s.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND a.status IN ('IN_HOUSE','DEPARTED') LEFT JOIN room rm ON rm.id = a.room_id LEFT JOIN staff_user u ON u.id = s.he_entered_by
        WHERE s.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND s.voided_at IS NULL AND l.status IN ('CHECKED_IN','CHECKED_OUT') AND l.departure >= ${q.from}::date AND l.arrival <= ${q.to}::date
          ${q.state === 'pending' ? sql`AND s.he_entered_at IS NULL` : q.state === 'done' ? sql`AND s.he_entered_at IS NOT NULL` : sql``}
        ORDER BY l.arrival, r.confirmation_no, s.is_primary DESC, s.created_at LIMIT 500`.execute(trx);
      const open = await sql<{ n: string }>`SELECT count(*)::text AS n FROM stay_guest s JOIN reservation_room l ON l.tenant_id = s.tenant_id AND l.id = s.reservation_room_id
        WHERE s.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND s.voided_at IS NULL AND l.status IN ('CHECKED_IN','CHECKED_OUT') AND l.departure >= ${q.from}::date AND l.arrival <= ${q.to}::date AND s.he_entered_at IS NULL`.execute(trx);
      return { pending: Number(open.rows[0]!.n), items: rows.rows.map((r) => ({ id: r.id, lineId: r.line, reservationId: r.reservation, confirmationNo: r.conf, room: r.room, arrival: r.arrival, departure: r.departure, name: r.name, ageGroup: r.age, guestType: r.type, nationality: r.nat,
        idType: r.id_type, idLast4: r.last4, entered: r.at ? { at: r.at, by: r.by, ref: r.ref } : null })) };
    });
  }

  /** One person's details laid out the way they are typed into the portal: each value separately, ready to copy. Shows the full document number, so it needs the view-ID permission and a fresh second factor, and is recorded. */
  async hotelEyeDetail(propertyId: string, userId: string, guestId: string) {
    await this.res.requirePermission(userId, 'frontdesk.view_id', propertyId); await this.res.requireFreshMfa();
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const rows = await sql<{ line: string; reservation: string; conf: string; arrival: string; departure: string; room: string | null; name: string; type: string | null; nat: string | null; id_type: string | null; sealed: string | null; expiry: string | null; age: string; foreign: Record<string, unknown> | null; phone: string | null; at: string | null; ref: string | null }>`
        SELECT l.id AS line, r.id AS reservation, r.confirmation_no AS conf, l.arrival::text AS arrival, l.departure::text AS departure, rm.number AS room, s.full_name AS name, s.guest_type AS type, s.nationality AS nat, s.id_type, s.id_number_sealed AS sealed,
               s.id_expiry::text AS expiry, s.age_group AS age, s.foreign_details AS foreign, g.phone, s.he_entered_at::text AS at, s.he_ref AS ref
        FROM stay_guest s JOIN reservation_room l ON l.tenant_id = s.tenant_id AND l.id = s.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.id = r.guest_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND a.status IN ('IN_HOUSE','DEPARTED') LEFT JOIN room rm ON rm.id = a.room_id
        WHERE s.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND s.id = ${guestId} AND s.voided_at IS NULL`.execute(trx);
      const r = rows.rows[0];
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Guest not found' });
      await this.audit.record(trx, { action: 'frontdesk.view_id', resourceType: 'stay_guest', resourceId: guestId, propertyId, note: 'opened for Hotel Eye entry' });
      const fd = (k: string) => { const v = r.foreign?.[k]; return v === undefined || v === null ? null : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v); };
      const fields: Array<{ key: string; value: string | null }> = [
        { key: 'name', value: r.name }, { key: 'guestType', value: r.type }, { key: 'ageGroup', value: r.age }, { key: 'nationality', value: r.nat }, { key: 'idType', value: r.id_type },
        { key: 'idNumber', value: r.sealed ? this.box.open(r.sealed, this.aad(r.line)) : null }, { key: 'idExpiry', value: r.expiry },
        { key: 'arrival', value: r.arrival }, { key: 'departure', value: r.departure }, { key: 'room', value: r.room }, { key: 'phone', value: r.phone }, { key: 'property', value: p.code },
        ...['passportIssuePlace', 'visaType', 'stayExpiry', 'entryDate', 'entryPort', 'localAddress', 'nextDestination', 'formCRef', 'residentialPermitRef', 'remarks'].map((k) => ({ key: k, value: fd(k) })),
      ];
      return { id: guestId, confirmationNo: r.conf, fields: fields.filter((f) => f.value), entered: r.at ? { at: r.at, ref: r.ref } : null };
    });
  }

  async hotelEyeMark(propertyId: string, userId: string, guestId: string, entered: boolean, ref: string | null) {
    return this.tdb.tx(async (trx) => {
      const s = await trx.selectFrom('stay_guest').select(['id', 'he_entered_at']).where('id', '=', guestId).where('property_id', '=', propertyId).where('voided_at', 'is', null).forUpdate().executeTakeFirst();
      if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Guest not found' });
      if (entered && s.he_entered_at) throw new ConflictException({ code: 'ALREADY_ENTERED', message: 'This person is already marked as entered on Hotel Eye' });
      await trx.updateTable('stay_guest').set(entered ? { he_entered_at: sql`now()`, he_entered_by: userId, he_ref: ref } : { he_entered_at: null, he_entered_by: null, he_ref: null } as never).where('id', '=', guestId).execute();
      await this.audit.record(trx, { action: entered ? 'hoteleye.entered' : 'hoteleye.undone', resourceType: 'stay_guest', resourceId: guestId, propertyId, after: entered ? { ref } : undefined });
      return { id: guestId, entered };
    });
  }

  /** How complete the stored card is, by the matrix as it stands now. */
  private async registrationOf(trx: Trx, propertyId: string, reservationId: string, rows: Array<{ full_name: string; age_group: string; id_type: string | null; nationality: string | null; id_expiry: string | null; guest_type: string | null; documents: unknown; foreign_details: unknown; guardian_id: string | null; id: string }>) {
    if (await homeCountry(trx) !== 'PK') return noMatrix(rows.map((x) => x.full_name));
    const p = await trx.selectFrom('property').select('nicop_alone_ok').where('id', '=', propertyId).executeTakeFirstOrThrow();
    const r = await trx.selectFrom('reservation').select('company_id').where('id', '=', reservationId).executeTakeFirstOrThrow();
    const people: CardPerson[] = rows.map((x) => ({ name: x.full_name, ageGroup: x.age_group as 'ADULT' | 'CHILD', guestType: (x.guest_type ?? suggestGuestType({ nationality: x.nationality, ageGroup: x.age_group as 'ADULT' | 'CHILD', idType: x.id_type })) as GuestType,
      hasId: !!x.id_type, documents: (x.documents ?? {}) as CardPerson['documents'], foreign: (x.foreign_details ?? null) as CardPerson['foreign'], hasGuardian: !!x.guardian_id && rows.some((g) => g.id === x.guardian_id && !!g.id_type), idExpiry: x.id_expiry }));
    return evaluateCard(people, { corporate: !!r.company_id, nicopAloneOk: p.nicop_alone_ok });
  }

  /** Everything the printed registration card shows. The full document numbers need the same permission and fresh second factor as seeing them on screen; the print is recorded either way by that rule. */
  /** Full ID numbers are printed for everyone who holds the view-ID right; anyone else who may see the booking gets the card with the numbers masked. */
  async registrationCard(propertyId: string, id: string, lineId: string, userId: string) {
    const full = await this.res.requirePermission(userId, 'frontdesk.view_id', propertyId).then(() => true, () => false);
    const occ = await this.occupants(propertyId, id, lineId, userId, full, true);
    return this.tdb.tx(async (trx) => {
      const tenantId = currentTenant().tenantId;
      const p = await trx.selectFrom('property').select(['name', 'business_date', 'legal_entity_id', 'currency', 'check_in_time', 'check_out_time', 'registration_rules']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      const le = await trx.selectFrom('legal_entity').select('name').where('id', '=', p.legal_entity_id).executeTakeFirstOrThrow();
      const l = await sql<{ confirmation_no: string; arrival: string; departure: string; adults: number; children: number; type: string; room: string | null; guest_name: string; guest_phone: string | null; purpose: string | null; checked_in_at: string | null;
        subtotal: string; discount: string; total: string; signature: string | null; signed_at: string | null; signed_name: string | null; signed_rules: string | null }>`
        SELECT r.confirmation_no, l.arrival::text AS arrival, l.departure::text AS departure, l.adults, l.children, rt.name AS type, rm.number AS room, g.full_name AS guest_name, g.phone AS guest_phone,
               l.purpose_of_visit AS purpose, l.checked_in_at::text AS checked_in_at, l.subtotal_minor::text AS subtotal, l.discount_minor::text AS discount, l.total_minor::text AS total,
               l.reg_signature AS signature, l.reg_signed_at::text AS signed_at, l.reg_signed_name AS signed_name, l.reg_rules AS signed_rules
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.id = r.guest_id JOIN room_type rt ON rt.id = l.room_type_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND a.status IN ('ASSIGNED','IN_HOUSE','ENDED') LEFT JOIN room rm ON rm.id = a.room_id
        WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.id = ${lineId} AND r.id = ${id} ORDER BY a.created_at DESC NULLS LAST LIMIT 1`.execute(trx);
      const row = l.rows[0];
      if (!row) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const nights = await sql<{ rate: string; n: number }>`SELECT (room_minor + extras_minor)::text AS rate, count(*)::int AS n FROM stay_night WHERE tenant_id = ${tenantId} AND reservation_room_id = ${lineId} GROUP BY 1 ORDER BY min(business_date)`.execute(trx);
      const paid = await sql<{ advance: string }>`
        SELECT COALESCE(sum(CASE WHEN py.kind = 'REFUND' THEN -py.amount_minor ELSE py.amount_minor END), 0)::text AS advance
        FROM payment py JOIN folio f ON f.id = py.folio_id WHERE py.tenant_id = ${tenantId} AND f.reservation_id = ${id} AND py.status = 'CAPTURED'`.execute(trx);
      const totalNights = nights.rows.reduce((t, x) => t + x.n, 0) || nightsOf(row.arrival, row.departure, 366).length;
      return { home: await homeCountry(trx), company: le.name, property: p.name, confirmationNo: row.confirmation_no, room: row.room, roomType: row.type, arrival: row.arrival, departure: row.departure, adults: row.adults, children: row.children, printedOn: p.business_date, idRevealed: full,
        guestName: row.guest_name, guestPhone: row.guest_phone, purpose: row.purpose, checkInTime: p.check_in_time, checkOutTime: p.check_out_time, checkedInAt: row.checked_in_at,
        rent: { currency: p.currency, nights: totalNights, bands: nights.rows.map((x) => ({ nights: x.n, rateMinor: x.rate })), subtotalMinor: row.subtotal, discountMinor: row.discount, totalMinor: row.total, advanceMinor: paid.rows[0]?.advance ?? '0' },
        rules: row.signature ? (row.signed_rules ?? p.registration_rules ?? DEFAULT_RULES) : (p.registration_rules?.trim() || DEFAULT_RULES),
        signature: row.signature ? { image: row.signature, signedAt: row.signed_at, name: row.signed_name } : null,
        guests: occ.items.map((g) => ({ fullName: g.fullName, isPrimary: g.isPrimary, ageGroup: g.ageGroup, relationship: (g as any).relationship ?? null, idType: g.idType, idNumber: g.idNumber, nationality: g.nationality, idExpiry: g.idExpiry, guestType: g.guestType, documents: g.documents as Record<string, { state: string; note?: string | null }>, foreign: g.foreign as Record<string, unknown> | null })), complete: occ.registration.complete };
    });
  }

  async rulesText(propertyId: string) {
    return this.tdb.tx(async (trx) => { const p = await trx.selectFrom('property').select('registration_rules').where('id', '=', propertyId).executeTakeFirstOrThrow(); return { rules: p.registration_rules?.trim() || DEFAULT_RULES }; });
  }

  /** Stores the guest's on-screen signature with the rules they accepted (a snapshot, so later edits to the rules do not change what was signed). */
  async signCard(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.SignCard>) {
    return this.tdb.tx((trx) => this.signIn(trx, propertyId, id, lineId, userId, i));
  }
  private async signIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.SignCard>) {
    const tenantId = currentTenant().tenantId;
    const p = await trx.selectFrom('property').select('registration_rules').where('id', '=', propertyId).executeTakeFirstOrThrow();
    const rules = p.registration_rules?.trim() || DEFAULT_RULES;
    const r = await trx.updateTable('reservation_room').set({ reg_signature: i.signature, reg_signed_at: sql`now()`, reg_signed_name: i.name, reg_signed_by: userId, reg_rules: rules })
      .where('tenant_id', '=', tenantId).where('property_id', '=', propertyId).where('reservation_id', '=', id).where('id', '=', lineId).where('status', 'in', ['CONFIRMED', 'CHECKED_IN']).returning('id').executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This room line is not waiting for arrival or in house' });
    await this.audit.record(trx, { action: 'frontdesk.registration_signed', resourceType: 'reservation', resourceId: id, propertyId, after: { lineId, name: i.name } });
    return { signed: true };
  }

  async clearSignature(propertyId: string, id: string, lineId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.updateTable('reservation_room').set({ reg_signature: null, reg_signed_at: null, reg_signed_name: null, reg_signed_by: null, reg_rules: null })
        .where('tenant_id', '=', currentTenant().tenantId).where('property_id', '=', propertyId).where('reservation_id', '=', id).where('id', '=', lineId).where('reg_signature', 'is not', null).returning('id').executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'There is no signature on this room line' });
      await this.audit.record(trx, { action: 'frontdesk.registration_signature_cleared', resourceType: 'reservation', resourceId: id, propertyId, after: { lineId } });
      return { cleared: true };
    });
  }

  // ───────────── room rack (tape chart) ─────────────
  async rack(propertyId: string, q: z.infer<typeof S.RackQuery>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const bd = p.business_date;
      const today = this.arrivalDay(p);                                                  // ahead of the business date while last night's audit is late
      const from = q.from ?? bd, to = addDays(from, q.days), until = to > today ? to : addDays(today, 1);
      const days = nightsOf(from, to, 62);
      const tenantId = currentTenant().tenantId;
      // a room the guest has left shows as theirs only up to the day they left it (rooms left before the dates were cut short on leaving still hold the booked ones)
      const shownTo = sql`CASE WHEN a.status <> 'ENDED' THEN upper(a.stay_range) ELSE GREATEST(lower(a.stay_range) + 1, LEAST(upper(a.stay_range), CASE WHEN a.end_reason = 'CHECK_OUT' THEN l.departure ELSE (a.ended_at AT TIME ZONE ${p.timezone})::date END)) END`;
      const [rooms, types, floors, stays, inHouseRows, blocks, unassigned, avail, counts] = await Promise.all([
        trx.selectFrom('room').select(['id', 'number', 'room_type_id', 'floor_id', 'hk_status']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').execute(),
        trx.selectFrom('room_type').select(['id', 'code', 'name', 'sort_order']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
        trx.selectFrom('floor').select(['id', 'name']).where('property_id', '=', propertyId).execute(),
        sql<{ assignment_id: string; room_id: string; a_status: string; end_reason: string | null; lower: string; upper: string; line_id: string; line_status: string; arrival: string; departure: string; reservation_id: string; confirmation_no: string; at_risk: boolean; source: string; guest_name: string; vip: boolean; adults: number; children: number }>`
          SELECT a.id AS assignment_id, a.room_id, a.status AS a_status, a.end_reason, lower(a.stay_range)::text AS lower, (${shownTo})::text AS upper, l.id AS line_id, l.status AS line_status,
                 l.arrival::text AS arrival, l.departure::text AS departure, r.id AS reservation_id, r.confirmation_no, r.at_risk, r.source, g.full_name AS guest_name, g.vip, l.adults, l.children
          FROM room_assignment a JOIN reservation_room l ON l.id = a.assignment_ref JOIN reservation r ON r.id = l.reservation_id JOIN guest g ON g.id = r.guest_id
          WHERE a.tenant_id = ${tenantId} AND a.property_id = ${propertyId} AND lower(a.stay_range) < ${until}::date AND (${shownTo}) > ${from}::date
            AND (a.status IN ('ASSIGNED','IN_HOUSE') OR (a.status = 'ENDED' AND a.end_reason IN ('CHECK_OUT','ROOM_MOVE')))
          ORDER BY a.stay_range`.execute(trx),
        // who is in each room now, whatever dates are on screen: a guest due out today, or overdue, has no night left on the chart but is still in the room
        sql<{ room_id: string; reservation_id: string; line_id: string; confirmation_no: string; guest_name: string; departure: string }>`
          SELECT a.room_id, r.id AS reservation_id, l.id AS line_id, r.confirmation_no, g.full_name AS guest_name, l.departure::text AS departure
          FROM room_assignment a JOIN reservation_room l ON l.id = a.assignment_ref JOIN reservation r ON r.id = l.reservation_id JOIN guest g ON g.id = r.guest_id
          WHERE a.tenant_id = ${tenantId} AND a.property_id = ${propertyId} AND a.status = 'IN_HOUSE'`.execute(trx),
        trx.selectFrom('room_block').select(['id', 'room_id', 'block_type', 'start_date', 'end_date', 'reason']).where('property_id', '=', propertyId).where('cancelled_at', 'is', null).where('start_date', '<', to).where('end_date', '>', from).execute(),
        sql<{ line_id: string; reservation_id: string; confirmation_no: string; room_type_id: string; arrival: string; departure: string; line_status: string; guest_name: string; at_risk: boolean }>`
          SELECT l.id AS line_id, r.id AS reservation_id, r.confirmation_no, l.room_type_id, l.arrival::text AS arrival, l.departure::text AS departure, l.status AS line_status, g.full_name AS guest_name, r.at_risk
          FROM reservation_room l JOIN reservation r ON r.id = l.reservation_id JOIN guest g ON g.id = r.guest_id
          WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.status IN ('OPTION','CONFIRMED') AND daterange(l.arrival, l.departure) && daterange(${from}::date, ${to}::date)
            AND NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.assignment_ref = l.id AND a.status IN ('ASSIGNED','IN_HOUSE'))
          ORDER BY l.arrival, r.confirmation_no`.execute(trx),
        this.inv.getAvailability(trx, propertyId, from, to),
        sql<{ k: string; n: number }>`
          SELECT k, count(*)::int AS n FROM (
            SELECT CASE WHEN l.status = 'CONFIRMED' AND l.arrival BETWEEN ${bd}::date AND ${today}::date THEN 'arrivalsPending'
                        WHEN l.status = 'CHECKED_IN' AND l.arrival BETWEEN ${bd}::date AND ${today}::date THEN 'arrivalsDone' END AS k
            FROM reservation_room l WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId}
            -- apart from the arrivals: with the audit late, someone who came last night for one night is both
            UNION ALL SELECT CASE WHEN l.status = 'CHECKED_IN' AND l.departure BETWEEN ${bd}::date AND ${today}::date THEN 'departuresPending'
                        WHEN l.status = 'CHECKED_OUT' AND l.checked_out_business_date >= ${bd}::date THEN 'departuresDone' END AS k
            FROM reservation_room l WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId}
            UNION ALL SELECT 'inHouse' FROM reservation_room l WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.status = 'CHECKED_IN'
            UNION ALL SELECT 'overdueDepartures' FROM reservation_room l WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.status = 'CHECKED_IN' AND l.departure < ${bd}::date
            UNION ALL SELECT 'noShowCandidates' FROM reservation_room l WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.status = 'CONFIRMED' AND l.arrival < ${bd}::date
              AND NOT EXISTS (SELECT 1 FROM late_arrival_hold h WHERE h.tenant_id = l.tenant_id AND h.reservation_room_id = l.id AND h.business_date = ${addDays(bd, -1)}::date AND h.outcome = 'HELD')
            UNION ALL SELECT 'atRisk' FROM reservation_room l JOIN reservation r ON r.id = l.reservation_id WHERE l.tenant_id = ${tenantId} AND l.property_id = ${propertyId} AND l.status = 'CONFIRMED' AND r.at_risk
          ) t WHERE k IS NOT NULL GROUP BY k`.execute(trx),
      ]);
      // a room held for a guest's planned move (D4) shows from the night they move in, marked as a move
      const holds = await sql<typeof stays.rows[number]>`
        SELECT a.id AS assignment_id, a.room_id, 'ASSIGNED' AS a_status, NULL AS end_reason, lower(a.stay_range)::text AS lower, upper(a.stay_range)::text AS upper, l.id AS line_id, 'MOVE_IN' AS line_status,
               l.arrival::text AS arrival, l.departure::text AS departure, r.id AS reservation_id, r.confirmation_no, r.at_risk, r.source, g.full_name AS guest_name, g.vip, l.adults, l.children
        FROM room_move m JOIN room_assignment a ON a.tenant_id = m.tenant_id AND a.id = m.hold_id JOIN reservation_room l ON l.tenant_id = m.tenant_id AND l.id = m.reservation_room_id
          JOIN reservation r ON r.tenant_id = m.tenant_id AND r.id = m.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE m.tenant_id = ${tenantId} AND m.property_id = ${propertyId} AND m.status = 'PLANNED' AND a.status = 'ASSIGNED' AND lower(a.stay_range) < ${to}::date AND upper(a.stay_range) > ${from}::date`.execute(trx);
      stays.rows.push(...holds.rows);
      const n = Object.fromEntries(counts.rows.map((c) => [c.k, c.n])) as Record<string, number>;
      const typeOrder = new Map(types.map((t, k) => [t.id, k]));
      const numKey = (s: string) => Number(s.replace(/\D/g, '') || 0);
      const roomRows = rooms.sort((a, b) => (typeOrder.get(a.room_type_id) ?? 99) - (typeOrder.get(b.room_type_id) ?? 99) || numKey(a.number) - numKey(b.number) || a.number.localeCompare(b.number)).map((r) => {
        const myStays = stays.rows.filter((s) => s.room_id === r.id);
        const myBlocks = blocks.filter((b) => b.room_id === r.id);
        const inHouse = inHouseRows.rows.find((s) => s.room_id === r.id);
        const blockToday = myBlocks.find((b) => b.start_date <= bd && b.end_date > bd);
        const occupancy = inHouse ? 'OCCUPIED' : blockToday ? blockToday.block_type : 'VACANT';
        return {
          id: r.id, number: r.number, roomTypeId: r.room_type_id, floor: floors.find((f) => f.id === r.floor_id)?.name ?? null, hkStatus: r.hk_status, occupancy,
          readyToSell: occupancy === 'VACANT' && !notReady(r.hk_status),
          arrivingToday: myStays.some((s) => s.a_status === 'ASSIGNED' && s.lower <= today && s.upper > bd), dueOutToday: !!inHouse && inHouse.departure <= today,
          inHouse: inHouse ? { reservationId: inHouse.reservation_id, lineId: inHouse.line_id, confirmationNo: inHouse.confirmation_no, guestName: inHouse.guest_name, departure: inHouse.departure } : null,
          stays: myStays.filter((s) => s.lower < to).map((s) => ({ assignmentId: s.assignment_id, reservationId: s.reservation_id, lineId: s.line_id, confirmationNo: s.confirmation_no, guestName: s.guest_name, vip: s.vip,
            status: s.a_status === 'ENDED' ? 'DEPARTED' : s.line_status, from: s.lower, to: s.upper, arrival: s.arrival, departure: s.departure, adults: s.adults, children: s.children, atRisk: s.at_risk, source: s.source })),
          blocks: myBlocks.map((b) => ({ id: b.id, type: b.block_type, from: b.start_date, to: b.end_date, reason: b.reason })),
        };
      });
      const occupiedNow = roomRows.filter((r) => r.occupancy === 'OCCUPIED').length;
      return {
        propertyId, businessDate: bd, arrivalDate: today, from, to, days,
        roomTypes: types.map((t) => ({ id: t.id, code: t.code, name: t.name, availability: (avail.find((a) => a.roomTypeId === t.id)?.nights ?? []).map((x) => ({ date: x.date, sellable: x.sellable, reserved: x.reserved, held: x.held, available: x.available })) })),
        rooms: roomRows,
        unassigned: unassigned.rows.map((u) => ({ lineId: u.line_id, reservationId: u.reservation_id, confirmationNo: u.confirmation_no, roomTypeId: u.room_type_id, arrival: u.arrival, departure: u.departure, status: u.line_status, guestName: u.guest_name, atRisk: u.at_risk })),
        summary: {
          arrivals: { pending: n.arrivalsPending ?? 0, checkedIn: n.arrivalsDone ?? 0 }, departures: { pending: n.departuresPending ?? 0, checkedOut: n.departuresDone ?? 0 },
          inHouse: n.inHouse ?? 0, overdueDepartures: n.overdueDepartures ?? 0, noShowCandidates: n.noShowCandidates ?? 0, atRisk: n.atRisk ?? 0,
          rooms: { total: roomRows.length, occupied: occupiedNow, vacantClean: roomRows.filter((r) => r.occupancy === 'VACANT' && !notReady(r.hkStatus)).length, vacantDirty: roomRows.filter((r) => r.occupancy === 'VACANT' && notReady(r.hkStatus)).length,
            outOfOrder: roomRows.filter((r) => r.occupancy === 'OUT_OF_ORDER').length, outOfService: roomRows.filter((r) => r.occupancy === 'OUT_OF_SERVICE').length },
        },
      };
    });
  }
}
