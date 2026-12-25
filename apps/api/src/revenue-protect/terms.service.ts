import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { Money, diffDays, nightsOf, zonedToUtcMs } from '@hos/domain-types';
import { FEATURES, TIERS, decideTerms, reapplyTerms, type BookingFacts, type ChannelProfile, type Feature, type GuestClass, type PaymentPolicy, type PolicyRequirement, type TermsSnapshot } from '@hos/revenue-protect';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);

export interface LineInput {
  roomTypeId: string; ratePlanId: string; arrival: string; departure: string;
  /** Each night's price before any discount, in order. */
  grossNights: bigint[];
  /** The discount on each night, when known; otherwise `discountMinor` is spread over the nights by their price. */
  nightCuts: bigint[] | null; discountMinor: bigint;
  rateDepositMinor: bigint; rateDueWithinHours?: number | null;
  cancellation: { freeUntilHoursBefore: number; feeType: 'NIGHTS' | 'PERCENT' | 'FIXED'; feeValue: number } | null;
  noShowFeeMinor: bigint;
}
interface Prop { business_date: string; timezone: string; check_in_time: string; currency: string }

/**
 * Each booking's payment terms (Revenue Protect): worked out once when it is booked, from the branch's published payment policies and its OTA payment profiles,
 * and kept with the booking. Where neither exists, the terms are exactly the rate plan's deposit rule, as before Revenue Protect.
 */
@Injectable()
export class TermsService {
  constructor(@Inject(CLOCK) private readonly clock: ClockLike) {}

  /** What the business's plan includes. No plan row: everything (businesses that started before plans existed, and the pilot). */
  async features(trx: Trx): Promise<Set<Feature>> {
    const p = await trx.selectFrom('revenue_protect_plan').selectAll().executeTakeFirst();
    if (!p) return new Set(FEATURES);
    const on = new Set<Feature>(p.tier ? TIERS[p.tier] : FEATURES);
    for (const f of p.features_on) if ((FEATURES as readonly string[]).includes(f)) on.add(f as Feature);
    for (const f of p.features_off) on.delete(f as Feature);
    return on;
  }
  async requireFeature(trx: Trx, f: Feature) {
    if (!(await this.features(trx)).has(f)) throw fail(403, 'NOT_IN_PLAN', 'This part of Revenue Protect is not in your plan', { feature: f });
  }

  async publishedPolicies(trx: Trx, propertyId: string): Promise<PaymentPolicy[]> {
    const rows = await trx.selectFrom('payment_policy').selectAll().where('status', '=', 'PUBLISHED').where((e) => e.or([e('property_id', 'is', null), e('property_id', '=', propertyId)])).execute();
    return rows.map(toPolicy);
  }
  async profile(trx: Trx, propertyId: string, source: string): Promise<ChannelProfile | null> {
    if (!source.startsWith('OTA_')) return null;
    const r = await trx.selectFrom('channel_payment_profile').selectAll().where('property_id', '=', propertyId).where('source', '=', source).executeTakeFirst();
    return r ? toProfile(r) : null;
  }
  /** How the hotel knows this guest at this branch: never who they are. */
  async guestClasses(trx: Trx, propertyId: string, guestId: string, vip: boolean, companyId: string | null, exceptId?: string): Promise<GuestClass[]> {
    const h = (await sql<{ stays: number; no_shows: number }>`
      SELECT count(*) FILTER (WHERE status = 'CHECKED_OUT')::int AS stays, count(*) FILTER (WHERE status = 'NO_SHOW')::int AS no_shows FROM reservation
      WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId} AND guest_id = ${guestId} ${exceptId ? sql`AND id <> ${exceptId}` : sql``}`.execute(trx)).rows[0]!;
    const out: GuestClass[] = [h.stays > 0 ? 'RETURNING' : 'NEW'];
    if (vip) out.push('VIP');
    if (companyId) out.push('CORPORATE');
    if (h.no_shows > 0) out.push('PRIOR_NO_SHOW');
    return out;
  }

