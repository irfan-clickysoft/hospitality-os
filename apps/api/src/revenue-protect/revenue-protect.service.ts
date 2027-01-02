import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { Money, addDays, zonedToUtcMs } from '@hos/domain-types';
import { noShowFee } from '@hos/rates';
import { CAPABILITIES, DEFAULT_RISK, DEFAULT_WORKFLOWS, FEATURES, LEAD_BANDS, OUTSTANDING, TIERS, assess, isGuaranteed, followUpSettings, leadBand, noShowRate, reviewNoShow, riskSettings, scoreRisk, segmentOf, validateSteps,
  type AssuranceInput, type FollowUpSettings, type History, type Risk, type RiskSettings, type TermsSnapshot } from '@hos/revenue-protect';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { GatewayMerchantsService } from '../online-payments/merchants.service.js';
import { checkSource } from '../reservations/sources.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type * as S from './schemas.js';
import { TermsService, type NoShowHistory } from './terms.service.js';

type Trx = Transaction<DB>;
const HOUR = 3_600_000;
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
export const NO_SHOW_DEFAULT = { cutoffTime: '22:00', graceMinutes: 60 };

/** One live booking, with everything needed to say how safe its money is and how much attention it needs. */
interface Row {
  id: string; confirmation_no: string; status: AssuranceInput['bookingStatus']; source: string; channel: string; company_id: string | null; guarantee_type: AssuranceInput['guaranteeType']; at_risk: boolean;
  guarantee_deadline: Date | null; required: string; paid: string; currency: string; created_at: Date; option_expires_at: Date | null; confirm_on_payment: boolean; external_ref: string | null; expected_arrival: string | null; penalty_minor: string;
  guest_id: string; guest: string; phone: string | null; email: string | null;
  arrival: string | null; departure: string | null; nights: number; rooms: number; value: string;
  responsibility: AssuranceInput['responsibility']; request_from: Date | null; due_at: Date | null; basis: string | null; restrictions: string[] | null;
  q_status: 'OPEN' | 'PAID' | 'CANCELLED' | 'EXPIRED' | null; told_at: Date | null; started_at: Date | null; last_result: 'PAID' | 'FAILED' | 'PENDING' | null; under_review: boolean | null; q_expires: Date | null;
  failed: number; no_answer: number; wrong_contact: boolean | null; cancel_req: boolean | null; arrival_confirmed: boolean | null; late_until: Date | null; promised_until: Date | null; last_contact_at: Date | null; last_outcome: string | null;
  exc_kind: 'WAIVE' | 'EXTEND' | 'REVOKE' | null; exc_until: Date | null; open_cases: number; next_task_at: Date | null; tasks_due: number; overlapping: number; prior_no_shows: number; prior_stays: number; lead_days: number | null; booked_risk: Risk | null; refunded: string;
}

/**
 * Revenue Protect: which bookings' money is at risk and what the hotel does about it. Every figure is read from the booking's own records;
 * nothing here cancels a booking, changes its price or charges a guest.
 */
