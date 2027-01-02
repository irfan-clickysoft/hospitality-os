import { applyCompanyBilling } from '../companies/billing.js';
import { randomUUID } from 'node:crypto';
import { CANCEL_REASONS, type CancelCode, type Initiator } from './cancel-reasons.js';
import { consumeApproval } from '../discounts/approval-store.js';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Inject, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { DB, ResStatus, RoomMatch } from '@hos/db';
import { carriedCuts, cutPct, givenAgain, perNightDiscounts, toBp } from '../rates/night-discount.js';
import { Money, addDays, hoursBeforeArrival, nightsOf } from '@hos/domain-types';
import { cancellationFee, depositFor, noShowFee, type CancellationRule, type DepositRule } from '@hos/rates';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { ComplianceService } from '../compliance/compliance.service.js';
import { FolioService } from '../folio/folio.service.js';
import { arrivalDay } from '../folio/leaving-date.js';
import { GuestsService } from '../guests/guests.service.js';
import { residencyOf } from '../guests/schemas.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { holdHasMoney } from './hold-money.js';
import { AlertsService } from './alerts.js';
import { AgentsService, agentIdOn, assertAgent } from './agents.js';
import { SegmentsService } from './segments.js';
import { QuoteSigner } from '../rates/quote-signer.js';
import { RatesService } from '../rates/rates.service.js';
import { SalesControlsService, promoNights } from '../rates/sales-controls.js';
import { planPackageSnaps } from '../rates/packages.js';
import { readSnap, type PackageSnap } from '../rates/package-split.js';
import { HoldsService } from './holds.js';
import { TermsService } from '../revenue-protect/terms.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { resolveHolds } from '../night-audit/late-arrivals.js';
import { followVipArrival, matchRoom, prepareVip, roomFactsAt, roomWantsOf } from '../guests/profile.js';
import type * as S from './schemas.js';
import { allowedActions, deriveStatus, holdsInventory, isActive, nextStatus, type ResAction } from './state-machine.js';
import { callOffMoves } from '../front-desk/move-calloff.js';
import { rankRooms, type BedWish } from '../front-desk/room-choice.js';
import { fxById, fxOut } from '../rates/currencies.js';

type Trx = Transaction<DB>;
/** What a booking line's rate includes, as it was booked (D1): each package with its parts and what it leaves out. */
const packagesView = (snap: PackageSnap | null, cur: string) => (snap?.packages ?? []).map((p) => ({ name: p.name, exclusions: p.exclusions,
  parts: snap!.parts.filter((x) => x.packageId === p.id).map((x) => ({ name: x.name, price: Money.ofMinor(BigInt(x.priceMinor), cur).toDecimalString(), basis: x.basis, rhythm: x.rhythm })) }));
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
export class PreviewDone { constructor(readonly result: unknown) {} }
const stale = () => new HttpException({ code: 'VERSION_CONFLICT', message: 'This reservation was changed by someone else. Reload and try again.' }, 412);
const FRESH_MFA_MS = 15 * 60_000;

/** Milliseconds the zone is ahead of UTC at an instant. */
function zoneOffsetMs(tz: string, at: number) {
  const x = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(new Date(at)).map((q) => [q.type, q.value]));
  return Date.UTC(+x.year!, +x.month! - 1, +x.day!, +x.hour!, +x.minute!, +x.second!) - Math.floor(at / 1000) * 1000;
}
/** The instant a date ends in the property's own clock (midnight at the start of the next day). */
export function endOfDateIn(tz: string, date: string) {
  const guess = Date.parse(`${addDays(date, 1)}T00:00:00Z`);
  return guess - zoneOffsetMs(tz, guess - zoneOffsetMs(tz, guess));
}
/** When a held room is let go: half-hour steps, whole days, or the end of a chosen date. A hold may not run past the arrival day — the room is needed then. */
export function holdExpiry(h: { minutes?: number; days?: number; untilDate?: string }, now: number, tz: string, businessDate: string, firstArrival: string): Date {
  const at = h.untilDate !== undefined ? endOfDateIn(tz, h.untilDate) : now + (h.days !== undefined ? h.days * 86_400_000 : h.minutes! * 60_000);
  if (at <= now) throw new UnprocessableEntityException({ code: 'HOLD_INVALID', message: 'The hold must end in the future' });
  if (at > endOfDateIn(tz, firstArrival > businessDate ? addDays(firstArrival, -1) : firstArrival) && firstArrival > businessDate) throw new UnprocessableEntityException({ code: 'HOLD_PAST_ARRIVAL', message: 'A room cannot be held past the day before arrival' });
  return new Date(at);
}