  facts(p: Prop, o: { propertyId: string; source: string; channel: string; companyId: string | null; guestClasses: GuestClass[]; bookedAtMs: number }, lines: LineInput[]): BookingFacts {
    const arrival = lines.map((l) => l.arrival).sort()[0]!;
    return {
      propertyId: o.propertyId, source: o.source as BookingFacts['source'], channel: o.channel as BookingFacts['channel'], companyId: o.companyId, guestClasses: o.guestClasses, currency: p.currency,
      bookedOn: p.business_date, bookedAtMs: o.bookedAtMs, arrival, firstCheckInMs: zonedToUtcMs(arrival, p.check_in_time, p.timezone), leadDays: Math.max(0, diffDays(arrival, p.business_date)),
      lines: lines.map((l) => {
        const cuts = l.nightCuts && l.nightCuts.length === l.grossNights.length ? l.nightCuts : l.discountMinor > 0n ? Money.ofMinor(l.discountMinor, p.currency).allocate(l.grossNights).map((m) => m.minor) : l.grossNights.map(() => 0n);   // split as the booking's own nights are
        const nights = l.grossNights.map((g, k) => (g - (cuts[k] ?? 0n) > 0n ? g - (cuts[k] ?? 0n) : 0n));
        return { roomTypeId: l.roomTypeId, ratePlanId: l.ratePlanId, arrival: l.arrival, departure: l.departure, nights, totalMinor: nights.reduce((a, n) => a + n, 0n),
          rateDepositMinor: l.rateDepositMinor, rateDueWithinHours: l.rateDueWithinHours ?? undefined, cancellation: l.cancellation, noShowFeeMinor: l.noShowFeeMinor,
          checkInMs: zonedToUtcMs(l.arrival, p.check_in_time, p.timezone) };
      }),
    };
  }

  /** The terms of a booking being made. Card guarantees are never applied: no gateway is approved for them (see capabilities). */
  async decide(trx: Trx, p: Prop, o: { propertyId: string; source: string; channel: string; companyId: string | null; guestId: string; vip: boolean; hold: boolean; confirmOnPayment: boolean }, lines: LineInput[]) {
    const features = await this.features(trx);
    const guestClasses = await this.guestClasses(trx, o.propertyId, o.guestId, o.vip, o.companyId);
    const facts = this.facts(p, { ...o, guestClasses, bookedAtMs: this.clock.now() }, lines);
    const policies = features.has('RP_POLICIES') ? await this.publishedPolicies(trx, o.propertyId) : [];
    const terms = decideTerms({ facts, policies, channel: await this.profile(trx, o.propertyId, o.source), hold: o.hold, confirmOnPayment: o.confirmOnPayment });
    const requirement = terms.policy ? policies.find((x) => x.id === terms.policy!.id)!.requirement : null;
    return { terms, requirement };
  }

  async record(trx: Trx, o: { propertyId: string; reservationId: string; reason: 'BOOKED' | 'MODIFIED'; terms: TermsSnapshot; requirement: PolicyRequirement | null; userId: string | null }) {
    const prev = await trx.selectFrom('reservation_payment_terms').select(sql<number>`coalesce(max(version), 0)`.as('v')).where('reservation_id', '=', o.reservationId).executeTakeFirstOrThrow();
    const t = o.terms;
    await trx.insertInto('reservation_payment_terms').values({ tenant_id: currentTenant().tenantId, reservation_id: o.reservationId, version: Number(prev.v) + 1, property_id: o.propertyId, reason: o.reason, basis: t.basis, policy_id: t.policy?.id ?? null,
      responsibility: t.responsibility, required_minor: t.requiredMinor, due_at: t.dueAt, request_from: t.requestFrom, terms: JSON.stringify(t), requirement: o.requirement ? JSON.stringify(o.requirement) : null, created_by: o.userId }).execute();
  }
  async latest(trx: Trx, reservationId: string) {
    return trx.selectFrom('reservation_payment_terms').selectAll().where('reservation_id', '=', reservationId).orderBy('version', 'desc').limit(1).executeTakeFirst();
  }