@Injectable()
export class RevenueProtectService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(TermsService) private readonly terms: TermsService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(GatewayMerchantsService) private readonly merchants: GatewayMerchantsService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}
  private now() { return this.clock.now(); }
  /** A guest's phone number goes only to those who may see the guest's details: the view right of Revenue Protect alone (a cashier's) shows the name, not how to reach them. Checked before the transaction opens. */
  private async maySeeContact(userId: string, propertyId: string) { return (await this.authz.check(userId, { permission: 'guest.view', scope: { propertyId } })).effect === 'ALLOW'; }

  async prop(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'name', 'currency', 'business_date', 'timezone', 'check_in_time']).where('id', '=', id).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }
  async settings(trx: Trx, propertyId: string): Promise<{ followUp: FollowUpSettings; risk: RiskSettings; noShow: typeof NO_SHOW_DEFAULT; saved: boolean }> {
    const s = await trx.selectFrom('rp_settings').selectAll().where('property_id', '=', propertyId).executeTakeFirst();
    return { followUp: followUpSettings(s?.follow_up as Partial<FollowUpSettings> | undefined), risk: riskSettings(s?.risk as never), noShow: { ...NO_SHOW_DEFAULT, ...((s?.no_show ?? {}) as object) }, saved: !!s };
  }

  // ───────────── the bookings and their money ─────────────
  private async rows(trx: Trx, propertyId: string, timezone: string, o: { reservationId?: string; arrivingFrom?: string }) {
    const t = currentTenant().tenantId;
    return (await sql<Row>`
      SELECT r.id, r.confirmation_no, r.status, r.source, r.channel, r.company_id, r.guarantee_type, r.at_risk, r.guarantee_deadline, r.deposit_required_minor::text AS required, r.deposit_paid_minor::text AS paid, r.currency,
        r.created_at, r.option_expires_at, r.confirm_on_payment, r.external_ref, r.expected_arrival::text AS expected_arrival, r.penalty_minor::text AS penalty_minor, g.id AS guest_id, g.full_name AS guest, g.phone, g.email::text AS email,
        l.arrival, l.departure, coalesce(l.nights, 0) AS nights, coalesce(l.rooms, 0) AS rooms, coalesce(l.value, '0') AS value,
        tm.responsibility, tm.request_from, tm.due_at, tm.basis, tm.restrictions,
        q.status AS q_status, q.told_at, q.started_at, q.last_result, q.under_review, q.expires_at AS q_expires,
        (SELECT count(*) FROM online_payment_event e JOIN online_payment_request qq ON qq.tenant_id = e.tenant_id AND qq.id = e.request_id WHERE qq.tenant_id = r.tenant_id AND qq.reservation_id = r.id AND e.verified AND e.state = 'FAILED')::int AS failed,
        coalesce(c.no_answer, 0) AS no_answer, c.wrong_contact, c.cancel_req, c.arrival_confirmed, c.late_until, c.promised_until, c.last_contact_at, c.last_outcome,
        x.kind AS exc_kind, x.until_at AS exc_until,
        (SELECT count(*) FROM rp_case k WHERE k.tenant_id = r.tenant_id AND k.reservation_id = r.id AND k.status = 'OPEN')::int AS open_cases,
        (SELECT min(k.due_at) FROM rp_task k WHERE k.tenant_id = r.tenant_id AND k.reservation_id = r.id AND k.status = 'OPEN') AS next_task_at,
        (SELECT count(*) FROM rp_task k WHERE k.tenant_id = r.tenant_id AND k.reservation_id = r.id AND k.status = 'OPEN' AND k.due_at <= ${new Date(this.now())})::int AS tasks_due,
        (SELECT count(DISTINCT o.id) FROM reservation o JOIN reservation_room ol ON ol.tenant_id = o.tenant_id AND ol.reservation_id = o.id
          WHERE o.tenant_id = r.tenant_id AND o.property_id = r.property_id AND o.guest_id = r.guest_id AND o.id <> r.id AND o.status IN ('OPTION','CONFIRMED','CHECKED_IN') AND ol.status IN ('OPTION','CONFIRMED','CHECKED_IN')
            AND ol.arrival < l.departure::date AND ol.departure > l.arrival::date)::int AS overlapping,
        (SELECT count(*) FROM reservation o WHERE o.tenant_id = r.tenant_id AND o.property_id = r.property_id AND o.guest_id = r.guest_id AND o.id <> r.id AND o.status = 'NO_SHOW')::int AS prior_no_shows,
        (SELECT count(*) FROM reservation o WHERE o.tenant_id = r.tenant_id AND o.property_id = r.property_id AND o.guest_id = r.guest_id AND o.id <> r.id AND o.status = 'CHECKED_OUT')::int AS prior_stays,
        greatest(0, l.arrival::date - (coalesce((SELECT (t.terms ->> 'evaluatedAt')::timestamptz FROM reservation_payment_terms t WHERE t.tenant_id = r.tenant_id AND t.reservation_id = r.id AND t.version = 1), r.created_at) AT TIME ZONE ${timezone})::date)::int AS lead_days, tm.booked_risk,
        (SELECT coalesce(sum(y.amount_minor), 0) FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND y.kind = 'REFUND' AND y.status = 'CAPTURED')::text AS refunded
      FROM reservation r
      JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      LEFT JOIN LATERAL (SELECT min(arrival)::text AS arrival, max(departure)::text AS departure, max(departure - arrival)::int AS nights, count(*)::int AS rooms, sum(total_minor)::text AS value
        FROM reservation_room WHERE tenant_id = r.tenant_id AND reservation_id = r.id AND status IN ('OPTION','CONFIRMED','CHECKED_IN')) l ON true
      LEFT JOIN LATERAL (SELECT responsibility, request_from, due_at, basis, ARRAY(SELECT jsonb_array_elements_text(terms -> 'channel' -> 'restrictions')) AS restrictions, terms -> 'risk' AS booked_risk
        FROM reservation_payment_terms WHERE tenant_id = r.tenant_id AND reservation_id = r.id ORDER BY version DESC LIMIT 1) tm ON true
      LEFT JOIN LATERAL (SELECT status, told_at, started_at, last_result, (review_reason IS NOT NULL AND reviewed_at IS NULL) AS under_review, expires_at
        FROM online_payment_request WHERE tenant_id = r.tenant_id AND reservation_id = r.id ORDER BY created_at DESC LIMIT 1) q ON true
      LEFT JOIN LATERAL (SELECT count(*) FILTER (WHERE outcome = 'NO_ANSWER')::int AS no_answer, bool_or(outcome = 'WRONG_CONTACT') AS wrong_contact, bool_or(outcome = 'CANCELLATION_REQUESTED') AS cancel_req,
          bool_or(outcome = 'ARRIVAL_CONFIRMED') AS arrival_confirmed, max(arrival_at) FILTER (WHERE outcome = 'LATE_ARRIVAL') AS late_until, max(promised_at) FILTER (WHERE outcome = 'PAYMENT_PROMISED') AS promised_until,
          max(created_at) AS last_contact_at, (array_agg(outcome ORDER BY created_at DESC))[1] AS last_outcome
        FROM rp_contact_log WHERE tenant_id = r.tenant_id AND reservation_id = r.id) c ON true
      LEFT JOIN LATERAL (SELECT kind, until_at FROM rp_exception WHERE tenant_id = r.tenant_id AND reservation_id = r.id ORDER BY created_at DESC LIMIT 1) x ON true
      WHERE r.tenant_id = ${t} AND r.property_id = ${propertyId}
        ${o.reservationId ? sql`AND r.id = ${o.reservationId}` : sql`AND r.status IN ('OPTION','CONFIRMED') AND l.arrival >= ${o.arrivingFrom!}`}
      ORDER BY l.arrival, r.created_at LIMIT 500`.execute(trx)).rows;
  }

  /** How safe the booking's money is, and how much a person should look at it, with the reasons. */
  private judge(r: Row, p: { timezone: string; check_in_time: string }, risk: RiskSettings, history: NoShowHistory | null) {
    const now = this.now();
    const exception = r.exc_kind === 'WAIVE';
    const input: AssuranceInput = {
      bookingStatus: r.status, responsibility: r.responsibility ?? null, guaranteeType: r.guarantee_type, requiredMinor: BigInt(r.required), paidMinor: BigInt(r.paid), owedMinor: BigInt(r.value) - BigInt(r.paid),
      deadlineMs: r.guarantee_deadline ? new Date(r.guarantee_deadline).getTime() : null, requestFromMs: r.request_from ? new Date(r.request_from).getTime() : null,
      request: r.q_status ? { status: r.q_status, toldAt: r.told_at ? new Date(r.told_at).getTime() : null, startedAt: r.started_at ? new Date(r.started_at).getTime() : null, lastResult: r.last_result, underReview: !!r.under_review } : null,
      refundPending: false, refundedMinor: BigInt(r.refunded), disputeOpen: false, exception, nowMs: now,
    };
    // a hold that is not waiting for its advance needs none until it is confirmed
    if (r.status === 'OPTION' && !r.confirm_on_payment) input.requiredMinor = 0n;
    const a = assess(input);
    const checkIn = r.arrival ? zonedToUtcMs(r.arrival, p.check_in_time, p.timezone) : now;
    const k = scoreRisk({ assurance: a.status, hoursToArrival: (checkIn - now) / HOUR, nights: r.nights, rooms: r.rooms, valueMinor: BigInt(r.value), failedAttempts: r.failed,
      unansweredHours: r.told_at && !r.started_at && r.q_status === 'OPEN' ? (now - new Date(r.told_at).getTime()) / HOUR : null, noAnswerCalls: r.no_answer, wrongContact: !!r.wrong_contact, overlapping: r.overlapping,
      priorNoShows: r.prior_no_shows, cancellationRequested: !!r.cancel_req, arrivalConfirmed: !!r.arrival_confirmed, lateArrivalConfirmed: !!r.late_until && new Date(r.late_until).getTime() > now,
      paymentPromised: !!r.promised_until && new Date(r.promised_until).getTime() > now, priorStays: r.prior_stays,
      source: r.source, sourceHistory: history?.bySource[r.source] ?? null, leadDays: r.lead_days ?? 0, leadHistory: history && r.lead_days !== null ? history.byLead[leadBand(r.lead_days)] : null }, risk);
    return { assurance: a, risk: k, checkInMs: checkIn };
  }
  /** Without RP_RISK in the plan the risk level is left out: the queue is then ordered by deadline. */
  private view(r: Row, j: ReturnType<RevenueProtectService['judge']>, withRisk: boolean, contact: boolean) {
    const c = r.currency;
    return {
      reservationId: r.id, confirmationNo: r.confirmation_no, status: r.status, source: r.source, channel: r.channel, externalRef: r.external_ref, guest: r.guest, phone: contact ? r.phone : null, hasEmail: !!r.email,
      arrival: r.arrival, departure: r.departure, nights: r.nights, rooms: r.rooms, value: fmt(r.value, c), required: fmt(r.required, c), paid: fmt(r.paid, c), outstanding: fmt(j.assurance.outstandingMinor, c),
      deadline: r.guarantee_deadline, requestFrom: r.request_from, confirmOnPayment: r.confirm_on_payment, holdUntil: r.option_expires_at, terms: r.basis ? { basis: r.basis, responsibility: r.responsibility, restrictions: r.restrictions ?? [] } : null,
      assurance: { status: j.assurance.status, tone: j.assurance.tone, reasons: j.assurance.reasons },
      risk: withRisk ? { level: j.risk.level, score: j.risk.score, factors: j.risk.factors } : null,
      /** The risk it carried when it was made, which chose its terms and its follow-up; null for bookings made before that was scored. */
      bookedRisk: withRisk ? r.booked_risk ?? null : null,
      request: r.q_status ? { status: r.q_status, toldAt: r.told_at, startedAt: r.started_at, lastResult: r.last_result, expiresAt: r.q_expires, underReview: !!r.under_review } : null,
      lastContact: r.last_contact_at ? { at: r.last_contact_at, outcome: r.last_outcome } : null, promisedUntil: r.promised_until, lateArrivalUntil: r.late_until,
      exception: r.exc_kind && r.exc_kind !== 'REVOKE' ? { kind: r.exc_kind, until: r.exc_until } : null, openCases: r.open_cases, nextTaskAt: r.next_task_at, tasksDue: r.tasks_due,
    };
  }

  /** Bookings whose advance is outstanding, that have an open OTA case or follow-up due, most at risk first. */
  async attention(propertyId: string, userId: string) {
    const contact = await this.maySeeContact(userId, propertyId);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const s = await this.settings(trx, propertyId);
      const rows = await this.rows(trx, propertyId, p.timezone, { arrivingFrom: p.business_date });
      const withRisk = (await this.terms.features(trx)).has('RP_RISK');
      const history = withRisk ? await this.terms.noShowHistory(trx, propertyId, p, s.risk.historyDays) : null;
      const items = rows.map((r) => ({ r, j: this.judge(r, p, s.risk, history) }))
        .filter(({ r, j }) => OUTSTANDING.includes(j.assurance.status) || j.assurance.status === 'UNDER_REVIEW' || r.open_cases > 0 || r.tasks_due > 0)
        .sort((a, b) => (withRisk ? b.j.risk.score - a.j.risk.score : 0) || (a.r.guarantee_deadline ? new Date(a.r.guarantee_deadline).getTime() : Infinity) - (b.r.guarantee_deadline ? new Date(b.r.guarantee_deadline).getTime() : Infinity) || (a.r.arrival ?? '').localeCompare(b.r.arrival ?? ''))
        .map(({ r, j }) => this.view(r, j, withRisk, contact));
      const count = (st: string) => items.filter((i) => i.assurance.status === st).length;
      return { businessDate: p.business_date, followUpActive: s.followUp.active, items,
        summary: { total: items.length, overdue: count('OVERDUE'), failed: count('PAYMENT_FAILED'), critical: items.filter((i) => i.risk?.level === 'CRITICAL').length, high: items.filter((i) => i.risk?.level === 'HIGH').length, tasksDue: items.reduce((a, i) => a + i.tasksDue, 0) } };
    });
  }

  /** One booking: its terms (and how they came about), how safe its money is, its risk, follow-up, calls, exceptions and OTA cases. */
  async booking(propertyId: string, reservationId: string, userId: string) {
    const contact = await this.maySeeContact(userId, propertyId);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const s = await this.settings(trx, propertyId);
      const [r] = await this.rows(trx, propertyId, p.timezone, { reservationId });
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      const withRisk = (await this.terms.features(trx)).has('RP_RISK');
      const j = this.judge(r, p, s.risk, withRisk ? await this.terms.noShowHistory(trx, propertyId, p, s.risk.historyDays) : null);
      const terms = await trx.selectFrom('reservation_payment_terms').selectAll().where('reservation_id', '=', reservationId).orderBy('version', 'desc').execute();
      const tasks = await trx.selectFrom('rp_task').selectAll().where('reservation_id', '=', reservationId).orderBy('due_at').execute();
      const contacts = await trx.selectFrom('rp_contact_log').selectAll().where('reservation_id', '=', reservationId).orderBy('created_at', 'desc').execute();
      const exceptions = await trx.selectFrom('rp_exception').selectAll().where('reservation_id', '=', reservationId).orderBy('created_at', 'desc').execute();
      const cases = await trx.selectFrom('rp_case').selectAll().where('reservation_id', '=', reservationId).orderBy('opened_at', 'desc').execute();
      const events = cases.length ? await trx.selectFrom('rp_case_event').selectAll().where('case_id', 'in', cases.map((c) => c.id)).orderBy('created_at').execute() : [];
      const ids = [...new Set([...tasks.map((x) => x.done_by), ...contacts.map((x) => x.created_by), ...exceptions.map((x) => x.created_by), ...cases.map((x) => x.opened_by), ...events.map((x) => x.created_by), ...terms.map((x) => x.created_by)].filter((x): x is string => !!x))];
      const staff = ids.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute() : [];
      const who = (id: string | null) => (id ? staff.find((x) => x.id === id)?.full_name ?? null : null);
      const may = await this.terms.mayAsk(trx, reservationId);
      const segment = r.arrival ? segmentOf({ arrival: r.arrival, businessDate: p.business_date, nights: r.nights, rooms: r.rooms, valueMinor: BigInt(r.value), companyId: r.company_id, riskLevel: r.booked_risk?.level }, s.followUp) : null;
      return {
        ...this.view(r, j, withRisk, contact), segment, mayAsk: may.ok ? { ok: true } : { ok: false, code: may.code, from: may.from ?? null },
        terms: terms.map((t) => ({ version: t.version, reason: t.reason, basis: t.basis, responsibility: t.responsibility, required: fmt(t.required_minor, r.currency), dueAt: t.due_at, requestFrom: t.request_from, createdAt: t.created_at, createdBy: who(t.created_by),
          detail: t.terms as unknown as TermsSnapshot })),
        tasks: tasks.map((x) => ({ id: x.id, stepKey: x.step_key, action: x.action, segment: x.segment, dueAt: x.due_at, forManager: x.for_manager, status: x.status, doneHow: x.done_how, doneBy: who(x.done_by), doneAt: x.done_at, skipReason: x.skip_reason, note: x.note })),
        contacts: contacts.map((x) => ({ id: x.id, how: x.contact_how, outcome: x.outcome, promisedAt: x.promised_at, arrivalAt: x.arrival_at, note: x.note, by: who(x.created_by), at: x.created_at })),
        exceptions: exceptions.map((x) => ({ id: x.id, kind: x.kind, untilAt: x.until_at, reasonCode: x.reason_code, note: x.note, by: who(x.created_by), at: x.created_at })),
        cases: cases.map((c) => ({ id: c.id, seq: c.seq, kind: c.kind, status: c.status, cardFailure: c.card_failure, validatedVia: c.validated_via, evidence: c.evidence, reason: c.reason, waitUntil: c.wait_until, openedBy: who(c.opened_by), openedAt: c.opened_at, closedAt: c.closed_at,
          steps: events.filter((e) => e.case_id === c.id).map((e) => ({ step: e.step, outcome: e.outcome, reference: e.reference, note: e.note, by: who(e.created_by), at: e.created_at })) })),
      };
    });
  }

  /**
   * How the branch's bookings have ended, per source and per lead-time band, over the risk settings' window: the rates the risk score uses, with the sample each rests on
   * and whether it counts. Read from the branch's own bookings only.
   */
  async noShowRates(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.terms.requireFeature(trx, 'RP_RISK');
      const p = await this.prop(trx, propertyId); const { risk } = await this.settings(trx, propertyId);
      const h = await this.terms.noShowHistory(trx, propertyId, p, risk.historyDays);
      const line = (key: string, x: History) => { const rate = noShowRate(x, risk); return { key, noShows: x.noShows, total: x.total, rate, counts: rate !== null && rate >= risk.highRatePct }; };
      return {
        from: h.from, to: h.to, historyDays: risk.historyDays, minSample: risk.minSample, highRatePct: risk.highRatePct,
        points: { source: risk.weights.NO_SHOW_PRONE_SOURCE, leadTime: risk.weights.NO_SHOW_PRONE_LEAD_TIME },
        overall: { noShows: h.overall.noShows, total: h.overall.total, rate: h.overall.total ? Math.round((h.overall.noShows * 100) / h.overall.total) : null },
        bySource: Object.entries(h.bySource).map(([k, x]) => line(k, x)).sort((a, b) => b.total - a.total || a.key.localeCompare(b.key)),
        byLead: LEAD_BANDS.map((b) => line(b, h.byLead[b])),
      };
    });
  }

  // ───────────── follow-up by a person ─────────────
  /** A call or message to the guest about the money, and how it went. What it leads to: a promise to pay gets its own follow-up when it falls due; a manager is brought in when asked. */
  async contact(propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.Contact>) {
    return this.tdb.tx(async (trx) => {
      const res = await trx.selectFrom('reservation').select(['id', 'status', 'property_id']).where('id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      const now = this.now();
      if (i.promisedAt && new Date(i.promisedAt).getTime() <= now) throw fail(422, 'PROMISE_IN_PAST', 'The time the guest will pay must be in the future');
      if (i.taskId) {
        const task = await trx.selectFrom('rp_task').select(['id', 'status']).where('id', '=', i.taskId).where('reservation_id', '=', reservationId).forUpdate().executeTakeFirst();
        if (!task) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Follow-up not found' });
        if (task.status === 'OPEN') await trx.updateTable('rp_task').set({ status: 'DONE', done_how: i.how, done_by: userId, done_at: new Date(now), note: i.note ?? null }).where('id', '=', task.id).execute();
      }
      const row = await trx.insertInto('rp_contact_log').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, task_id: i.taskId ?? null, contact_how: i.how, outcome: i.outcome,
        promised_at: i.promisedAt ?? null, arrival_at: i.arrivalAt ?? null, note: i.note ?? null, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      const n = (await trx.selectFrom('rp_contact_log').select(sql<number>`count(*)::int`.as('n')).where('reservation_id', '=', reservationId).executeTakeFirstOrThrow()).n;
      if (i.outcome === 'PAYMENT_PROMISED') await this.task(trx, propertyId, reservationId, `promise-${n}`, 'PROMISE_DUE', new Date(i.promisedAt!), false);
      if (i.outcome === 'MANAGER_FOLLOW_UP') await this.task(trx, propertyId, reservationId, `manager-${n}`, 'ESCALATE', new Date(now), true);
      if (i.outcome === 'ARRIVAL_CONFIRMED' && (res.status === 'CONFIRMED' || res.status === 'OPTION')) await trx.updateTable('reservation').set({ reconfirmed_at: new Date(now) }).where('id', '=', reservationId).execute();
      await this.audit.record(trx, { action: 'revenue_protect.contact', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { how: i.how, outcome: i.outcome, promisedAt: i.promisedAt ?? null, arrivalAt: i.arrivalAt ?? null }, note: i.note });
      return { id: row.id };
    });
  }
  async task(trx: Trx, propertyId: string, reservationId: string, key: string, action: 'REMIND' | 'CALL' | 'ESCALATE' | 'FINAL_REMINDER' | 'DEADLINE_REVIEW' | 'PROMISE_DUE' | 'LATE_ARRIVAL_DUE', dueAt: Date, forManager: boolean, segment: string | null = null) {
    await trx.insertInto('rp_task').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, step_key: key, action, segment, due_at: dueAt, for_manager: forManager })
      .onConflict((c) => c.columns(['tenant_id', 'reservation_id', 'step_key']).doNothing()).execute();
  }
  async taskDone(propertyId: string, taskId: string, userId: string, i: z.infer<typeof S.TaskDone>) {
    return this.tdb.tx(async (trx) => {
      const t = await trx.selectFrom('rp_task').selectAll().where('id', '=', taskId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!t) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Follow-up not found' });
      if (t.status !== 'OPEN') throw fail(409, 'ALREADY_DONE', 'This follow-up is already done');
      await trx.updateTable('rp_task').set({ status: 'DONE', done_how: i.how, done_by: userId, done_at: new Date(this.now()), note: i.note ?? null }).where('id', '=', taskId).execute();
      await this.audit.record(trx, { action: 'revenue_protect.task_done', resourceType: 'reservation', resourceId: t.reservation_id, propertyId, after: { step: t.step_key, action: t.action, how: i.how }, note: i.note });
      return { ok: true };
    });
  }

  /**
   * A manager's decision about one booking's advance: not needed (WAIVE), more time (EXTEND, which moves the booking's deadline), or the last decision no longer stands (REVOKE).
   * Waiving stops the follow-up and the automatic requests; it never changes the price or the cancellation terms.
   */
  async exception(propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.Exception>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const res = await trx.selectFrom('reservation').select(['id', 'status', 'at_risk', 'guarantee_deadline', 'deposit_required_minor', 'deposit_paid_minor']).where('id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      if (res.status !== 'CONFIRMED' && res.status !== 'OPTION') throw fail(409, 'BOOKING_CLOSED', 'Only a booking that has not arrived can have an exception');
      const last = await trx.selectFrom('rp_exception').select(['kind']).where('reservation_id', '=', reservationId).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
      if (i.kind === 'REVOKE' && (!last || last.kind === 'REVOKE')) throw fail(409, 'NOTHING_TO_REVOKE', 'There is no exception on this booking');
      const arrival = (await trx.selectFrom('reservation_room').select(sql<string>`min(arrival)::text`.as('a')).where('reservation_id', '=', reservationId).where('status', 'in', ['OPTION', 'CONFIRMED']).executeTakeFirstOrThrow()).a;
      const checkIn = zonedToUtcMs(arrival, p.check_in_time, p.timezone);
      if (i.kind === 'EXTEND') {
        const until = new Date(i.untilAt!).getTime();
        if (until <= this.now()) throw fail(422, 'UNTIL_IN_PAST', 'The new time must be in the future');
        if (until > checkIn) throw fail(422, 'UNTIL_AFTER_ARRIVAL', 'The advance cannot be due after the guest is expected to arrive');
      }
      await trx.insertInto('rp_exception').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, kind: i.kind, until_at: i.untilAt ?? null, reason_code: i.reasonCode, note: i.note, created_by: userId }).execute();
      const owes = BigInt(res.deposit_required_minor) > BigInt(res.deposit_paid_minor) && res.status === 'CONFIRMED';
      const set: Record<string, unknown> = {};
      if (i.kind === 'WAIVE') { set.at_risk = false; await this.closeTasks(trx, reservationId, 'EXCEPTION'); }
      if (i.kind === 'EXTEND') { set.guarantee_deadline = new Date(i.untilAt!); set.at_risk = owes; }
      if (i.kind === 'REVOKE') set.at_risk = owes;
      await trx.updateTable('reservation').set({ ...set, version: sql`version + 1` as never } as never).where('id', '=', reservationId).execute();
      await this.audit.record(trx, { action: `revenue_protect.exception_${i.kind.toLowerCase()}`, resourceType: 'reservation', resourceId: reservationId, propertyId, before: { atRisk: res.at_risk, deadline: res.guarantee_deadline },
        after: { kind: i.kind, untilAt: i.untilAt ?? null, ...set }, reasonCode: i.reasonCode, note: i.note });
      return { ok: true };
    });
  }
  async closeTasks(trx: Trx, reservationId: string, why: 'PAID' | 'BOOKING_CLOSED' | 'EXCEPTION' | 'ARRIVED' | 'NO_LONGER_DUE' | 'TERMS_CHANGED') {
    await trx.updateTable('rp_task').set({ status: 'SKIPPED', skip_reason: why, done_at: new Date(this.now()) }).where('reservation_id', '=', reservationId).where('status', '=', 'OPEN').execute();
  }

  // ───────────── no-shows ─────────────
  /** Today's and earlier arrivals that have not come: for each, whether it may be marked a no-show yet, what may be charged, what the OTA must be told and by when. */
  async noShows(propertyId: string, userId: string) {
    const contact = await this.maySeeContact(userId, propertyId);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const s = await this.settings(trx, propertyId);
      await this.terms.requireFeature(trx, 'RP_NO_SHOW');
      return { businessDate: p.business_date, cutoffTime: s.noShow.cutoffTime, graceMinutes: s.noShow.graceMinutes, items: (await this.noShowReviews(trx, propertyId)).map((x) => (contact ? x : { ...x, phone: null })) };
    });
  }
  /** The no-show review of arrivals that have not come (or of one booking). */
  async noShowReviews(trx: Trx, propertyId: string, reservationId?: string) {
      const p = await this.prop(trx, propertyId); const s = await this.settings(trx, propertyId);
      const rows = (await sql<{ id: string; confirmation_no: string; source: string; guest: string; phone: string | null; currency: string; expected_arrival: string | null; guarantee_type: string; paid: string; penalty: string; external_ref: string | null }>`
        SELECT r.id, r.confirmation_no, r.source, g.full_name AS guest, g.phone, r.currency, r.expected_arrival::text AS expected_arrival, r.guarantee_type, r.deposit_paid_minor::text AS paid, r.penalty_minor::text AS penalty, r.external_ref
        FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.status = 'CONFIRMED' ${reservationId ? sql`AND r.id = ${reservationId}` : sql``}
          AND EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status = 'CONFIRMED' AND l.arrival <= ${p.business_date}::date)
        ORDER BY r.confirmation_no LIMIT 200`.execute(trx)).rows;
      const out = [];
      for (const r of rows) {
        const lines = await trx.selectFrom('reservation_room').select(['id', 'status', 'arrival', 'departure', 'total_minor', 'policy']).where('reservation_id', '=', r.id).execute();
        const nights = await trx.selectFrom('stay_night').select(['reservation_room_id', 'total_minor', 'business_date']).where('reservation_room_id', 'in', lines.map((l) => l.id)).orderBy('business_date').execute();
        const arrival = lines.filter((l) => l.status === 'CONFIRMED').map((l) => l.arrival).sort()[0]!;
        const late = await trx.selectFrom('rp_contact_log').select(sql<Date | null>`max(arrival_at)`.as('until')).where('reservation_id', '=', r.id).where('outcome', '=', 'LATE_ARRIVAL').executeTakeFirst();
        const prof = await this.terms.profile(trx, propertyId, r.source);
        // a time earlier than check-in is in the night after the arrival day (a 00:30 cut-off, a guest expected at 01:00), never the morning before the guest was due
        const night = (time: string) => zonedToUtcMs(time.slice(0, 5) < p.check_in_time.slice(0, 5) ? addDays(arrival, 1) : arrival, time.slice(0, 5), p.timezone);
        const review = reviewNoShow({
          lines: lines.map((l) => ({ id: l.id, status: l.status, arrival: l.arrival, departure: l.departure,
            noShowFeeMinor: noShowFee({ nights: nights.filter((n) => n.reservation_room_id === l.id).map((n) => ({ totalMinor: BigInt(n.total_minor) })) as never, subtotalMinor: BigInt(l.total_minor), policy: l.policy as never }) })),
          businessDate: p.business_date, nowMs: this.now(), expectedArrivalMs: r.expected_arrival ? night(r.expected_arrival) : null,
          cutoffMs: night(s.noShow.cutoffTime), graceMinutes: s.noShow.graceMinutes, lateArrivalUntilMs: late?.until ? new Date(late.until).getTime() : null,
          guaranteed: isGuaranteed(r.guarantee_type), depositHeldMinor: BigInt(r.paid), feesPostedMinor: BigInt(r.penalty),
          ota: r.source.startsWith('OTA_') ? { source: r.source, reportHours: prof?.noShowReportHours ?? 48, firstCheckInMs: zonedToUtcMs(arrival, p.check_in_time, p.timezone) } : null,
        });
        const openCase = await trx.selectFrom('rp_case').select(['id', 'kind']).where('reservation_id', '=', r.id).where('status', '=', 'OPEN').execute();
        out.push({ reservationId: r.id, confirmationNo: r.confirmation_no, source: r.source, externalRef: r.external_ref, guest: r.guest, phone: r.phone, arrival, eligible: review.eligible, lineIds: review.lineIds,
          checks: review.checks, maxFee: fmt(review.maxFeeMinor, r.currency), depositHeld: fmt(review.depositHeldMinor, r.currency), toCollect: fmt(review.toCollectMinor, r.currency), otaReportBy: review.otaReportBy,
          roomNightsReturned: review.roomNightsReturned, ota: r.source.startsWith('OTA_'), openCases: openCase.map((c) => c.kind) });
      }
      return out;
  }

  // ───────────── settings ─────────────
  async getSettings(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.prop(trx, propertyId);
      const s = await this.settings(trx, propertyId);
      const profiles = await trx.selectFrom('channel_payment_profile').selectAll().where('property_id', '=', propertyId).execute();
      const ids = [...new Set(profiles.flatMap((x) => [x.terms_checked_by, x.updated_by]).filter((x): x is string => !!x))];
      const staff = ids.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute() : [];
      const features = await this.terms.features(trx);
      const plan = await trx.selectFrom('revenue_protect_plan').select(['tier']).executeTakeFirst();
      return { ...s, defaults: { risk: DEFAULT_RISK, noShow: NO_SHOW_DEFAULT, workflows: DEFAULT_WORKFLOWS },
        channels: profiles.map((x) => ({ source: x.source, collection: x.collection, offPlatformRequests: x.off_platform_requests, cardReplacementHours: x.card_replacement_hours, noShowReportHours: x.no_show_report_hours,
          termsNote: x.terms_note, termsCheckedBy: staff.find((u) => u.id === x.terms_checked_by)?.full_name ?? null, termsCheckedAt: x.terms_checked_at, updatedAt: x.updated_at })),
        plan: { tier: plan?.tier ?? null, features: [...features] } };
    });
  }
  async saveSettings(propertyId: string, userId: string, i: z.infer<typeof S.Settings>) {
    if (i.followUp) for (const [seg, steps] of Object.entries(i.followUp.workflows)) { const bad = steps ? validateSteps(steps) : null; if (bad) throw fail(422, 'INVALID_STEPS', `${seg}: ${bad}`); }
    await this.tdb.tx(async (trx) => {
      await this.prop(trx, propertyId);
      if (i.followUp?.active) await this.terms.requireFeature(trx, 'RP_FOLLOW_UP');
      const old = await trx.selectFrom('rp_settings').selectAll().where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      const row = { follow_up: JSON.stringify(i.followUp ?? old?.follow_up ?? {}), risk: JSON.stringify(i.risk ?? old?.risk ?? {}), no_show: JSON.stringify(i.noShow ?? old?.no_show ?? {}), updated_by: userId, updated_at: new Date(this.now()) };
      await trx.insertInto('rp_settings').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...row }).onConflict((c) => c.columns(['tenant_id', 'property_id']).doUpdateSet(row)).execute();
      await this.audit.record(trx, { action: 'revenue_protect.settings', resourceType: 'property', resourceId: propertyId, propertyId, before: old ? { followUp: old.follow_up, risk: old.risk, noShow: old.no_show } : undefined, after: i });
    });
    return this.getSettings(propertyId);
  }
  /** How an OTA's guests pay at this branch. Allowing payment requests records who read the contract and where. */
  async saveChannel(propertyId: string, source: string, userId: string, i: z.infer<typeof S.ChannelProfile>) {
    await this.tdb.tx(async (trx) => {
      await this.prop(trx, propertyId); await checkSource(trx, source);
      const old = await trx.selectFrom('channel_payment_profile').selectAll().where('property_id', '=', propertyId).where('source', '=', source).forUpdate().executeTakeFirst();
      const allowed = i.offPlatformRequests === 'ALLOWED';
      const sameCheck = allowed && old?.off_platform_requests === 'ALLOWED' && old.terms_note === (i.termsNote ?? null);
      const row = { collection: i.collection, off_platform_requests: i.offPlatformRequests, card_replacement_hours: i.cardReplacementHours, no_show_report_hours: i.noShowReportHours, terms_note: i.termsNote ?? null,
        terms_checked_by: allowed ? (sameCheck ? old!.terms_checked_by : userId) : (i.termsNote ? userId : null), terms_checked_at: allowed ? (sameCheck ? old!.terms_checked_at : new Date(this.now())) : (i.termsNote ? new Date(this.now()) : null),
        updated_by: userId, updated_at: new Date(this.now()) };
      await trx.insertInto('channel_payment_profile').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, source, ...row }).onConflict((c) => c.columns(['tenant_id', 'property_id', 'source']).doUpdateSet(row)).execute();
      await this.audit.record(trx, { action: 'revenue_protect.channel', resourceType: 'property', resourceId: propertyId, propertyId, before: old ? { source, collection: old.collection, offPlatformRequests: old.off_platform_requests, termsNote: old.terms_note } : undefined,
        after: { source, collection: i.collection, offPlatformRequests: i.offPlatformRequests, termsNote: i.termsNote ?? null } });
    });
    return this.getSettings(propertyId);
  }

  /** What each payment provider can do and how sure we are; what this branch's gateway is; what the plan includes. */
  async capabilities(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const gw = await this.merchants.forProperty(trx, propertyId, p.currency);
      const features = await this.terms.features(trx);
      return { gateway: { available: !gw.why, why: gw.why, via: gw.via }, providers: CAPABILITIES, features: FEATURES.map((f) => ({ feature: f, on: features.has(f) })), tiers: TIERS,
        cardGuarantees: { approved: false, why: 'No payment provider used by this branch is verified and contractually approved for card guarantees, pre-authorisation or no-show charges.' } };
    });
  }

  // ───────────── dashboard ─────────────
  /**
   * What Revenue Protect measured over a period of booking dates. Only recorded facts: an advance is money held, not revenue; a fee counts once it is on the bill;
   * "after follow-up" means a person or the server followed the booking up before the money came, not that the follow-up caused it.
   */
  async dashboard(propertyId: string, period: z.infer<typeof S.Period>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const t = currentTenant().tenantId; const cur = p.currency;
      const made = sql`(r.created_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date`;
      const b = (await sql<{ total: number; needing: number; secured: number; open: number; lost: number; required: string; holds_paid: number; holds_lapsed: number; ota_collected: number }>`
        SELECT count(*)::int AS total,
          count(*) FILTER (WHERE r.deposit_required_minor > 0 AND r.guarantee_type <> 'COMPANY')::int AS needing,
          count(*) FILTER (WHERE r.deposit_required_minor > 0 AND r.guarantee_type <> 'COMPANY' AND r.deposit_paid_minor >= r.deposit_required_minor)::int AS secured,
          count(*) FILTER (WHERE r.deposit_required_minor > r.deposit_paid_minor AND r.guarantee_type <> 'COMPANY' AND r.status IN ('OPTION','CONFIRMED'))::int AS open,
          count(*) FILTER (WHERE r.deposit_required_minor > r.deposit_paid_minor AND r.guarantee_type <> 'COMPANY' AND r.status IN ('CANCELLED','NO_SHOW'))::int AS lost,
          coalesce(sum(r.deposit_required_minor) FILTER (WHERE r.guarantee_type <> 'COMPANY'), 0)::text AS required,
          count(*) FILTER (WHERE r.confirm_on_payment AND r.status NOT IN ('OPTION','CANCELLED'))::int AS holds_paid,
          count(*) FILTER (WHERE r.confirm_on_payment AND r.status = 'CANCELLED')::int AS holds_lapsed,
          count(*) FILTER (WHERE r.guarantee_type = 'OTA_PREPAID')::int AS ota_collected
        FROM reservation r WHERE r.tenant_id = ${t} AND r.property_id = ${propertyId} AND ${made}`.execute(trx)).rows[0]!;
      const m = (await sql<{ collected: string; online: string; refunded: string; after_follow_up: string; bookings_after_follow_up: number }>`
        WITH dep AS (
          SELECT y.id, y.amount_minor, y.created_at, r.id AS reservation_id, EXISTS (SELECT 1 FROM online_payment_request q WHERE q.tenant_id = y.tenant_id AND q.payment_id = y.id) AS online
          FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
          WHERE y.tenant_id = ${t} AND r.property_id = ${propertyId} AND ${made} AND y.kind = 'DEPOSIT' AND y.status = 'CAPTURED')
        SELECT coalesce(sum(amount_minor), 0)::text AS collected, coalesce(sum(amount_minor) FILTER (WHERE online), 0)::text AS online,
          (SELECT coalesce(sum(y.amount_minor), 0) FROM payment y JOIN payment o ON o.tenant_id = y.tenant_id AND o.id = y.refund_of_payment_id WHERE y.tenant_id = ${t} AND y.kind = 'REFUND' AND y.status = 'CAPTURED' AND o.id IN (SELECT id FROM dep))::text AS refunded,
          coalesce(sum(amount_minor) FILTER (WHERE EXISTS (SELECT 1 FROM rp_contact_log c WHERE c.tenant_id = ${t} AND c.reservation_id = dep.reservation_id AND c.created_at < dep.created_at)
            OR EXISTS (SELECT 1 FROM rp_task k WHERE k.tenant_id = ${t} AND k.reservation_id = dep.reservation_id AND k.status = 'DONE' AND k.done_by IS NOT NULL AND k.done_at < dep.created_at)
            OR EXISTS (SELECT 1 FROM rp_task k WHERE k.tenant_id = ${t} AND k.reservation_id = dep.reservation_id AND k.done_how = 'EMAIL' AND k.done_at < dep.created_at)), 0)::text AS after_follow_up,
          count(DISTINCT reservation_id) FILTER (WHERE EXISTS (SELECT 1 FROM rp_contact_log c WHERE c.tenant_id = ${t} AND c.reservation_id = dep.reservation_id AND c.created_at < dep.created_at)
            OR EXISTS (SELECT 1 FROM rp_task k WHERE k.tenant_id = ${t} AND k.reservation_id = dep.reservation_id AND k.status = 'DONE' AND k.done_at < dep.created_at AND (k.done_by IS NOT NULL OR k.done_how = 'EMAIL')))::int AS bookings_after_follow_up
        FROM dep`.execute(trx)).rows[0]!;
      const ns = (await sql<{ no_shows: number; fees: string; waived: string }>`
        SELECT count(*)::int AS no_shows, coalesce(sum(r.penalty_minor - r.penalty_waived_minor), 0)::text AS fees, coalesce(sum(r.penalty_waived_minor), 0)::text AS waived
        FROM reservation r WHERE r.tenant_id = ${t} AND r.property_id = ${propertyId} AND r.status = 'NO_SHOW' AND r.penalty_reason = 'NO_SHOW'
          AND (SELECT min(l.arrival) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) BETWEEN ${period.from}::date AND ${period.to}::date`.execute(trx)).rows[0]!;
      const work = (await sql<{ contacts: number; tasks_done: number; emails: number; promised: number; promised_kept: number }>`
        SELECT (SELECT count(*) FROM rp_contact_log c WHERE c.tenant_id = ${t} AND c.property_id = ${propertyId} AND (c.created_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date)::int AS contacts,
          (SELECT count(*) FROM rp_task k WHERE k.tenant_id = ${t} AND k.property_id = ${propertyId} AND k.status = 'DONE' AND (k.done_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date)::int AS tasks_done,
          (SELECT count(*) FROM rp_task k WHERE k.tenant_id = ${t} AND k.property_id = ${propertyId} AND k.done_how = 'EMAIL' AND k.done_by IS NULL AND (k.done_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date)::int AS emails,
          (SELECT count(*) FROM rp_contact_log c WHERE c.tenant_id = ${t} AND c.property_id = ${propertyId} AND c.outcome = 'PAYMENT_PROMISED' AND (c.created_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date)::int AS promised,
          (SELECT count(*) FROM rp_contact_log c JOIN reservation r ON r.tenant_id = c.tenant_id AND r.id = c.reservation_id WHERE c.tenant_id = ${t} AND c.property_id = ${propertyId} AND c.outcome = 'PAYMENT_PROMISED'
            AND (c.created_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date
            AND EXISTS (SELECT 1 FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND y.kind = 'DEPOSIT' AND y.status = 'CAPTURED' AND y.created_at >= c.created_at AND y.created_at <= c.promised_at + interval '1 day'))::int AS promised_kept`.execute(trx)).rows[0]!;
      const cases = (await sql<{ kind: string; status: string; n: number }>`SELECT kind, status, count(*)::int AS n FROM rp_case WHERE tenant_id = ${t} AND property_id = ${propertyId} AND (opened_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date GROUP BY kind, status`.execute(trx)).rows;
      // room nights a Revenue Protect cancellation gave back, and how many of those nights were sold again afterwards (never more than were given back, per room type and night)
      const nights = (await sql<{ released: number; resold: number }>`
        WITH gone AS (
          SELECT l.room_type_id, d::date AS night, coalesce(k.closed_at, r.cancelled_at) AS at FROM rp_case k JOIN reservation r ON r.tenant_id = k.tenant_id AND r.id = k.reservation_id
            JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status = 'CANCELLED' CROSS JOIN generate_series(l.arrival, l.departure - 1, interval '1 day') d
          WHERE k.tenant_id = ${t} AND k.property_id = ${propertyId} AND k.kind IN ('INVALID_CARD','OTA_CANCELLATION') AND k.status = 'DONE' AND (k.opened_at AT TIME ZONE ${p.timezone})::date BETWEEN ${period.from}::date AND ${period.to}::date
          UNION ALL
          SELECT l.room_type_id, d::date, r.cancelled_at FROM reservation r JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.cancel_code = 'OPTION_EXPIRED' CROSS JOIN generate_series(l.arrival, l.departure - 1, interval '1 day') d
          WHERE r.tenant_id = ${t} AND r.property_id = ${propertyId} AND r.confirm_on_payment AND ${made}),
        per AS (SELECT room_type_id, night, count(*)::int AS released, min(at) AS at FROM gone GROUP BY room_type_id, night),
        sold AS (SELECT per.room_type_id, per.night, per.released, (SELECT count(*) FROM reservation_room l2 JOIN stay_night s ON s.tenant_id = l2.tenant_id AND s.reservation_room_id = l2.id
            WHERE l2.tenant_id = ${t} AND l2.property_id = ${propertyId} AND l2.room_type_id = per.room_type_id AND s.business_date = per.night AND l2.created_at > per.at AND l2.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT'))::int AS later FROM per)
        SELECT coalesce(sum(released), 0)::int AS released, coalesce(sum(least(released, later)), 0)::int AS resold FROM sold`.execute(trx)).rows[0]!;
      const pct = (a: number, b: number) => (b > 0 ? Math.round((a * 1000) / b) / 10 : null);
      return {
        period, currency: cur,
        bookings: { total: b.total, needingAdvance: b.needing, secured: b.secured, securedPct: pct(b.secured, b.needing), stillOpen: b.open, lostUnpaid: b.lost, otaCollected: b.ota_collected, holdsConfirmedByPayment: b.holds_paid, holdsLapsed: b.holds_lapsed },
        money: { advanceRequired: fmt(b.required, cur), advanceCollected: fmt(m.collected, cur), collectedOnline: fmt(m.online, cur), refunded: fmt(m.refunded, cur), heldNet: fmt(BigInt(m.collected) - BigInt(m.refunded), cur),
          collectedAfterFollowUp: fmt(m.after_follow_up, cur), bookingsPaidAfterFollowUp: m.bookings_after_follow_up },
        noShows: { count: ns.no_shows, feesCharged: fmt(ns.fees, cur), feesWaived: fmt(ns.waived, cur) },
        followUp: { contacts: work.contacts, tasksDone: work.tasks_done, emailsSent: work.emails, promises: work.promised, promisesKept: work.promised_kept },
        otaCases: cases, inventory: { roomNightsReleased: nights.released, roomNightsResold: nights.resold },
        notMeasured: ['GATEWAY_FEES', 'CHARGEBACKS_AT_PROVIDER'],
      };
    });
  }
}
