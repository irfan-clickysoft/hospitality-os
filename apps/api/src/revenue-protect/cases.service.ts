import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { Money } from '@hos/domain-types';
import { CASE_STEPS, afterStep, checkStep, nextStep, type CaseKind, type StepRefusal } from '@hos/revenue-protect';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { RevenueProtectService } from './revenue-protect.service.js';
import type * as S from './schemas.js';
import { TermsService } from './terms.service.js';

const HOUR = 3_600_000;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const REFUSALS: Record<StepRefusal, [number, string]> = {
  CASE_CLOSED: [409, 'This case is no longer open'],
  NOT_NEXT: [409, 'That is not the next step of this case'],
  WAIT_NOT_OVER: [409, 'The guest still has time to give the OTA a valid card'],
  MANAGER_ONLY: [403, 'A manager decides this step'],
  REFERENCE_NEEDED: [422, 'Give the reference the OTA or the provider gave'],
  OUTCOME_NEEDED: [422, 'Say how this step ended'],
};

/**
 * Staff-assisted OTA work: an invalid card, a cancellation the hotel asks the OTA for, a no-show to report, a chargeback. Stay360 has no connection to any OTA,
 * so each step at the OTA is done by a person in the OTA's extranet and recorded here with the OTA's own reference. Rooms go back on sale only once the OTA has
 * accepted the cancellation; a card is only ever "invalid" on the evidence of a terminal, the payment provider or the OTA's own card tool.
 */