  /**
   * After a booking's rooms or dates changed: terms that came from a policy are applied again, the same way, to what the booking is now; the advance per room follows.
   * A policy published since never applies to it. Terms that were the rate plan's own are left to the rate plan, as before.
   */
  async afterChange(trx: Trx, propertyId: string, reservationId: string, userId: string | null) {
    const t = await this.latest(trx, reservationId);
    if (!t || t.basis !== 'POLICY' || !t.requirement) return;
    const p = await trx.selectFrom('property').select(['business_date', 'timezone', 'check_in_time', 'currency']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const res = await trx.selectFrom('reservation').select(['source', 'channel', 'company_id', 'guest_id', 'created_at']).where('id', '=', reservationId).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('reservation_room').select(['id', 'room_type_id', 'rate_plan_id', 'arrival', 'departure', 'deposit_due_minor', 'policy']).where('reservation_id', '=', reservationId).where('status', 'in', ['OPTION', 'CONFIRMED']).orderBy('line_no').execute();
    if (!lines.length) return;
    const nights = await trx.selectFrom('stay_night').select(['reservation_room_id', 'business_date', 'total_minor']).where('reservation_room_id', 'in', lines.map((l) => l.id)).orderBy('business_date').execute();
    const snap = t.terms as unknown as TermsSnapshot;
    const facts = this.facts(p, { propertyId, source: res.source, channel: res.channel, companyId: res.company_id, guestClasses: [], bookedAtMs: new Date(res.created_at).getTime() }, lines.map((l) => {
      const own = nights.filter((n) => n.reservation_room_id === l.id).map((n) => BigInt(n.total_minor));
      const pol = l.policy as { cancellationRule?: LineInput['cancellation'] };
      return { roomTypeId: l.room_type_id, ratePlanId: l.rate_plan_id, arrival: l.arrival, departure: l.departure, grossNights: own.length ? own : nightsOf(l.arrival, l.departure).map(() => 0n), nightCuts: null, discountMinor: 0n,
        rateDepositMinor: BigInt(l.deposit_due_minor), cancellation: pol.cancellationRule ?? null, noShowFeeMinor: 0n };
    }));
    const per = reapplyTerms({ basis: 'POLICY', method: snap.method, responsibility: snap.responsibility, requirement: t.requirement as unknown as PolicyRequirement }, facts);
    if (!per) return;
    for (const [k, l] of lines.entries()) if (BigInt(l.deposit_due_minor) !== per[k]) await trx.updateTable('reservation_room').set({ deposit_due_minor: per[k]!.toString() }).where('id', '=', l.id).execute();
    const required = per.reduce((a, b) => a + b, 0n);
    if (required.toString() !== String(t.required_minor))
      await this.record(trx, { propertyId, reservationId, reason: 'MODIFIED', terms: { ...snap, requiredMinor: required.toString(), perLineMinor: per.map(String), evaluatedAt: new Date(this.clock.now()).toISOString() }, requirement: t.requirement as unknown as PolicyRequirement, userId });
  }

  /**
   * Whether the guest of this booking may be sent a payment request now, and if not, why. Enforced for every request, by a person or by the branch's rule:
   * nothing is asked where the OTA takes the payment itself, where the branch's contract with the OTA forbids it or nobody has checked, or before a flexible OTA booking's free cancellation ends.
   */
  async mayAsk(trx: Trx, reservationId: string): Promise<{ ok: true } | { ok: false; code: 'OTA_COLLECTS' | 'OTA_FORBIDS_REQUESTS' | 'OTA_TERMS_UNCONFIRMED' | 'NOT_BEFORE_FREE_CANCEL_END'; message: string; from?: string }> {
    const res = await trx.selectFrom('reservation').select(['property_id', 'source']).where('id', '=', reservationId).executeTakeFirstOrThrow();
    const prof = await this.profile(trx, res.property_id, res.source);
    if (prof?.collection === 'OTA_COLLECTS') return { ok: false, code: 'OTA_COLLECTS', message: 'The OTA takes the payment for this booking and pays the hotel. The guest is never asked for it again.' };
    if (prof && prof.offPlatformRequests === 'NOT_ALLOWED') return { ok: false, code: 'OTA_FORBIDS_REQUESTS', message: 'The branch’s contract with this OTA does not allow asking its guests for a payment directly.' };
    if (prof && prof.offPlatformRequests === 'UNCONFIRMED') return { ok: false, code: 'OTA_TERMS_UNCONFIRMED', message: 'Nobody has yet checked whether the branch’s contract with this OTA allows asking its guests for a payment. A manager records that in Revenue Protect settings.' };
    const t = await this.latest(trx, reservationId);
    if (t?.request_from && new Date(t.request_from).getTime() > this.clock.now()) return { ok: false, code: 'NOT_BEFORE_FREE_CANCEL_END', message: 'The guest can still cancel this booking free of charge: they are asked to pay only once that time is over.', from: new Date(t.request_from).toISOString() };
    return { ok: true };
  }
}

export function toPolicy(r: { id: string; policy_key: string; version: number; property_id: string | null; name: string; priority: number; conditions: unknown; requirement: unknown; published_at: Date | null; created_at: Date }): PaymentPolicy {
  return { id: r.id, key: r.policy_key, version: r.version, propertyId: r.property_id, name: r.name, priority: r.priority, conditions: r.conditions as PaymentPolicy['conditions'], requirement: r.requirement as PolicyRequirement,
    publishedAt: new Date(r.published_at ?? r.created_at).toISOString() };
}
export function toProfile(r: { source: string; collection: ChannelProfile['collection']; off_platform_requests: ChannelProfile['offPlatformRequests']; card_replacement_hours: number; no_show_report_hours: number }): ChannelProfile {
  return { source: r.source as ChannelProfile['source'], collection: r.collection, offPlatformRequests: r.off_platform_requests, cardReplacementHours: r.card_replacement_hours, noShowReportHours: r.no_show_report_hours, cancellationNeedsConfirmation: true };
}