@Injectable()
export class ReservationsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(RatesService) private readonly rates: RatesService,
    @Inject(SalesControlsService) private readonly sales: SalesControlsService,
    @Inject(HoldsService) private readonly holds: HoldsService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner,
    @Inject(GuestsService) private readonly guests: GuestsService,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(ComplianceService) private readonly compliance: ComplianceService,
    @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(TermsService) private readonly terms: TermsService,
    @Inject(SegmentsService) private readonly segments: SegmentsService,
    @Inject(AgentsService) private readonly agents: AgentsService,
    @Inject(AlertsService) private readonly alerts: AlertsService,
  ) {}

  // ───────────── helpers ─────────────
  async prop(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'code', 'currency', 'business_date', 'timezone', 'check_in_time', 'status', 'registration_strict', 'nicop_alone_ok']).where('id', '=', id).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }
  async load(trx: Trx, propertyId: string, id: string, lock = false) {
    let q = trx.selectFrom('reservation').selectAll().where('id', '=', id).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const res = await q.executeTakeFirst();
    if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
    let lq = trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', id).orderBy('line_no');
    if (lock) lq = lq.forUpdate();
    return { res, lines: await lq.execute() };
  }
  async requireFreshMfa(): Promise<void> {
    const m = currentTenant().mfaVerifiedAt;
    if (!m || this.clock.now() - m.getTime() > FRESH_MFA_MS) throw new ForbiddenException({ code: 'MFA_REQUIRED', message: 'Verify your second factor (step-up) to perform this action' });
  }
  async requirePermission(userId: string, permission: string, propertyId: string) {
    if ((await this.authz.check(userId, { permission, scope: { propertyId } })).effect !== 'ALLOW') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: `This action needs the "${permission}" permission` });
  }
  async history(trx: Trx, propertyId: string, reservationId: string, e: { lineId?: string | null; action: string; from?: string | null; to?: string | null; reason?: string | null; details?: unknown }) {
    await trx.insertInto('reservation_history').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, reservation_room_id: e.lineId ?? null, action: e.action,
      from_status: e.from ?? null, to_status: e.to ?? null, actor_id: currentTenant().actorId ?? null, reason: e.reason ?? null, details: e.details === undefined ? null : JSON.stringify(e.details) }).execute();
  }
  async syncHeader(trx: Trx, reservationId: string) {
    const lines = await trx.selectFrom('reservation_room').select(['status', 'deposit_due_minor']).where('reservation_id', '=', reservationId).execute();
    const status = deriveStatus(lines.map((l) => l.status));
    await trx.updateTable('reservation').set({ status, version: sql`version + 1` as never, ...(status !== 'OPTION' ? { option_expires_at: null } : {}) }).where('id', '=', reservationId).execute();
    return status;
  }
  /** The advance a booking needs is the sum over the rooms still to arrive. Kept only where one was asked for. */
  async syncDeposit(trx: Trx, res: { id: string; at_risk: boolean; guarantee_type: string; confirm_on_payment?: boolean }) {
    if (!res.at_risk && res.guarantee_type !== 'COMPANY' && !res.confirm_on_payment) return;
    const total = await trx.selectFrom('reservation_room').select(sql<string>`coalesce(sum(deposit_due_minor),0)`.as('d')).where('reservation_id', '=', res.id).where('status', 'in', ['OPTION', 'CONFIRMED']).executeTakeFirstOrThrow();
    await trx.updateTable('reservation').set({ deposit_required_minor: total.d }).where('id', '=', res.id).execute();
  }
  async endAssignment(trx: Trx, lineId: string, reason: string) {
    await callOffMoves(trx, lineId, reason === 'CANCEL' ? 'The booking was cancelled' : reason === 'NO_SHOW' ? 'The guest did not arrive' : 'The room or dates of the booking changed');
    await trx.updateTable('room_assignment').set({ status: 'ENDED', ended_at: sql`now()` as never, end_reason: reason }).where('assignment_ref', '=', lineId).where('status', 'in', ['ASSIGNED', 'IN_HOUSE']).execute();
  }
  private invArgs(propertyId: string, id: string, l: { room_type_id: string; arrival: string; departure: string }) { return { propertyId, roomTypeId: l.room_type_id, arrival: l.arrival, departure: l.departure, ref: { type: 'reservation' as const, id } }; }
  private async takeInventory(trx: Trx, propertyId: string, id: string, l: { room_type_id: string; arrival: string; departure: string }, as: 'held' | 'reserved') {
    await (as === 'held' ? this.inv.hold(trx, this.invArgs(propertyId, id, l)) : this.inv.reserve(trx, this.invArgs(propertyId, id, l)));
  }
  private async giveBackInventory(trx: Trx, propertyId: string, id: string, l: { room_type_id: string; arrival: string; departure: string }, as: 'held' | 'reserved') {
    await (as === 'held' ? this.inv.releaseHold(trx, this.invArgs(propertyId, id, l)) : this.inv.release(trx, this.invArgs(propertyId, id, l)));
  }

  /**
   * One OTA booking is entered once: a second entry would take a second room out of sale for the same guest. Only for OTA bookings; elsewhere the field holds
   * a purchase order or quotation number that several bookings may share. Two people entering it at the same moment are stopped by the unique index.
   */

  private async otaReferenceFree(trx: Trx, propertyId: string, source: string, ref: string | null, exceptId?: string) {
    if (!ref || !source.startsWith('OTA_')) return;
    let q = trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['r.id', 'r.confirmation_no', 'g.full_name']).where('r.property_id', '=', propertyId).where('r.source', '=', source as never)
      .where(sql<string>`lower(btrim(r.external_ref))`, '=', ref.trim().toLowerCase()).where('r.status', '<>', 'CANCELLED').orderBy('r.created_at');
    if (exceptId) q = q.where('r.id', '<>', exceptId);
    const other = await q.executeTakeFirst();
    if (other) throw new HttpException({ code: 'OTA_REFERENCE_EXISTS', message: `Booking ${other.confirmation_no} (${other.full_name}) already has the reference ${ref}. Open that booking instead of entering it again. For one more room of the same booking, add -2 to the reference.`,
      existing: { id: other.id, confirmationNo: other.confirmation_no, guest: other.full_name } }, 409);
  }

  // ───────────── create ─────────────
  async create(propertyId: string, userId: string, key: string, i: z.infer<typeof S.CreateReservation>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/reservations`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.createIn(trx, propertyId, userId, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }

  /**
   * `userId` is null for a booking nobody at the hotel made: the booking page's (its history then shows no staff member).
   * `group`: the booking is made for a group (its segment then defaults to the group one).
   */
  async createIn(trx: Trx, propertyId: string, userId: string | null, i: z.infer<typeof S.CreateReservation>, opts: { group?: boolean } = {}) {
    const p = await this.prop(trx, propertyId);
    if (p.status !== 'LIVE') throw new UnprocessableEntityException({ code: 'PROPERTY_NOT_LIVE', message: 'This property is not live yet' });
    const now = this.clock.now();
    await this.otaReferenceFree(trx, propertyId, i.source, i.externalRef ?? null);

    // 1. verify every signed quote and re-price it with today's rates — the client can never choose a price
    const verified: Array<{ claims: ReturnType<QuoteSigner['verify']>; quote: Awaited<ReturnType<RatesService['priceOne']>>['quote']; discountMinor: bigint; nightCuts: bigint[] | null }> = [];
    for (const l of i.lines) {
      const claims = this.signer.verify(l.quoteToken, now);
      if (claims.propertyId !== propertyId) throw new UnprocessableEntityException({ code: 'QUOTE_INVALID', message: 'This quote belongs to another property' });
      if (claims.discountPct > 0 && !claims.discountApproved) throw new ForbiddenException({ code: 'APPROVAL_REQUIRED', message: 'This discount needs approval before it can be booked' });
      const { quote } = await this.rates.priceOne(trx, propertyId, claims.planId, { roomTypeId: claims.roomTypeId, arrival: claims.arrival, departure: claims.departure, adults: claims.adults,
        children: claims.children, extraBeds: claims.extraBeds, channel: claims.channel, residency: claims.residency as 'RESIDENT' | 'NON_RESIDENT', companyId: claims.companyId, agentId: claims.agentId ?? null, guestId: i.guestId ?? null,
        sell: { more: verified.filter((v) => v.claims.planId === claims.planId && v.claims.channel === claims.channel).map((v) => ({ arrival: v.claims.arrival, departure: v.claims.departure })) } });     // the rooms before it in this booking count too   // a rate for members only: the booking's guest must be one (D9)
      if (!quote.sellable) throw new HttpException({ code: 'NOT_SELLABLE', message: quote.reasons.some((x) => x.code === 'MEMBERS_ONLY') ? 'This rate is for members of the loyalty programme: book it for the member' : 'This rate is no longer available for these dates', reasons: quote.reasons }, 409);
      const exact = claims.nightCutsMinor && claims.nightCutsMinor.length === quote.nights.length ? claims.nightCutsMinor.map((c, k) => (BigInt(c) > quote.nights[k]!.totalMinor ? quote.nights[k]!.totalMinor : BigInt(c))) : null;
      const nightCuts = exact ?? (claims.nightBp && claims.nightBp.length === quote.nights.length ? perNightDiscounts(quote.nights.map((n) => n.totalMinor), claims.nightBp) : null);
      const fixedCut = claims.discountAmountMinor ? (BigInt(claims.discountAmountMinor) > quote.subtotalMinor ? quote.subtotalMinor : BigInt(claims.discountAmountMinor)) : 0n;
      const discountMinor = fixedCut > 0n ? fixedCut : nightCuts ? nightCuts.reduce((a, b) => a + b, 0n) : (quote.subtotalMinor * BigInt(Math.round(claims.discountPct * 100))) / 10000n;
      if (quote.subtotalMinor - discountMinor !== BigInt(claims.subtotalMinor)) {
        throw new HttpException({ code: 'PRICE_CHANGED', message: 'The price changed since this quote was made. Search again.', newTotal: fmt(quote.subtotalMinor - discountMinor, p.currency) }, 409);
      }
      verified.push({ claims, quote, discountMinor, nightCuts });
    }
    if (verified.some((v) => v.discountMinor > 0n && !v.claims.approvalId && !v.claims.promoId) && !i.discountReason) throw new UnprocessableEntityException({ code: 'DISCOUNT_REASON_REQUIRED', message: 'Say why the discount is given.' });
    const first = verified[0]!.claims;
    if (verified.some((v) => v.claims.channel !== first.channel || v.claims.residency !== first.residency || (v.claims.companyId ?? null) !== (first.companyId ?? null) || (v.claims.agentId ?? null) !== (first.agentId ?? null))) {
      throw new UnprocessableEntityException({ code: 'MIXED_QUOTES', message: 'All rooms in one reservation must come from the same channel, residency, company and travel agent' });
    }

    // 2. the guest (existing or created in this transaction) — local/foreign rate must match the guest
    let guest = i.guestId ? await trx.selectFrom('guest').selectAll().where('id', '=', i.guestId).executeTakeFirst() : null;
    if (i.guestId && !guest) throw new UnprocessableEntityException({ code: 'REFERENCE_INVALID', message: 'Guest not found' });
    if (guest?.merged_into) guest = await trx.selectFrom('guest').selectAll().where('id', '=', guest.merged_into).executeTakeFirstOrThrow();   // a merged profile books under the one it was merged into
    if (!guest && i.guest) { const g = await this.guests.createIn(trx, i.guest); guest = await trx.selectFrom('guest').selectAll().where('id', '=', g.id).executeTakeFirstOrThrow(); }
    if (guest!.do_not_rent) throw new UnprocessableEntityException({ code: 'GUEST_BLOCKED', message: 'This guest is flagged "do not rent". Ask a manager.' });
    if (guest!.residency !== first.residency) {
      throw new UnprocessableEntityException({ code: 'RESIDENCY_MISMATCH', message: `This guest is ${guest!.residency === 'RESIDENT' ? 'a resident (local)' : 'a non-resident (foreign)'} guest but the quote is for ${first.residency === 'RESIDENT' ? 'residents' : 'non-residents'}. Search again with the right residency.` });
    }

    // 2b. compliance rules for this guest and stay: blocked, held for approval, or just noted
    const cctx = { propertyId, stage: 'BOOKING' as const, nationality: guest!.nationality ?? null, residency: first.residency as 'RESIDENT' | 'NON_RESIDENT', guests: Math.max(...verified.map((v) => v.claims.adults + v.claims.children)), nights: Math.max(...verified.map((v) => nightsOf(v.claims.arrival, v.claims.departure).length)), businessDate: p.business_date };
    const enforced = await this.compliance.enforce(trx, cctx, userId, null, i.complianceApproval);

    // 3. take the inventory atomically (rolls back everything if any night is full); rooms this person held while making it are given back first (A7)
    if (i.holdIds?.length) {
      if (!userId) throw new UnprocessableEntityException({ code: 'HOLDS_NEED_STAFF', message: 'Rooms held at the desk are given back by the person who held them' });   // the booking page holds its own way
      await this.holds.consume(trx, propertyId, userId, i.holdIds);
    }
    const promoIds = [...new Set(verified.map((v) => v.claims.promoId).filter((x): x is string => !!x))];
    if (promoIds.length > 1) throw new UnprocessableEntityException({ code: 'MIXED_QUOTES', message: 'One booking can use one promotion code' });
    const promo = promoIds[0] ? await this.sales.usePromo(trx, propertyId, promoIds[0], p.business_date) : null;
    const hold = !!i.hold; const newId = randomUUID();
    for (const v of verified) await this.takeInventory(trx, propertyId, newId, { room_type_id: v.claims.roomTypeId, arrival: v.claims.arrival, departure: v.claims.departure }, hold ? 'held' : 'reserved');

    // 4. the booking's payment terms (Revenue Protect): the branch's published payment policy and the OTA's payment profile, or else the rate plan's own deposit rule exactly as before.
    //    Kept with the booking: a policy published later never changes it.
    if (i.confirmOnPayment && !hold) throw new UnprocessableEntityException({ code: 'CONFIRM_ON_PAYMENT_NEEDS_HOLD', message: 'Only a hold can confirm itself when the guest pays' });
    const { terms, requirement } = await this.terms.decide(trx, p, { propertyId, source: i.source, channel: first.channel, companyId: first.companyId ?? null, guestId: guest!.id, vip: guest!.vip, hold, confirmOnPayment: !!i.confirmOnPayment },
      verified.map((v) => ({ roomTypeId: v.claims.roomTypeId, ratePlanId: v.claims.planId, arrival: v.claims.arrival, departure: v.claims.departure, grossNights: v.quote.nights.map((n) => n.totalMinor), nightCuts: v.nightCuts, discountMinor: v.discountMinor,
        rateDepositMinor: v.quote.depositDueMinor, rateDueWithinHours: v.quote.policy.depositRule?.dueWithinHours ?? null, cancellation: (v.quote.policy.cancellationRule as CancellationRule | null) ?? null,
        noShowFeeMinor: noShowFee({ nights: v.quote.nights, subtotalMinor: v.quote.subtotalMinor - v.discountMinor, policy: v.quote.policy }) })));
    const depositTotal = BigInt(terms.requiredMinor);
    if (i.confirmOnPayment && depositTotal <= 0n) throw new UnprocessableEntityException({ code: 'NO_ADVANCE_NEEDED', message: 'This booking needs no advance, so a hold cannot wait for one' });
    const needsGuarantee = terms.needsGuarantee;
    const guaranteeType = terms.guarantee;
    const optionExpiresAt = hold ? holdExpiry(i.hold!, now, p.timezone, p.business_date, verified.map((v) => v.claims.arrival).sort()[0]!) : null;
    const confirmOnPayment = !!i.confirmOnPayment;
    const segment = await this.segments.resolveIn(trx, i.marketSegment, { source: i.source, companyId: first.companyId ?? null, group: !!opts.group });
    const copiedFrom = i.copiedFrom ? await trx.selectFrom('reservation').select(['id', 'confirmation_no']).where('id', '=', i.copiedFrom).where('property_id', '=', propertyId).executeTakeFirst() : undefined;
    if (i.copiedFrom && !copiedFrom) throw new NotFoundException({ code: 'COPY_SOURCE_NOT_FOUND', message: 'The booking to copy was not found at this property' });

    // 5. numbers, header, lines, price snapshot
    const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'confirmation', 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
    const confirmationNo = `${p.code}-${p.business_date.slice(2, 4)}${seq.padStart(5, '0')}`;
    const status: ResStatus = hold ? 'OPTION' : 'CONFIRMED';
    const res = await trx.insertInto('reservation').values({
      tenant_id: currentTenant().tenantId, id: newId, property_id: propertyId, confirmation_no: confirmationNo, guest_id: guest!.id, status, source: i.source, channel: first.channel, market_segment: segment,
      external_ref: i.externalRef ?? null, company_id: first.companyId ?? null, residency: first.residency as 'RESIDENT' | 'NON_RESIDENT', currency: p.currency, option_expires_at: optionExpiresAt,
      guarantee_type: guaranteeType, at_risk: needsGuarantee, guarantee_deadline: needsGuarantee && terms.dueAt ? new Date(terms.dueAt) : confirmOnPayment ? optionExpiresAt : null,
      deposit_required_minor: needsGuarantee || guaranteeType === 'COMPANY' || confirmOnPayment ? depositTotal.toString() : '0', confirm_on_payment: confirmOnPayment, notes_internal: i.notesInternal ?? null, notes_guest: i.notesGuest ?? null,
      special_requests: i.specialRequests ?? null, expected_arrival: i.expectedArrival ?? null, created_by: userId, promo_code_id: promo?.id ?? null,
      guest_fx_rate_id: verified.find((v) => v.claims.fxRateId)?.claims.fxRateId ?? null,          // the rate the guest was shown the price at (D6)
    } as never).returningAll().executeTakeFirstOrThrow();

    // the agent the booking came through: the one named, or the one its rooms were priced for (an agent's own rate, D5); never two different ones
    if (i.agentId && first.agentId && i.agentId !== first.agentId) throw new UnprocessableEntityException({ code: 'MIXED_QUOTES', message: 'These rooms were priced for another agent than the one named' });
    const agentId = i.agentId ?? first.agentId ?? null;
    if (agentId) await this.agents.setOn(trx, { propertyId, reservationId: res.id, source: i.source, currency: p.currency }, agentId, userId);
    await this.terms.record(trx, { propertyId, reservationId: res.id, reason: 'BOOKED', terms, requirement, userId });
    let lineNo = 0;
    for (const [k, v] of verified.entries()) {
      const q = v.quote, c = v.claims;
      let disc: { code: string | null; note: string | null; approvedBy: string | null; approvedAt: Date | null; approvalId: string | null } = { code: null, note: null, approvedBy: null, approvedAt: null, approvalId: null };
      if (v.discountMinor > 0n) {
        disc = { code: i.discountReason?.code ?? null, note: i.discountReason?.note ?? null, approvedBy: null, approvedAt: null, approvalId: null };
        if (c.promoId && promo) disc = { code: 'PROMO', note: `Promotion ${promo.code}`, approvedBy: null, approvedAt: null, approvalId: null };
        if (c.approvalId) {
          const ap = userId ? await consumeApproval(trx, c.approvalId, userId) : undefined;      // a manager's approval is for the person who asked for it
          if (!ap) throw new HttpException({ code: 'APPROVAL_INVALID', message: 'The manager’s approval for this discount can no longer be used (used up, expired or withdrawn). Ask again.' }, 409);
          disc = { code: i.discountReason?.code ?? ap.code, note: i.discountReason?.note ?? ap.note, approvedBy: ap.decided_by, approvedAt: ap.decided_at, approvalId: ap.id };
        }
      }
      const pkg = (await planPackageSnaps(trx, [c.planId], p.business_date)).get(c.planId) ?? null;     // what the rate includes, kept with the line (D1)
      const lineId = (await trx.insertInto('reservation_room').values({
        tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: res.id, line_no: ++lineNo, room_type_id: c.roomTypeId, rate_plan_id: c.planId, arrival: c.arrival, departure: c.departure,
        package_parts: pkg ? JSON.stringify(pkg) : null,
        adults: c.adults, children: c.children, extra_beds: c.extraBeds, status, subtotal_minor: q.subtotalMinor.toString(), discount_pct: String(v.nightCuts && q.subtotalMinor > 0n ? Number((v.discountMinor * 10000n) / q.subtotalMinor) / 100 : c.discountPct), discount_minor: v.discountMinor.toString(),
        total_minor: (q.subtotalMinor - v.discountMinor).toString(), deposit_due_minor: terms.perLineMinor[k]!,
        policy: JSON.stringify(q.policy),                                             // snapshot: later policy edits never change this booking
        ...(v.discountMinor > 0n ? { discount_code: disc.code, discount_note: disc.note, discount_given_by: userId, discount_approved_by: disc.approvedBy, discount_approved_at: disc.approvedAt, discount_approval_id: disc.approvalId } : {}),
      } as never).returning('id').executeTakeFirstOrThrow()).id;
      await this.insertNights(trx, propertyId, lineId, q.nights.map((n) => ({ date: n.date, source: n.source, room: n.roomMinor, extras: n.totalMinor - n.roomMinor })), v.discountMinor, v.nightCuts);
      await this.history(trx, propertyId, res.id, { lineId, action: 'CREATE', from: null, to: status, reason: userId ? null : 'Booked by the guest on the website', details: { roomTypeId: c.roomTypeId, arrival: c.arrival, departure: c.departure, total: fmt(q.subtotalMinor - v.discountMinor, p.currency).amount } });
    }
    if (copiedFrom) {                                                               // a copy: both bookings say so; nothing else (money, notes of payment) comes across
      await this.history(trx, propertyId, res.id, { action: 'COPIED_FROM', details: { reservationId: copiedFrom.id, confirmationNo: copiedFrom.confirmation_no } });
      await this.history(trx, propertyId, copiedFrom.id, { action: 'COPIED_TO', details: { reservationId: res.id, confirmationNo } });
    }
    const billing = res.company_id && !opts.group ? await applyCompanyBilling(trx, this.folios, propertyId, res.id) : null;   // D2: the company's standing billing instructions
    // the amenity for housekeeping and the alert for the desk. A booking with no staff member is the booking page's, made for a new guest record, never a VIP
    const vip = userId ? await prepareVip(trx, propertyId, res.id, guest!.id, verified.map((v) => v.claims.arrival).sort()[0]!, userId) : null;
    await this.audit.record(trx, { action: 'reservation.create', resourceType: 'reservation', resourceId: res.id, propertyId, after: { confirmationNo, status, source: i.source, lines: verified.length, vip, guestId: guest!.id, ...(agentId ? { agentId } : {}), ...(billing ? { companyBilling: { window: billing.window.no, routed: billing.routed } } : {}), ...(copiedFrom ? { copiedFrom: copiedFrom.confirmation_no } : {}) } });
    await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: res.id, eventType: 'ReservationCreated', propertyId, businessDate: p.business_date, payload: {
      reservationId: res.id, confirmationNo, status, channel: first.channel, source: i.source, guestId: guest!.id, atRisk: needsGuarantee, depositRequiredMinor: res.deposit_required_minor, guaranteeDeadline: res.guarantee_deadline, currency: p.currency } });
    if (status === 'CONFIRMED') await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: res.id, eventType: 'ReservationConfirmed', propertyId, payload: { reservationId: res.id, confirmationNo } });
    const compliance = await this.compliance.record(trx, cctx, userId, res.id, enforced);
    return { ...(await this.detail(trx, propertyId, res.id)), compliance };
  }

  private async insertNights(trx: Trx, propertyId: string, lineId: string, nights: Array<{ date: string; source: string; room: bigint; extras: bigint }>, discount: bigint, cuts: bigint[] | null = null) {
    const gross = nights.map((n) => n.room + n.extras);
    const shares = cuts ?? (discount > 0n ? Money.ofMinor(discount, 'PKR').allocate(gross).map((m) => m.minor) : gross.map(() => 0n));        // exact split: shares always sum to the discount
    await trx.deleteFrom('stay_night').where('reservation_room_id', '=', lineId).execute();
    await trx.insertInto('stay_night').values(nights.map((n, k) => ({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_room_id: lineId, business_date: n.date, source: n.source,
      room_minor: n.room.toString(), extras_minor: n.extras.toString(), discount_minor: shares[k]!.toString(), total_minor: (gross[k]! - shares[k]!).toString() }))).execute();
  }

  // ───────────── read ─────────────
  /** The booking's total shown in the guest's currency at the rate they were told (D6); the bill stays in the branch's currency. */
  private async guestFx(trx: Trx, rateId: string | null, cur: string, totalMinor: bigint, depositMinor: bigint) {
    const fx = await fxById(trx, rateId);
    return fx ? fxOut(fx, cur, { totalExTax: totalMinor, depositRequired: depositMinor }) : null;
  }

  async detail(trx: Trx, propertyId: string, id: string) {
    const { res, lines } = await this.load(trx, propertyId, id);
    const cur = res.currency;
    const [guest, nights, assigns, hist, plan, types] = await Promise.all([
      trx.selectFrom('guest').select(['id', 'full_name', 'phone', 'email', 'nationality', 'vip']).where('id', '=', res.guest_id).executeTakeFirstOrThrow(),
      trx.selectFrom('stay_night').selectAll().where('reservation_room_id', 'in', lines.map((l) => l.id)).orderBy('business_date').execute(),
      trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['a.assignment_ref', 'a.room_id', 'r.number', 'a.status', 'a.ended_at', 'a.end_reason']).where('a.assignment_ref', 'in', lines.map((l) => l.id)).orderBy('a.created_at').execute(),
      trx.selectFrom('reservation_history').selectAll().where('reservation_id', '=', id).orderBy('occurred_at').orderBy('id').execute(),
      trx.selectFrom('rate_plan').select(['id', 'code', 'name']).where('id', 'in', lines.map((l) => l.rate_plan_id)).execute(),
      trx.selectFrom('room_type').select(['id', 'code', 'name']).where('id', 'in', lines.map((l) => l.room_type_id)).execute(),
    ]);
    const total = lines.filter((l) => isActive(l.status) || l.status === 'CHECKED_OUT').reduce((a, l) => a + BigInt(l.total_minor), 0n);
    // a group booking, and the bookings of a guest who stays on after it (each continues one room line of the group booking, in the same room)
    const group = res.group_id ? await trx.selectFrom('reservation_group').select(['id', 'seq', 'name']).where('id', '=', res.group_id).executeTakeFirst() : undefined;
    const links = await sql<{ line_id: string; other_line: string; reservation_id: string; confirmation_no: string; status: string; arrival: string; departure: string; dir: 'NEXT' | 'PREV' }>`
      SELECT l.continues_line_id AS line_id, l.id AS other_line, l.reservation_id, r.confirmation_no, l.status, l.arrival::text, l.departure::text, 'NEXT' AS dir
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.continues_line_id = ANY(${lines.map((l) => l.id)}::uuid[]) AND l.status IN ('OPTION','CONFIRMED','CHECKED_IN','CHECKED_OUT')
      UNION ALL
      SELECT m.id AS line_id, p.id AS other_line, p.reservation_id, r.confirmation_no, p.status, p.arrival::text, p.departure::text, 'PREV' AS dir
        FROM reservation_room m JOIN reservation_room p ON p.tenant_id = m.tenant_id AND p.id = m.continues_line_id JOIN reservation r ON r.tenant_id = p.tenant_id AND r.id = p.reservation_id
        WHERE m.tenant_id = ${currentTenant().tenantId} AND m.id = ANY(${lines.map((l) => l.id)}::uuid[])`.execute(trx);
    const link = (lineId: string, dir: 'NEXT' | 'PREV') => { const x = links.rows.find((r) => r.line_id === lineId && r.dir === dir); return x ? { reservationId: x.reservation_id, lineId: x.other_line, confirmationNo: x.confirmation_no, status: x.status, arrival: x.arrival, departure: x.departure } : null; };
    return {
      group: group ? { id: group.id, code: `GRP-${String(group.seq).padStart(4, '0')}`, name: group.name } : null,
      id: res.id, confirmationNo: res.confirmation_no, status: res.status, source: res.source, channel: res.channel, marketSegment: res.market_segment, segment: await this.segments.nameIn(trx, res.market_segment), externalRef: res.external_ref, companyId: res.company_id, company: res.company_id ? (await trx.selectFrom('company').select(['id', 'name']).where('id', '=', res.company_id).executeTakeFirst()) ?? null : null,
      agent: await this.agents.onBooking(trx, id),
      alerts: await this.alerts.openIn(trx, id),
      residency: res.residency, guest: { id: guest.id, fullName: guest.full_name, phone: guest.phone, email: guest.email, nationality: guest.nationality, vip: guest.vip },
      guarantee: { type: res.guarantee_type, atRisk: res.at_risk, deadline: res.guarantee_deadline, depositRequired: fmt(res.deposit_required_minor, cur), depositPaid: fmt(res.deposit_paid_minor, cur), reconfirmedAt: res.reconfirmed_at },
      optionExpiresAt: res.option_expires_at, penalty: { amount: fmt(res.penalty_minor, cur), reason: res.penalty_reason, waived: res.penalty_waived, waivedAmount: fmt(res.penalty_waived_minor, cur), charged: fmt(BigInt(res.penalty_minor) - BigInt(res.penalty_waived_minor), cur),
        onBill: fmt(BigInt(res.penalty_minor) > 0n ? await this.folios.penaltyOnBill(trx, id) : 0n, cur) },
      notes: { internal: res.notes_internal, guest: res.notes_guest, specialRequests: res.special_requests }, expectedArrival: res.expected_arrival ? String(res.expected_arrival).slice(0, 5) : null, totalExTax: fmt(total, cur), guestCurrency: await this.guestFx(trx, res.guest_fx_rate_id, cur, total, BigInt(res.deposit_required_minor)), version: res.version, seriesId: res.series_id, noAutoCheckOut: res.no_auto_check_out, createdAt: res.created_at, cancelledAt: res.cancelled_at, cancelReason: res.cancel_reason,
      lines: lines.map((l) => {
        const a = assigns.filter((x) => x.assignment_ref === l.id);
        const live = a.find((x) => x.status === 'ASSIGNED' || x.status === 'IN_HOUSE');
        return { id: l.id, lineNo: l.line_no, status: l.status, roomType: types.find((t) => t.id === l.room_type_id), ratePlan: plan.find((p) => p.id === l.rate_plan_id), arrival: l.arrival, departure: l.departure,
          nights: nightsOf(l.arrival, l.departure).length, adults: l.adults, children: l.children, extraBeds: l.extra_beds, bedWish: l.bed_wish ?? null, dayUse: l.day_use_from ? { from: String(l.day_use_from).slice(0, 5), to: String(l.day_use_to).slice(0, 5) } : null, subtotal: fmt(l.subtotal_minor, cur), discount: { pct: Number(l.discount_pct), amount: fmt(l.discount_minor, cur) },
          total: fmt(l.total_minor, cur), depositDue: fmt(l.deposit_due_minor, cur), policy: l.policy, version: l.version, assignedRoom: live ? { id: live.room_id, number: live.number } : null,
          stayOn: link(l.id, 'NEXT'), continues: link(l.id, 'PREV'), ...(l.package_parts ? { packages: packagesView(readSnap(l.package_parts), cur) } : {}),
          assignmentHistory: a.map((x) => ({ roomNumber: x.number, status: x.status, endedAt: x.ended_at, endReason: x.end_reason })), allowedActions: allowedActions(l.status),
          nightPrices: nights.filter((n) => n.reservation_room_id === l.id).map((n) => ({ date: n.business_date, source: n.source, total: fmt(n.total_minor, cur).amount,
            gross: fmt(BigInt(n.room_minor) + BigInt(n.extras_minor), cur).amount, discount: fmt(n.discount_minor, cur).amount })) };
      }),
      history: hist.map((h) => ({ at: h.occurred_at, action: h.action, from: h.from_status, to: h.to_status, reason: h.reason, actorId: h.actor_id, lineId: h.reservation_room_id, details: h.details })),
    };
  }
  async get(propertyId: string, id: string) { return this.tdb.tx(async (trx) => { await this.prop(trx, propertyId); return this.detail(trx, propertyId, id); }); }

  async list(propertyId: string, q: z.infer<typeof S.ListQuery>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      // without a date: the open business date and, while last night's audit is late, today as well
      const date = q.date ?? p.business_date, until = q.date ?? arrivalDay({ businessDate: p.business_date, timezone: p.timezone, now: this.clock.now() });
      let qb = trx.selectFrom('reservation_room as rr').innerJoin('reservation as r', 'r.id', 'rr.reservation_id').innerJoin('guest as g', 'g.id', 'r.guest_id')
        .select(['rr.id as line_id', 'r.id', 'r.confirmation_no', 'r.status as res_status', 'rr.status', 'r.source', 'r.at_risk', 'r.guarantee_type', 'r.deposit_required_minor', 'r.deposit_paid_minor', 'r.currency',
          'rr.arrival', 'rr.departure', 'rr.adults', 'rr.children', 'rr.room_type_id', 'rr.total_minor', 'g.full_name', 'g.phone', 'g.vip', 'r.external_ref'])
        .where('rr.property_id', '=', propertyId);
      if (q.view === 'arrivals') qb = qb.where('rr.arrival', '>=', date).where('rr.arrival', '<=', until).where('rr.status', 'in', ['OPTION', 'CONFIRMED', 'CHECKED_IN']);
      else if (q.view === 'departures') qb = qb.where('rr.departure', '>=', date).where('rr.departure', '<=', until).where('rr.status', 'in', ['CHECKED_IN', 'CHECKED_OUT']);
      else if (q.view === 'in-house') qb = qb.where('rr.status', '=', 'CHECKED_IN');
      if (q.status) qb = qb.where('rr.status', '=', q.status);
      if (q.arrivalFrom) qb = qb.where('rr.arrival', '>=', q.arrivalFrom);
      if (q.arrivalTo) qb = qb.where('rr.arrival', '<=', q.arrivalTo);
      if (q.source) qb = qb.where('r.source', '=', q.source);
      if (q.segment) qb = qb.where('r.market_segment', '=', q.segment);
      if (q.atRisk) qb = qb.where('r.at_risk', '=', q.atRisk === 'true');
      if (q.agentId) qb = qb.where((eb) => eb.exists(eb.selectFrom('reservation_agent as ra').select('ra.agent_id').whereRef('ra.reservation_id', '=', 'r.id').where('ra.agent_id', '=', q.agentId!)));
      if (q.guestId) qb = qb.where('r.guest_id', '=', q.guestId);
      if (q.q) {
        const t = q.q.trim(); const digits = t.replace(/\D/g, '');
        qb = qb.where((eb) => eb.or([eb('r.confirmation_no', 'ilike', `${t.replace(/[%_]/g, '')}%`), eb('g.full_name', 'ilike', `%${t.replace(/[%_]/g, '')}%`), eb('r.external_ref', '=', t),
          ...(digits.length >= 6 ? [eb('g.phone_norm', 'like', `%${digits.slice(-9)}`)] : [])]));
      }
      const after = q.guestId ? '<' : '>', dir = q.guestId ? 'desc' : 'asc';
      if (q.cursor) {
        const [a, id] = Buffer.from(q.cursor, 'base64url').toString().split('|');
        if (!a || !id || !/^\d{4}-\d{2}-\d{2}$/.test(a) || !/^[0-9a-f-]{36}$/i.test(id)) throw new BadRequestException({ code: 'INVALID_CURSOR', message: 'Invalid cursor' });
        qb = qb.where((eb) => eb.or([eb('rr.arrival', after, a), eb.and([eb('rr.arrival', '=', a), eb('rr.id', after, id)])]));
      }
      const rows = await qb.orderBy('rr.arrival', dir).orderBy('rr.id', dir).limit(q.limit + 1).execute();
      const page = rows.slice(0, q.limit);
      const types = await trx.selectFrom('room_type').select(['id', 'code', 'name']).where('property_id', '=', propertyId).execute();
      const assigns = page.length ? await trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['a.assignment_ref', 'r.number']).where('a.assignment_ref', 'in', page.map((r) => r.line_id)).where('a.status', 'in', ['ASSIGNED', 'IN_HOUSE']).execute() : [];
      const agents = page.length ? new Map((await trx.selectFrom('reservation_agent as ra').innerJoin('booking_agent as a', 'a.id', 'ra.agent_id').select(['ra.reservation_id', 'a.id', 'a.name'])
        .where('ra.reservation_id', 'in', [...new Set(page.map((r) => r.id))]).execute()).map((a) => [a.reservation_id, { id: a.id, name: a.name }])) : new Map<string, { id: string; name: string }>();
      const last = page[page.length - 1];
      return {
        date, items: page.map((r) => ({ reservationId: r.id, lineId: r.line_id, confirmationNo: r.confirmation_no, status: r.status, reservationStatus: r.res_status, guest: { fullName: r.full_name, phone: r.phone, vip: r.vip },
          roomType: types.find((t) => t.id === r.room_type_id), arrival: r.arrival, departure: r.departure, nights: nightsOf(r.arrival, r.departure).length, adults: r.adults, children: r.children,
          assignedRoom: assigns.find((a) => a.assignment_ref === r.line_id)?.number ?? null, source: r.source, atRisk: r.at_risk, externalRef: r.external_ref, total: fmt(r.total_minor, r.currency), agent: agents.get(r.id) ?? null,
          deposit: { required: fmt(r.deposit_required_minor, r.currency), paid: fmt(r.deposit_paid_minor, r.currency) } })),
        nextCursor: rows.length > q.limit && last ? Buffer.from(`${last.arrival}|${last.line_id}`).toString('base64url') : null,
      };
    });
  }

  async update(propertyId: string, id: string, i: z.infer<typeof S.UpdateReservation>) {
    return this.tdb.tx(async (trx) => {
      const { res } = await this.load(trx, propertyId, id, true);
      const m: Record<string, unknown> = { version: sql`version + 1` };
      if (i.notesInternal !== undefined) m.notes_internal = i.notesInternal; if (i.notesGuest !== undefined) m.notes_guest = i.notesGuest;
      if (i.specialRequests !== undefined) m.special_requests = i.specialRequests; if (i.expectedArrival !== undefined) m.expected_arrival = i.expectedArrival || null; if (i.externalRef !== undefined) m.external_ref = i.externalRef; if (i.marketSegment !== undefined) { await this.segments.checkChange(trx, i.marketSegment, res.market_segment); m.market_segment = i.marketSegment; }
      if (i.source !== undefined && i.source !== res.source) {           // correcting where a booking came from (an old "Other OTA" that was really Airbnb): not once money or commission rests on it
        const used = await sql<{ n: number }>`SELECT ((SELECT count(*) FROM commission_accrual WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${id}) + (SELECT count(*) FROM ota_receivable WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${id}))::int AS n`.execute(trx);
        if (used.rows[0]!.n > 0) throw new HttpException({ code: 'SOURCE_LOCKED', message: 'Commission has already been worked out for this stay, or an OTA fee has been claimed, so its source can no longer be changed' }, 409);
        m.source = i.source;
      }
      const agentBefore = await this.agents.onBooking(trx, id);
      if (i.agentId !== undefined && (i.agentId ?? null) !== (agentBefore?.id ?? null)) {   // D5: a room on a rate contracted with an agent or company keeps them
        if (i.agentId) await assertAgent(trx, i.agentId);
        const tied = await sql<{ name: string; ids: string[] }>`SELECT DISTINCT p.name, p.company_ids AS ids FROM reservation_room l JOIN rate_plan p ON p.tenant_id = l.tenant_id AND p.id = l.rate_plan_id
          WHERE l.tenant_id = ${currentTenant().tenantId} AND l.reservation_id = ${id} AND l.status NOT IN ('CANCELLED', 'NO_SHOW') AND p.audience IN ('CORPORATE', 'AGENT')`.execute(trx);
        const lost = tied.rows.filter((r) => ![res.company_id, i.agentId].some((x) => x && r.ids.includes(x)));
        if (lost.length) throw new HttpException({ code: 'RATE_NEEDS_AGENT', message: `A room is on ${lost[0]!.name}, a rate for its contracted agent or company only: change the rate first`, plans: lost.map((r) => r.name) }, 409);
      }
      if (i.agentId !== undefined) await this.agents.setOn(trx, { propertyId, reservationId: id, source: i.source ?? res.source, currency: res.currency }, i.agentId, currentTenant().actorId ?? null);
      if (m.source && (i.agentId === undefined ? agentBefore : i.agentId)) this.agents.checkSource(i.source!);
      const ref = i.externalRef === undefined ? res.external_ref : i.externalRef, source = i.source ?? res.source;
      if (source !== res.source || (ref ?? '').trim().toLowerCase() !== (res.external_ref ?? '').trim().toLowerCase()) {
        if (res.status !== 'CANCELLED') await this.otaReferenceFree(trx, propertyId, source, ref, id);
        m.ext_ref_duplicate = false;                                       // it no longer shares its reference with an older booking
      }
      const after = await trx.updateTable('reservation').set(m as never).where('id', '=', id).where('version', '=', i.version).returning('id').executeTakeFirst();
      if (!after) throw stale();
      await this.history(trx, propertyId, id, { action: 'UPDATE_DETAILS', details: { fields: Object.keys(i).filter((k) => k !== 'version') } });
      await this.audit.record(trx, { action: 'reservation.update', resourceType: 'reservation', resourceId: id, propertyId, before: { notesInternal: res.notes_internal, externalRef: res.external_ref, source: res.source, marketSegment: res.market_segment, agentId: agentBefore?.id ?? null }, after: i });
      return this.detail(trx, propertyId, id);
    });
  }

  // ───────────── lifecycle ─────────────
  /** Applies a state-machine action to the given lines (all active lines by default), moving inventory accordingly. */
  /** The fee one room would carry if it were cancelled (or marked a no-show) at `now`, under the terms it was booked on. An unconfirmed option never carries one. */
  async lineFee(trx: Trx, p: { check_in_time: string; timezone: string }, l: { id: string; status: string; arrival: string; total_minor: string | number | bigint; policy: unknown }, action: 'CANCEL' | 'NO_SHOW', now: number) {
    const nights = (await trx.selectFrom('stay_night').select(['total_minor']).where('reservation_room_id', '=', l.id).orderBy('business_date').execute()).map((n) => ({ totalMinor: BigInt(n.total_minor) }));
    const snap = { nights: nights as never, subtotalMinor: BigInt(l.total_minor), policy: l.policy as never };
    const hrs = hoursBeforeArrival(l.arrival, p.check_in_time, p.timezone, now);
    const fee = l.status === 'OPTION' ? 0n : action === 'CANCEL' ? cancellationFee(snap, hrs) : noShowFee(snap);
    return { fee, hrs };
  }
  async transition(trx: Trx, propertyId: string, id: string, action: ResAction, o: { reason: string; lineIds?: string[]; waive?: boolean; userId: string | null; code?: CancelCode; initiator?: Initiator; /** When it was asked for, if that was earlier than now: a guest who cancels in time pays no late fee because the desk answered later. */ at?: number }) {
    const p = await this.prop(trx, propertyId);
    const cancelCode: CancelCode | null = action === 'EXPIRE' ? 'OPTION_EXPIRED' : o.code ?? null; const cancelInitiator: Initiator | null = o.initiator ?? (cancelCode ? CANCEL_REASONS[cancelCode] : null);
    const { res, lines } = await this.load(trx, propertyId, id, true);
    const targets = o.lineIds ? lines.filter((l) => o.lineIds!.includes(l.id)) : lines.filter((l) => (action === 'REINSTATE' ? l.status === 'CANCELLED' || l.status === 'NO_SHOW' : isActive(l.status)));
    if (o.lineIds && targets.length !== o.lineIds.length) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
    if (!targets.length) throw new ConflictException({ code: 'NOTHING_TO_DO', message: 'No room on this reservation can take that action' });
    if (action === 'REINSTATE' && res.status === 'CANCELLED') await this.otaReferenceFree(trx, propertyId, res.source, res.external_ref, id);      // entered again in the meantime
    const now = o.at ?? this.clock.now();
    let penalty = 0n; const feeDetails: unknown[] = [];
    await this.inv.lockNights(trx, propertyId, targets.map((l) => l.room_type_id), targets.reduce((a, l) => (l.arrival < a ? l.arrival : a), targets[0]!.arrival), targets.reduce((a, l) => (l.departure > a ? l.departure : a), targets[0]!.departure));
    for (const l of targets) {
      let lineFee: bigint | null = null;
      const to = nextStatus(l.status, action);                                    // throws INVALID_STATE_TRANSITION
      const was = holdsInventory(l.status), will = holdsInventory(to);
      if (action === 'NO_SHOW' && p.business_date < l.arrival) throw new UnprocessableEntityException({ code: 'TOO_EARLY', message: `A no-show can only be recorded from the arrival date (${l.arrival})` });
      // a night the audit charged while it kept this room for a late arrival (the only room charge a booking that is not checked in can have, a reopened day's
      // included): the guest never came, so it comes off, and the no-show or cancellation fee takes its place. Nothing to do for any other booking.
      if (action === 'NO_SHOW' || action === 'CANCEL') {
        await resolveHolds(trx, l.id, action === 'NO_SHOW' ? 'NO_SHOW' : 'RELEASED', new Date(this.clock.now()));
        await this.folios.reverseNightsFromIn(trx, propertyId, id, l.id, l.arrival, o.userId as string, `${o.reason} (night held for a late arrival, not stayed)`);
      }
      if (action === 'CANCEL' || action === 'NO_SHOW') {
        const { fee: full, hrs } = await this.lineFee(trx, p, l, action, now);
        // a booking the night audit rolled on (17.18) has paid for the nights it was kept already: they count towards its fee, which adds only what goes beyond them
        const rolled = l.rolled_nights > 0 ? await this.folios.nightsChargedBefore(trx, id, l.id, l.arrival) : 0n;
        const fee = full > rolled ? full - rolled : 0n;
        penalty += fee; lineFee = fee; feeDetails.push({ lineId: l.id, hoursBeforeArrival: Math.round(hrs * 10) / 10, fee: fee.toString(), ...(rolled > 0n ? { keptNightsCharged: rolled.toString(), feeBeforeThem: full.toString() } : {}) });
      }
      if (was !== will) {                                                          // checking in or undoing it keeps the room the booking already has
        if (was) await this.giveBackInventory(trx, propertyId, id, l, was);
        if (will) await this.takeInventory(trx, propertyId, id, l, will);          // REINSTATE / CONFIRM: may throw AvailabilityError
      }
      if (!will) await this.endAssignment(trx, l.id, action);
      const gone = action === 'CANCEL' || action === 'NO_SHOW' || action === 'EXPIRE';
      const cancelledOn = to === 'CANCELLED' ? { cancelled_business_date: p.business_date } : action === 'REINSTATE' ? { cancelled_business_date: null } : {};     // the business day, for Day Review
      await trx.updateTable('reservation_room').set({ status: to, ...(gone ? { cancel_code: cancelCode, cancel_initiator: cancelInitiator } : action === 'REINSTATE' ? { cancel_code: null, cancel_initiator: null } : {}), ...cancelledOn, version: sql`version + 1` as never } as never).where('id', '=', l.id).execute();
      // each room's fee, and whether it was waived as it was given: the booking keeps only the sum, and bringing the room back has to know its part (D-105)
      const feeNote = lineFee !== null ? { fee: lineFee.toString(), waived: !!o.waive } : {};
      await this.history(trx, propertyId, id, { lineId: l.id, action, from: l.status, to, reason: o.reason, ...(gone && cancelCode ? { details: { code: cancelCode, initiator: cancelInitiator, ...feeNote } } : lineFee !== null ? { details: feeNote } : {}) });
    }
    const status = await this.syncHeader(trx, id);
    const set: Record<string, unknown> = {};
    if (action === 'CANCEL' || action === 'EXPIRE' || action === 'NO_SHOW') {
      // the booking is cancelled only once no room is left: one room of a party going is in that room's history, and the booking stays as it is
      if (status === 'CANCELLED' || status === 'NO_SHOW') { set.cancelled_at = sql`now()`; set.cancel_reason = o.reason; }
      if (penalty > 0n) {        // fees add up over a booking's rooms; what was waived is counted apart, so one room's fee waived does not read as all of them
        const total = BigInt(res.penalty_minor) + penalty, waived = BigInt(res.penalty_waived_minor) + (o.waive ? penalty : 0n);
        set.penalty_minor = total.toString(); set.penalty_waived_minor = waived.toString(); set.penalty_waived = waived === total;
        set.penalty_reason = action === 'NO_SHOW' ? 'NO_SHOW' : 'LATE_CANCELLATION';
      }
    }
    if (action === 'REINSTATE') {
      const remaining = await trx.selectFrom('reservation_room').select('status').where('reservation_id', '=', id).where('status', 'in', ['CANCELLED', 'NO_SHOW']).execute();
      if (!remaining.length) {
        set.penalty_minor = '0'; set.penalty_waived_minor = '0'; set.penalty_reason = null; set.penalty_waived = false; set.cancelled_at = null; set.cancel_reason = null;
        const standing = await this.noShowFeesStanding(trx, id);
        if (standing) await this.noteNoShowFeesOff(trx, propertyId, id, standing.lines, o.reason);
      }
    }
    if (Object.keys(set).length) await trx.updateTable('reservation').set(set as never).where('id', '=', id).execute();
    if (action === 'CANCEL' && isActive(status)) await this.syncDeposit(trx, res);                    // some rooms stay: the advance is for those
    if ((action === 'CANCEL' || action === 'NO_SHOW') && penalty > 0n && !o.waive) {
      await this.folios.postPenalty(trx, propertyId, id, action === 'NO_SHOW' ? 'NOSHOW_FEE' : 'CANCEL_FEE', penalty, BigInt(res.penalty_minor) + penalty, o.userId);   // the fee becomes a charge on the guest folio (a deposit already held offsets it)
    }
    if (action === 'REINSTATE' && set.penalty_minor === '0') await this.folios.reversePenalties(trx, propertyId, id, o.userId!, o.reason);
    const eventType = { CONFIRM: 'ReservationConfirmed', EXPIRE: 'OptionExpired', CANCEL: 'ReservationCancelled', NO_SHOW: 'ReservationNoShow', REINSTATE: 'ReservationReinstated', CHECK_IN: 'GuestCheckedIn', CHECK_OUT: 'GuestCheckedOut', UNDO_CHECK_IN: 'CheckInUndone', REOPEN: 'StayReopened' }[action];
    await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType, propertyId, businessDate: p.business_date, payload: { reservationId: id, confirmationNo: res.confirmation_no, reason: o.reason,
      penaltyMinor: penalty.toString(), penaltyWaived: !!o.waive, depositPaidMinor: res.deposit_paid_minor, currency: res.currency, lines: targets.map((l) => l.id) } });
    await this.audit.record(trx, { action: `reservation.${action.toLowerCase()}`, resourceType: 'reservation', resourceId: id, propertyId, before: { status: res.status }, after: { status, penalty: penalty.toString(), waived: !!o.waive, fees: feeDetails },
      reasonCode: o.waive ? 'FEE_WAIVED' : undefined, note: o.reason });
    return { status, penalty: fmt(penalty, res.currency), waived: !!o.waive };
  }

  async confirm(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => { await this.transition(trx, propertyId, id, 'CONFIRM', { reason: 'Option confirmed', userId }); return this.detail(trx, propertyId, id); });
  }
  async cancel(propertyId: string, id: string, userId: string, i: z.infer<typeof S.CancelReservation>) {
    if (i.waiveFee) { await this.requirePermission(userId, 'reservation.waive_fee', propertyId); await this.requireFreshMfa(); }
    return this.tdb.tx(async (trx) => { const r = await this.transition(trx, propertyId, id, 'CANCEL', { reason: i.reason, lineIds: i.lineIds, waive: i.waiveFee, userId, code: i.code, initiator: i.initiator }); return { ...r, reservation: await this.detail(trx, propertyId, id) }; });
  }
  async noShow(propertyId: string, id: string, userId: string, i: z.infer<typeof S.NoShow>) {
    if (i.waiveFee) { await this.requirePermission(userId, 'reservation.waive_fee', propertyId); await this.requireFreshMfa(); }
    return this.tdb.tx(async (trx) => { const r = await this.transition(trx, propertyId, id, 'NO_SHOW', { reason: i.reason, lineIds: i.lineIds, waive: i.waiveFee, userId, code: i.code ?? 'DID_NOT_ARRIVE', initiator: i.initiator }); return { ...r, reservation: await this.detail(trx, propertyId, id) }; });
  }
  /** Waives a cancellation or no-show fee that was already charged, such as one the night audit put on the bill. (Waiving it while cancelling is `waiveFee` above.) */
  async waiveCharged(propertyId: string, id: string, userId: string, i: z.infer<typeof S.WaiveFee>) {
    await this.requireFreshMfa();
    return this.tdb.tx(async (trx) => {
      const { res } = await this.load(trx, propertyId, id, true);
      const w = await this.folios.waivePenalties(trx, propertyId, id, userId, i.reason);
      await trx.updateTable('reservation').set({ penalty_waived: true, penalty_waived_minor: sql`penalty_minor` as never, version: sql`version + 1` as never }).where('id', '=', id).execute();   // every fee on the booking came off: all of it is waived (penalty_waived_minor = penalty_minor)
      const amount = fmt(w.off, w.currency);
      await this.history(trx, propertyId, id, { action: 'FEE_WAIVED', reason: i.reason, details: { amount } });
      await this.audit.record(trx, { action: 'reservation.waive_fee', resourceType: 'reservation', resourceId: id, propertyId, before: { penalty: res.penalty_minor, waived: res.penalty_waived, onBill: w.off.toString() },
        after: { waived: true, balance: w.balance.toString() }, reasonCode: 'FEE_WAIVED', note: i.reason });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationFeeWaived', propertyId, payload: { reservationId: id, confirmationNo: res.confirmation_no, folioId: w.folioId, amountMinor: w.off.toString(), currency: w.currency, reason: i.reason } });
      return { waived: amount, balance: fmt(w.balance, w.currency), reservation: await this.detail(trx, propertyId, id) };
    });
  }
  async reinstate(propertyId: string, id: string, userId: string, i: z.infer<typeof S.Reinstate>) {
    return this.tdb.tx(async (trx) => {
      await this.transition(trx, propertyId, id, 'REINSTATE', { reason: i.reason, userId, lineIds: i.lineIds });
      // some rooms of the booking stay cancelled: the fee for not coming still goes once nobody on it is a no-show any more; a cancellation fee stays
      const left = await trx.selectFrom('reservation_room').select('status').where('reservation_id', '=', id).where('status', 'in', ['CANCELLED', 'NO_SHOW']).execute();
      if (left.length && !left.some((l) => l.status === 'NO_SHOW')) {
        const standing = await this.noShowFeesStanding(trx, id);
        const onBill = await this.folios.reversePenalties(trx, propertyId, id, userId, i.reason, 'REINSTATED', 'NOSHOW_FEE');
        // the no-show fees, also those already waived (they are off the bill, but still in the booking's fee and its waived part); a no-show written down
        // before each room's fee was (D-105) is known only by what was still on the bill, as before
        await this.feesOff(trx, propertyId, id, standing ? standing.total : onBill, standing ? standing.waived : 0n);
        if (standing) await this.noteNoShowFeesOff(trx, propertyId, id, standing.lines, i.reason);
      }
      return this.detail(trx, propertyId, id);
    });
  }
  /**
   * The no-show fees still in the booking's fee: each room's no-show since its fee was last taken off, with what of it is waived (waived when it was
   * given, or by a waiver after it). Null when one of them was written down before each room's fee was (D-105): only the bill knows those.
   * `lineIds`: only these rooms' no-shows.
   */
  async noShowFeesStanding(trx: Trx, id: string, lineIds?: string[]): Promise<{ total: bigint; waived: bigint; lines: Array<{ lineId: string; fee: string; waived: boolean }> } | null> {
    const t = currentTenant().tenantId;
    const rows = (await sql<{ line: string; fee: string | null; waived: boolean }>`
      SELECT h.reservation_room_id AS line, h.details->>'fee' AS fee,
        coalesce((h.details->>'waived')::boolean, false) OR EXISTS (SELECT 1 FROM reservation_history w WHERE w.tenant_id = h.tenant_id AND w.reservation_id = h.reservation_id AND w.action = 'FEE_WAIVED' AND w.occurred_at > h.occurred_at) AS waived
      FROM reservation_history h
      WHERE h.tenant_id = ${t} AND h.reservation_id = ${id} AND h.action = 'NO_SHOW' AND h.reservation_room_id IS NOT NULL ${lineIds ? sql`AND h.reservation_room_id = ANY(${lineIds}::uuid[])` : sql``}
        AND NOT EXISTS (SELECT 1 FROM reservation_history o WHERE o.tenant_id = h.tenant_id AND o.reservation_id = h.reservation_id AND o.reservation_room_id = h.reservation_room_id
          AND o.action = 'NO_SHOW_FEE_OFF' AND o.occurred_at > h.occurred_at)
      ORDER BY h.occurred_at`.execute(trx)).rows;
    if (rows.some((r) => r.fee === null)) return null;
    const lines = rows.map((r) => ({ lineId: r.line, fee: r.fee!, waived: r.waived }));
    return { total: lines.reduce((a, l) => a + BigInt(l.fee), 0n), waived: lines.reduce((a, l) => a + (l.waived ? BigInt(l.fee) : 0n), 0n), lines };
  }
  /** Written on each room whose no-show fee came off the booking, so that it is not counted again if the room is marked a no-show later. */
  async noteNoShowFeesOff(trx: Trx, propertyId: string, id: string, lines: Array<{ lineId: string; fee: string; waived: boolean }>, reason: string) {
    for (const l of lines) await this.history(trx, propertyId, id, { lineId: l.lineId, action: 'NO_SHOW_FEE_OFF', reason, details: { fee: l.fee, waived: l.waived } });
  }
  /**
   * Takes fees off the booking's fee: `off` in all, `waivedOff` of it from what was waived. What was waived stays no more than the fee left, and the fee
   * counts as waived only when all of it is (D-11). Its reason is what is left: a no-show while a room is one, otherwise a cancellation; none when nothing is.
   */
  async feesOff(trx: Trx, propertyId: string, id: string, off: bigint, waivedOff: bigint) {
    if (off <= 0n) return;
    const rest = sql`greatest(penalty_minor - ${off.toString()}::bigint, 0)`;
    const waived = sql`least(greatest(penalty_waived_minor - ${waivedOff.toString()}::bigint, 0), ${rest})`;
    const noShowLeft = sql`EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = reservation.tenant_id AND l.reservation_id = reservation.id AND l.status = 'NO_SHOW')`;
    await trx.updateTable('reservation').set({ penalty_minor: rest as never, penalty_waived_minor: waived as never, penalty_waived: sql<boolean>`${rest} > 0 AND ${waived} >= ${rest}` as never,
      penalty_reason: sql`CASE WHEN ${rest} = 0 THEN NULL WHEN ${noShowLeft} THEN 'NO_SHOW' ELSE 'LATE_CANCELLATION' END` as never }).where('id', '=', id).where('property_id', '=', propertyId).execute();
  }
  async reconfirm(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const { res } = await this.load(trx, propertyId, id, true);
      if (res.status !== 'CONFIRMED' && res.status !== 'OPTION') throw new ConflictException({ code: 'INVALID_STATE_TRANSITION', message: 'Only a live booking can be reconfirmed' });
      await trx.updateTable('reservation').set({ reconfirmed_at: new Date(this.clock.now()), version: sql`version + 1` as never }).where('id', '=', id).execute();
      await this.history(trx, propertyId, id, { action: 'RECONFIRMED', reason: 'Guest confirmed arrival' });
      await this.audit.record(trx, { action: 'reservation.reconfirm', resourceType: 'reservation', resourceId: id, propertyId });
      return this.detail(trx, propertyId, id);
    });
  }

  /**
   * Lets go of holds whose time has run out. The background job calls it every 30 seconds for each business, and the night audit once more.
   * A hold the guest has paid something for (or is paying for right now) is left for a person: the clock never cancels a booking with money on it.
   * One booking that cannot be released does not stop the others; the first error is thrown once they are done.
   */
  async expireOptions(propertyId?: string): Promise<{ expired: number; waiting: number }> {
    const now = new Date(this.clock.now());
    const due = (await this.tdb.tx((trx) => sql<{ id: string; property_id: string; money: boolean }>`
      SELECT r.id, r.property_id, ${holdHasMoney(now)} AS money FROM reservation r
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.status = 'OPTION' AND r.option_expires_at <= ${now} ${propertyId ? sql`AND r.property_id = ${propertyId}::uuid` : sql``}
      ORDER BY r.option_expires_at, r.id`.execute(trx))).rows;
    let n = 0; let failure: unknown = null;
    for (const r of due) {
      if (r.money) continue;
      try {
        await this.tdb.tx(async (trx) => {
          await trx.selectFrom('reservation').select('id').where('id', '=', r.id).forUpdate().execute();
          const cur = (await sql<{ status: string; money: boolean }>`SELECT r.status, ${holdHasMoney(now)} AS money FROM reservation r WHERE r.tenant_id = ${currentTenant().tenantId} AND r.id = ${r.id}`.execute(trx)).rows[0];
          if (cur?.status !== 'OPTION' || cur.money) return;                          // confirmed or paid in the meantime
          await this.transition(trx, r.property_id, r.id, 'EXPIRE', { reason: 'Option expired', userId: currentTenant().actorId ?? null });
          n++;
        });
      } catch (e) { failure ??= e; }
    }
    if (failure) throw failure;
    return { expired: n, waiting: due.filter((r) => r.money).length };
  }
  /** Holds that ran out but stay because the guest has paid something: somebody has to confirm or cancel them. */
  async paidHoldsRunOut(trx: Trx, propertyId: string) {
    const now = new Date(this.clock.now());
    return (await sql<{ confirmation_no: string; guest: string; arrival: string; expired: Date }>`
      SELECT r.confirmation_no, g.full_name AS guest, (SELECT min(l.arrival)::text FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status = 'OPTION') AS arrival, r.option_expires_at AS expired
      FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.status = 'OPTION' AND r.option_expires_at <= ${now} AND ${holdHasMoney(now)} ORDER BY r.option_expires_at`.execute(trx)).rows;
  }

  // ───────────── modify (extend / shorten / move dates / upgrade / occupancy) ─────────────
  async modify(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.ModifyLine>) {
    if (i.keepRate) { await this.requirePermission(userId, 'reservation.override_rate', propertyId); await this.requireFreshMfa(); }
    return this.tdb.tx(async (trx) => this.modifyIn(trx, propertyId, id, lineId, userId, i));
  }
  /** What a change would do (the new price, the difference, what happens to the room), without keeping any of it: the work is done and then undone. */
  async modifyPreview(propertyId: string, id: string, lineId: string, userId: string, i: z.infer<typeof S.ModifyLine>) {
    if (i.keepRate) await this.requirePermission(userId, 'reservation.override_rate', propertyId);
    try { await this.tdb.tx(async (trx) => { const r = await this.modifyIn(trx, propertyId, id, lineId, userId, i); throw new PreviewDone(r); }); }
    catch (e) { if (e instanceof PreviewDone) return (e.result as { change: unknown }).change; throw e; }
    return null;
  }
  /** `releaseRoom`: when the room given to this booking is taken for the new dates, let go of it (the desk gives another) instead of refusing the change. */
  async modifyIn(trx: Trx, propertyId: string, id: string, lineId: string, userId: string | null, i: z.infer<typeof S.ModifyLine>, o: { releaseRoom?: boolean } = {}) {
    {
      const p = await this.prop(trx, propertyId);
      const { res, lines } = await this.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (line.day_use_from) throw new ConflictException({ code: 'DAY_USE_SET', message: 'This is a day-use booking. Take day use off first, then change it.' });   // D4: the day price is cut from the night; repricing would lose it
      if (line.status !== 'OPTION' && line.status !== 'CONFIRMED') throw new ConflictException({ code: 'NOT_MODIFIABLE', message: `A ${line.status.toLowerCase().replace('_', ' ')} room cannot be changed here` });
      if (line.version !== i.version) throw stale();
      const next = { arrival: i.arrival ?? line.arrival, departure: i.departure ?? line.departure, roomTypeId: i.roomTypeId ?? line.room_type_id, adults: i.adults ?? line.adults, children: i.children ?? line.children, extraBeds: i.extraBeds ?? line.extra_beds };
      if (next.arrival === line.arrival && next.departure === line.departure && next.roomTypeId === line.room_type_id && next.adults === line.adults && next.children === line.children && next.extraBeds === line.extra_beds) {
        throw new UnprocessableEntityException({ code: 'NO_CHANGE', message: 'Nothing to change' });
      }
      if (next.arrival !== line.arrival && next.arrival < p.business_date) throw new UnprocessableEntityException({ code: 'DATE_IN_PAST', message: `Arrival cannot move before the business date (${p.business_date})` });
      nightsOf(next.arrival, next.departure);

      const from = next.arrival < line.arrival ? next.arrival : line.arrival, to = next.departure > line.departure ? next.departure : line.departure;
      await this.inv.lockNights(trx, propertyId, [line.room_type_id, next.roomTypeId], from, to);

      const { quote } = await this.rates.priceOne(trx, propertyId, line.rate_plan_id, { roomTypeId: next.roomTypeId, arrival: next.arrival, departure: next.departure, adults: next.adults, children: next.children, extraBeds: next.extraBeds,
        channel: res.channel, residency: res.residency, companyId: res.company_id, agentId: await agentIdOn(trx, res.id), guestId: res.guest_id, exceptLineId: line.id, sell: { line: line.id } });
      if (!quote.sellable) throw new HttpException({ code: 'NOT_SELLABLE', message: 'The new dates or room cannot be sold on this rate', reasons: quote.reasons }, 409);

      // kept nights keep their original price unless the room type / occupancy changed (or the rate is explicitly kept)
      const oldNights = new Map((await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', lineId).execute()).map((n) => [n.business_date, n]));
      const samePricing = next.roomTypeId === line.room_type_id && next.adults === line.adults && next.children === line.children && next.extraBeds === line.extra_beds;
      const nights = quote.nights.map((n) => {
        const old = oldNights.get(n.date);
        return (samePricing || i.keepRate) && old ? { date: n.date, source: `KEPT:${old.source}`, room: BigInt(old.room_minor), extras: BigInt(old.extras_minor) } : { date: n.date, source: n.source, room: n.roomMinor, extras: n.totalMinor - n.roomMinor };
      });
      const subtotal = nights.reduce((a, n) => a + n.room + n.extras, 0n);
      // the discount goes night by night: a night that stays costs what was agreed for it, whatever the other nights have off
      const had = [...oldNights.values()].map((n) => ({ date: n.business_date, gross: BigInt(n.room_minor) + BigInt(n.extras_minor), cut: BigInt(n.discount_minor) })).sort((a, b) => a.date.localeCompare(b.date));
      const now = nights.map((n) => ({ date: n.date, gross: n.room + n.extras }));
      const promo = await promoNights(trx, res.promo_code_id, line);       // a promotion discounts only the nights it is for
      const cuts = (had.length ? carriedCuts(had, now) : perNightDiscounts(now.map((n) => n.gross), now.map(() => toBp(Number(line.discount_pct))))).map((c, k) => (promo && (now[k]!.date < promo.from || now[k]!.date > promo.to) ? 0n : c));
      const discount = cuts.reduce((a, c) => a + c, 0n);
      if (userId !== null) {          // the same limits as any discount: carrying it onto more nights, or onto another type of room, is giving it again. The same nights on other dates are what was agreed.
        const will = now.map((n, k) => ({ ...n, cut: cuts[k]! })); const top = next.roomTypeId !== line.room_type_id ? Math.max(...will.map(cutPct)) : givenAgain(had, will);
        if (top > 0 && (await this.authz.check(userId, { permission: 'reservation.modify', scope: { propertyId }, discountPct: top })).effect !== 'ALLOW')
          throw new ForbiddenException({ code: 'APPROVAL_REQUIRED', message: `This booking has ${top}% off. Giving that to more nights, or to another type of room, is above what you may give: ask a manager to make this change.`, discountPct: top });
      }
      const pct = cutPct({ gross: subtotal, cut: discount }); const discountPct = Math.abs(pct - Number(line.discount_pct)) <= 0.01 ? line.discount_pct : String(pct);

      const col = holdsInventory(line.status)!;
      await this.giveBackInventory(trx, propertyId, id, line, col);
      await this.takeInventory(trx, propertyId, id, { room_type_id: next.roomTypeId, arrival: next.arrival, departure: next.departure }, col);

      // physical room: keep it if it is still valid for the new dates and type, otherwise free it for re-assignment
      const live = await trx.selectFrom('room_assignment').selectAll().where('assignment_ref', '=', lineId).where('status', 'in', ['ASSIGNED', 'IN_HOUSE']).executeTakeFirst();
      let assignmentNote: string | null = null;
      if (live) {
        if (next.roomTypeId !== line.room_type_id) { await this.endAssignment(trx, lineId, 'ROOM_TYPE_CHANGED'); assignmentNote = 'Room type changed: assign a room again'; }
        else if (next.arrival !== line.arrival || next.departure !== line.departure) {
          await this.endAssignment(trx, lineId, 'DATES_CHANGED');
          if (o.releaseRoom && !(await this.roomFree(trx, live.room_id, next.arrival, next.departure))) assignmentNote = 'The room given to this booking is taken for the new dates: give it another room';
          else await this.assignIn(trx, propertyId, { ...line, arrival: next.arrival, departure: next.departure }, live.room_id, 'DATES_CHANGED').catch((e) => {
            if (e instanceof HttpException && (e.getResponse() as { code?: string }).code === 'ROOM_NOT_FREE') throw new HttpException({ code: 'ROOM_NOT_FREE_FOR_NEW_DATES', message: 'The assigned room is not free for the new dates. Unassign it or pick another room first.' }, 409);
            throw e;
          });
        }
      }

      const depositRule = (line.policy as { depositRule?: DepositRule | null }).depositRule ?? null;
      const gross = nights.map((n) => ({ date: n.date, totalMinor: n.room + n.extras, roomMinor: n.room, source: n.source }));
      const depositDue = depositFor(depositRule, gross as never, subtotal - discount);
      const before = { arrival: line.arrival, departure: line.departure, roomTypeId: line.room_type_id, total: fmt(line.total_minor, res.currency).amount };
      await trx.updateTable('reservation_room').set({ arrival: next.arrival, departure: next.departure, room_type_id: next.roomTypeId, adults: next.adults, children: next.children, extra_beds: next.extraBeds,
        subtotal_minor: subtotal.toString(), discount_pct: discountPct, discount_minor: discount.toString(), total_minor: (subtotal - discount).toString(), deposit_due_minor: depositDue.toString(), version: sql`version + 1` as never } as never)
        .where('id', '=', lineId).execute();
      await this.insertNights(trx, propertyId, lineId, nights, discount, cuts);
      if (next.arrival !== line.arrival) await followVipArrival(trx, id);
      await this.terms.afterChange(trx, propertyId, id, userId);                       // terms from a payment policy follow the booking's new rooms and dates
      await this.syncDeposit(trx, res);
      await trx.updateTable('reservation').set({ version: sql`version + 1` as never }).where('id', '=', id).execute();
      const after = { arrival: next.arrival, departure: next.departure, roomTypeId: next.roomTypeId, total: fmt(subtotal - discount, res.currency).amount };
      await this.history(trx, propertyId, id, { lineId, action: 'MODIFY', from: line.status, to: line.status, reason: i.reason, details: { before, after, keepRate: i.keepRate } });
      await this.audit.record(trx, { action: 'reservation.modify', resourceType: 'reservation', resourceId: id, propertyId, before, after, reasonCode: i.keepRate ? 'RATE_KEPT' : undefined, note: i.reason });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationModified', propertyId, payload: { reservationId: id, lineId, before, after } });
      const difference = BigInt(subtotal - discount) - BigInt(line.total_minor);
      return { reservation: await this.detail(trx, propertyId, id), change: { previousTotal: fmt(line.total_minor, res.currency), newTotal: fmt(subtotal - discount, res.currency), difference: fmt(difference, res.currency), note: assignmentNote } };
    }
  }

  /** Nobody is booked into the room for these dates and it is not closed. */
  private async roomFree(trx: Trx, roomId: string, arrival: string, departure: string) {
    const r = await sql<{ taken: boolean }>`SELECT (EXISTS (SELECT 1 FROM room_assignment a WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${roomId} AND a.status IN ('ASSIGNED','IN_HOUSE') AND a.stay_range && daterange(${arrival}::date, ${departure}::date))
      OR EXISTS (SELECT 1 FROM room_block b WHERE b.tenant_id = ${currentTenant().tenantId} AND b.room_id = ${roomId} AND b.cancelled_at IS NULL AND b.start_date < ${departure}::date AND b.end_date > ${arrival}::date)) AS taken`.execute(trx);
    return !r.rows[0]!.taken;
  }

  // ───────────── add a room to a booking that has not arrived ─────────────
  /** One more room on the same booking, for the booking's own dates, at today's price on one of the rates the booking already uses. The other rooms and their prices stay as they are. */
  async addRoomIn(trx: Trx, propertyId: string, id: string, userId: string | null, i: { roomTypeId: string; adults: number; children: number; reason: string }) {
    const p = await this.prop(trx, propertyId);
    const { res, lines } = await this.load(trx, propertyId, id, true);
    const live = lines.filter((l) => l.status === 'OPTION' || l.status === 'CONFIRMED');
    if (!live.length || lines.some((l) => l.status === 'CHECKED_IN')) throw new ConflictException({ code: 'NOT_MODIFIABLE', message: 'A room can be added only before the guests arrive' });
    if (live.length >= 10) throw new ConflictException({ code: 'TOO_MANY_ROOMS', message: 'A booking can have up to 10 rooms' });
    const arrival = live.map((l) => l.arrival).sort()[0]!, departure = live.map((l) => l.departure).sort().slice(-1)[0]!, status = live[0]!.status;
    let found: { planId: string; quote: Awaited<ReturnType<RatesService['priceOne']>>['quote'] } | null = null; let why: unknown[] = [];
    for (const planId of [...new Set(live.map((l) => l.rate_plan_id))]) {
      const { quote } = await this.rates.priceOne(trx, propertyId, planId, { roomTypeId: i.roomTypeId, arrival, departure, adults: i.adults, children: i.children, extraBeds: 0, channel: res.channel, residency: res.residency, companyId: res.company_id, agentId: await agentIdOn(trx, res.id), guestId: res.guest_id });
      if (quote.sellable) { found = { planId, quote }; break; }
      why = quote.reasons;
    }
    if (!found) throw new HttpException({ code: 'NOT_SELLABLE', message: 'This room cannot be sold on the booking’s rate for these dates', reasons: why }, 409);
    await this.takeInventory(trx, propertyId, id, { room_type_id: i.roomTypeId, arrival, departure }, holdsInventory(status)!);
    const q = found.quote;
    const pkg = (await planPackageSnaps(trx, [found.planId], p.business_date)).get(found.planId) ?? null;
    const lineId = (await trx.insertInto('reservation_room').values({
      tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: id, line_no: Math.max(...lines.map((l) => l.line_no)) + 1, room_type_id: i.roomTypeId, rate_plan_id: found.planId, arrival, departure,
      package_parts: pkg ? JSON.stringify(pkg) : null,
      adults: i.adults, children: i.children, extra_beds: 0, status, subtotal_minor: q.subtotalMinor.toString(), discount_pct: '0', discount_minor: '0', total_minor: q.subtotalMinor.toString(), deposit_due_minor: q.depositDueMinor.toString(), policy: JSON.stringify(q.policy),
    } as never).returning('id').executeTakeFirstOrThrow()).id;
    await this.insertNights(trx, propertyId, lineId, q.nights.map((n) => ({ date: n.date, source: n.source, room: n.roomMinor, extras: n.totalMinor - n.roomMinor })), 0n);
    await this.terms.afterChange(trx, propertyId, id, userId);
    await this.syncDeposit(trx, res);
    await trx.updateTable('reservation').set({ version: sql`version + 1` as never }).where('id', '=', id).execute();
    const after = { roomTypeId: i.roomTypeId, arrival, departure, total: fmt(q.subtotalMinor, res.currency).amount };
    await this.history(trx, propertyId, id, { lineId, action: 'ROOM_ADDED', from: null, to: status, reason: i.reason, details: after });
    await this.audit.record(trx, { action: 'reservation.add_room', resourceType: 'reservation', resourceId: id, propertyId, before: { rooms: live.length }, after: { rooms: live.length + 1, ...after }, note: i.reason });
    await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationModified', propertyId, businessDate: p.business_date, payload: { reservationId: id, lineId, before: null, after } });
    return { lineId };
  }

  // ───────────── room assignment ─────────────
  async assignIn(trx: Trx, propertyId: string, line: { id: string; room_type_id: string; arrival: string; departure: string }, roomId: string, reason: string) {
    const room = await trx.selectFrom('room').select(['id', 'room_type_id', 'status', 'number']).where('id', '=', roomId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!room) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room not found' });
    if (room.status !== 'ACTIVE') throw new UnprocessableEntityException({ code: 'ROOM_INACTIVE', message: 'This room is retired' });
    if (room.room_type_id !== line.room_type_id) throw new UnprocessableEntityException({ code: 'WRONG_ROOM_TYPE', message: 'This room is not of the booked room type. Change the room type first (upgrade / downgrade).' });
    const blocked = await trx.selectFrom('room_block').select('id').where('room_id', '=', roomId).where('cancelled_at', 'is', null).where('start_date', '<', line.departure).where('end_date', '>', line.arrival).executeTakeFirst();
    if (blocked) throw new HttpException({ code: 'ROOM_BLOCKED', message: `Room ${room.number} is out of order / out of service during these dates` }, 409);
    try {
      await sql`INSERT INTO room_assignment (tenant_id, property_id, room_id, assignment_ref, stay_range, status)
        VALUES (${currentTenant().tenantId}, ${propertyId}, ${roomId}, ${line.id}, daterange(${line.arrival}::date, ${line.departure}::date), 'ASSIGNED')`.execute(trx);
    } catch (e) {
      if ((e as { code?: string }).code === '23P01') throw new HttpException({ code: 'ROOM_NOT_FREE', message: `Room ${room.number} is already taken for part of these dates` }, 409);
      throw e;
    }
    return room;
  }

  /** Gives a room to a room line, in place of the one it had. With `onlyIfNone` (batch assignment) a line that has a room by now, given by the desk while the batch ran, keeps it. */
  async assignRoom(propertyId: string, id: string, lineId: string, roomId: string, o: { onlyIfNone?: boolean } = {}) {
    return this.tdb.tx(async (trx) => {
      const { lines } = await this.load(trx, propertyId, id, true);        // the lines are locked: a desk assignment of the same line waits for this one, or this one for it
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (line.status !== 'CONFIRMED' && line.status !== 'OPTION') throw new ConflictException({ code: 'NOT_MODIFIABLE', message: 'A room can only be assigned to a live, not yet arrived booking here' });
      const prev = await trx.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['r.number']).where('a.assignment_ref', '=', lineId).where('a.status', '=', 'ASSIGNED').executeTakeFirst();
      if (prev && o.onlyIfNone) throw new ConflictException({ code: 'ROOM_GIVEN_MEANWHILE', message: `Room ${prev.number} was given to this booking meanwhile; it keeps it`, room: prev.number });
      await this.endAssignment(trx, lineId, 'REASSIGNED');
      const room = await this.assignIn(trx, propertyId, line, roomId, 'ASSIGN');
      await this.history(trx, propertyId, id, { lineId, action: prev ? 'ROOM_MOVED' : 'ROOM_ASSIGNED', details: { from: prev?.number ?? null, to: room.number } });
      await this.audit.record(trx, { action: prev ? 'reservation.room_move' : 'reservation.room_assign', resourceType: 'reservation', resourceId: id, propertyId, before: { room: prev?.number ?? null }, after: { room: room.number } });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: prev ? 'RoomChanged' : 'RoomAssigned', propertyId, payload: { reservationId: id, lineId, roomId, roomNumber: room.number } });
      return this.detail(trx, propertyId, id);
    });
  }
  async unassignRoom(propertyId: string, id: string, lineId: string) {
    return this.tdb.tx(async (trx) => {
      const { lines } = await this.load(trx, propertyId, id, true);
      if (!lines.find((l) => l.id === lineId)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      await this.endAssignment(trx, lineId, 'UNASSIGNED');
      await this.history(trx, propertyId, id, { lineId, action: 'ROOM_UNASSIGNED' });
      await this.audit.record(trx, { action: 'reservation.room_unassign', resourceType: 'reservation', resourceId: id, propertyId });
      return this.detail(trx, propertyId, id);
    });
  }
  /**
   * Free rooms for the dates: no stay overlaps them and no block. Best first (D4, 05.15): the beds the booking asks for, then the guest's room
   * preferences (07.12), then for an arrival today a room that is clean and empty, then the room whose other bookings the stay fits between with no
   * night left empty. Each room says why (`rank`); `fits` keeps the preferences it meets.
   */
  async availableRooms(propertyId: string, roomTypeId: string | undefined, arrival: string, departure: string, guestId?: string, bedWish?: BedWish | null) {
    nightsOf(arrival, departure);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const rows = await sql<{ id: string; number: string; floor_id: string | null; room_type_id: string }>`
        SELECT r.id, r.number, r.floor_id, r.room_type_id FROM room r
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND (${roomTypeId ?? null}::uuid IS NULL OR r.room_type_id = ${roomTypeId ?? null}::uuid) AND r.status = 'ACTIVE'
          AND NOT EXISTS (SELECT 1 FROM room_assignment a WHERE a.room_id = r.id AND a.status IN ('ASSIGNED','IN_HOUSE') AND a.stay_range && daterange(${arrival}::date, ${departure}::date))
          AND NOT EXISTS (SELECT 1 FROM room_block b WHERE b.room_id = r.id AND b.cancelled_at IS NULL AND b.start_date < ${departure}::date AND b.end_date > ${arrival}::date)
        ORDER BY lpad(regexp_replace(r.number, '\\D', '', 'g'), 8, '0'), r.number`.execute(trx);
      const wants = guestId ? await roomWantsOf(trx, guestId) : [];
      const facts = await roomFactsAt(trx, propertyId);
      const ranks = await rankRooms(trx, propertyId, rows.rows.map((r) => r.id), arrival, departure, { bd: p.business_date, wish: bedWish ?? null, wants: wants.map((w) => w.match), facts });
      const items = rows.rows.map((r) => { const k = ranks.get(r.id)!; return { id: r.id, number: r.number, floorId: r.floor_id, roomTypeId: r.room_type_id, fits: k.fits, rank: k }; });
      return { items: [...items].sort((a, b) => b.rank.score - a.rank.score), wants, bedWish: bedWish ?? null };      // stable: equal rooms keep the room order
    });
  }
}

export { addDays };