@Injectable()
export class RpCasesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ReservationsService) private readonly reservations: ReservationsService, @Inject(TermsService) private readonly terms: TermsService,
    @Inject(RevenueProtectService) private readonly rp: RevenueProtectService, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  async open(propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.OpenCase>) {
    return this.tdb.tx(async (trx) => {
      await this.terms.requireFeature(trx, 'RP_OTA_WORKFLOWS');
      const res = await trx.selectFrom('reservation').select(['id', 'status', 'source', 'currency', 'external_ref', 'confirmation_no']).where('id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      const ota = res.source.startsWith('OTA_');
      if (i.kind !== 'CHARGEBACK' && !ota) throw fail(422, 'NOT_AN_OTA_BOOKING', 'This booking did not come from an OTA: cancel it or mark it a no-show from the booking itself');
      if (i.kind !== 'CHARGEBACK' && !res.external_ref) throw fail(422, 'OTA_REFERENCE_MISSING', 'Enter the OTA’s booking reference on the booking first: the OTA will ask for it');
      if ((i.kind === 'INVALID_CARD' || i.kind === 'OTA_CANCELLATION') && res.status !== 'CONFIRMED') throw fail(409, 'BOOKING_CLOSED', 'Only a confirmed booking that has not arrived');
      const profile = ota ? await this.terms.profile(trx, propertyId, res.source) : null;
      if (i.kind === 'INVALID_CARD' && profile?.collection === 'OTA_COLLECTS') throw fail(409, 'OTA_COLLECTS', 'The OTA takes this guest’s payment: the hotel does not hold a card to report');
      if (i.kind === 'OTA_NO_SHOW') {
        if (res.status !== 'CONFIRMED') throw fail(409, 'BOOKING_CLOSED', 'Only a confirmed booking can be reported as a no-show');
        const [review] = await this.rp.noShowReviews(trx, propertyId, reservationId);
        if (!review?.eligible) throw fail(409, 'NOT_YET_A_NO_SHOW', 'This booking cannot be called a no-show yet', { checks: review?.checks.filter((c) => !c.ok) ?? [] });
      }
      let amountMinor: string | null = null;
      if (i.kind === 'CHARGEBACK') {
        amountMinor = Money.parse(i.amount!, res.currency).minor.toString();
        const paid = await trx.selectFrom('payment as y').innerJoin('folio as f', 'f.id', 'y.folio_id').select(sql<string>`coalesce(sum(y.amount_minor) FILTER (WHERE y.kind <> 'REFUND'), 0)::text`.as('paid'))
          .where('f.reservation_id', '=', reservationId).where('y.status', '=', 'CAPTURED').executeTakeFirstOrThrow();
        if (BigInt(amountMinor) <= 0n || BigInt(amountMinor) > BigInt(paid.paid)) throw fail(422, 'AMOUNT_NOT_PAID', 'A chargeback can only dispute money this booking paid');
      }
      const open = await trx.selectFrom('rp_case').select(['id']).where('reservation_id', '=', reservationId).where('kind', '=', i.kind).where('status', '=', 'OPEN').executeTakeFirst();
      if (open) throw fail(409, 'CASE_ALREADY_OPEN', 'This booking already has an open case of this kind', { caseId: open.id });
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`rp_case:${propertyId}`}))`.execute(trx);
      const seq = Number((await trx.selectFrom('rp_case').select(sql<number>`coalesce(max(seq), 0)`.as('n')).where('property_id', '=', propertyId).executeTakeFirstOrThrow()).n) + 1;
      const row = await trx.insertInto('rp_case').values({ tenant_id: currentTenant().tenantId, seq, property_id: propertyId, reservation_id: reservationId, kind: i.kind, source: res.source,
        card_failure: i.cardFailure ?? null, validated_via: i.validatedVia ?? null, evidence: i.evidence ?? null, amount_minor: amountMinor, reason: i.reason ?? null, opened_by: userId }).returning(['id']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'revenue_protect.case_open', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { caseId: row.id, seq, kind: i.kind, cardFailure: i.cardFailure ?? null, validatedVia: i.validatedVia ?? null }, note: i.evidence ?? i.reason });
      return { id: row.id, seq, next: CASE_STEPS[i.kind][0]!.key };
    });
  }

  /** Records the next step. A manager's step needs the approval right and a fresh second factor; the OTA's confirmation of a cancellation is what releases the rooms. */
  async step(propertyId: string, caseId: string, userId: string, i: z.infer<typeof S.CaseStep>) {
    const now = this.clock.now();
    const peek = await this.tdb.tx((trx) => trx.selectFrom('rp_case').select(['kind', 'status', 'reservation_id']).where('id', '=', caseId).where('property_id', '=', propertyId).executeTakeFirst());
    if (!peek) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Case not found' });
    const def = CASE_STEPS[peek.kind as CaseKind].find((s) => s.key === i.step);
    let manager = false;
    if (def?.who === 'MANAGER') { await this.reservations.requirePermission(userId, 'revenue_protect.ota_approve', propertyId); await this.reservations.requireFreshMfa(); manager = true; }
    // the step that marks the booking a no-show does what the no-show route does, and needs the same right: working OTA cases alone is not enough
    if (def?.effect === 'MARK_NO_SHOW') await this.reservations.requirePermission(userId, 'reservation.cancel', propertyId);
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('rp_case').selectAll().where('id', '=', caseId).where('property_id', '=', propertyId).forUpdate().executeTakeFirstOrThrow();
      const done = (await trx.selectFrom('rp_case_event').select(['step']).where('case_id', '=', caseId).execute()).map((e) => e.step);
      const kind = c.kind as CaseKind;
      const state = { kind, status: c.status, done, waitUntilMs: c.wait_until ? new Date(c.wait_until).getTime() : null };
      const refusal = checkStep(state, i.step, { reference: i.reference ?? null, outcome: i.outcome ?? null, manager, nowMs: now });
      if (refusal) throw fail(REFUSALS[refusal][0], refusal, REFUSALS[refusal][1], refusal === 'WAIT_NOT_OVER' ? { until: c.wait_until } : refusal === 'NOT_NEXT' ? { next: nextStep(state)?.key ?? null } : {});
      const step = nextStep(state)!;
      await trx.insertInto('rp_case_event').values({ tenant_id: currentTenant().tenantId, case_id: caseId, step: step.key, outcome: i.outcome ?? null, reference: i.reference ?? null, note: i.note ?? null, created_by: userId }).execute();
      const after = afterStep(state, step, i.outcome ?? null);
      const set: { status?: 'OPEN' | 'DONE' | 'CLOSED'; wait_until?: Date | null; closed_at?: Date } = {};
      if (step.startsWait === 'CARD_REPLACEMENT') {
        const profile = await this.terms.profile(trx, propertyId, c.source);
        set.wait_until = new Date(now + (profile?.cardReplacementHours ?? 24) * HOUR);
      } else if (c.wait_until) set.wait_until = null;
      if (after.status !== 'OPEN') { set.status = after.status; set.closed_at = new Date(now); }
      if (Object.keys(set).length) await trx.updateTable('rp_case').set(set).where('id', '=', caseId).execute();
      let effect: Record<string, unknown> | null = null;
      if (after.effect) {
        const res = await trx.selectFrom('reservation').select(['confirmation_no', 'external_ref', 'source']).where('id', '=', c.reservation_id).executeTakeFirstOrThrow();
        const profile = await this.terms.profile(trx, propertyId, c.source);
        // the OTA takes the guest's money, so any fee is the OTA's to charge: the hotel's bill never charges it a second time
        const otaCollects = profile?.collection === 'OTA_COLLECTS';
        const ref = `case ${c.seq}, ${res.source} reference ${i.reference ?? res.external_ref ?? ''}`.trim();
        if (after.effect === 'CANCEL_BOOKING') {
          const invalidCard = kind === 'INVALID_CARD';
          effect = await this.reservations.transition(trx, propertyId, c.reservation_id, 'CANCEL', {
            reason: invalidCard ? `The OTA accepted the cancellation after the card was reported invalid (${ref})` : `The OTA accepted the cancellation (${ref})`,
            waive: invalidCard || otaCollects, userId, code: invalidCard ? 'PAYMENT_NOT_MADE' : 'CHANNEL_CANCELLED', initiator: invalidCard ? 'PROPERTY' : 'CHANNEL' });
          await this.rp.closeTasks(trx, c.reservation_id, 'BOOKING_CLOSED');
        }
        if (after.effect === 'MARK_NO_SHOW') {
          effect = await this.reservations.transition(trx, propertyId, c.reservation_id, 'NO_SHOW', { reason: `Reported to the OTA as a no-show (${ref})`, waive: otaCollects, userId, code: 'DID_NOT_ARRIVE' });
          await this.rp.closeTasks(trx, c.reservation_id, 'BOOKING_CLOSED');
        }
      }
      await this.audit.record(trx, { action: 'revenue_protect.case_step', resourceType: 'reservation', resourceId: c.reservation_id, propertyId, after: { caseId, seq: c.seq, kind, step: step.key, outcome: i.outcome ?? null, reference: i.reference ?? null, status: after.status, effect: after.effect }, note: i.note });
      if (after.status !== 'OPEN') await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: c.reservation_id, eventType: 'RevenueProtectCaseClosed', propertyId, payload: { caseId, seq: c.seq, kind, status: after.status } });
      return { status: after.status, next: after.status === 'OPEN' ? nextStep({ kind, status: 'OPEN', done: [...done, step.key] })?.key ?? null : null, waitUntil: set.wait_until ?? null, effect };
    });
  }

  /** Open cases at this branch, oldest first, with their next step. */
  async list(propertyId: string, status: 'OPEN' | 'ALL') {
    return this.tdb.tx(async (trx) => {
      let q = trx.selectFrom('rp_case as c').innerJoin('reservation as r', 'r.id', 'c.reservation_id').innerJoin('guest as g', 'g.id', 'r.guest_id')
        .select(['c.id', 'c.seq', 'c.kind', 'c.status', 'c.source', 'c.card_failure', 'c.wait_until', 'c.opened_at', 'c.closed_at', 'c.reservation_id', 'r.confirmation_no', 'r.external_ref', 'g.full_name as guest'])
        .where('c.property_id', '=', propertyId).orderBy('c.opened_at').limit(300);
      if (status === 'OPEN') q = q.where('c.status', '=', 'OPEN');
      const rows = await q.execute();
      const events = rows.length ? await trx.selectFrom('rp_case_event').select(['case_id', 'step']).where('case_id', 'in', rows.map((r) => r.id)).execute() : [];
      return { items: rows.map((r) => { const n = nextStep({ kind: r.kind as CaseKind, status: r.status, done: events.filter((e) => e.case_id === r.id).map((e) => e.step) });
        return { id: r.id, seq: r.seq, kind: r.kind, status: r.status, source: r.source, cardFailure: r.card_failure, waitUntil: r.wait_until, openedAt: r.opened_at, closedAt: r.closed_at, reservationId: r.reservation_id,
          confirmationNo: r.confirmation_no, externalRef: r.external_ref, guest: r.guest, next: n ? { step: n.key, who: n.who, reference: !!n.reference, outcomes: n.outcomes ? Object.keys(n.outcomes) : [], marksNoShow: n.effect === 'MARK_NO_SHOW' } : null }; }) };
    });
  }
}
