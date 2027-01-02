/**
 * The payment policy engine: which advance a booking needs, how much, by when, and why.
 *
 * Pure: the API loads policies, channel profiles and the booking's facts, and stores what `decideTerms` returns as the booking's terms snapshot.
 * Money is always bigint minor units (amounts in stored JSON are decimal strings of minor units, never floats).
 *
 * Precedence, highest first:
 *   1. The channel: an OTA that collects the money itself means nothing is asked of the guest; an OTA that forbids off-platform payment requests means nothing is sent;
 *      a flexible OTA booking is never asked to pay before its free cancellation ends (only what the guest agreed to at booking may be asked).
 *   2. The published policy that matches the booking: higher `priority` first, then the more specific one (more conditions; a branch's own before the business-wide one),
 *      then, on a full tie, the stricter one (larger amount, then earlier due), then the most recently published. A tie is reported as a conflict so it can be fixed.
 *   3. No policy matches: the rate plan's own deposit rule, exactly as before policies existed.
 */
import type { BookingFacts, ChannelProfile, DueRule, GuaranteeMethod, PaymentPolicy, PolicyConditions, PolicyRequirement, TermsSnapshot } from './types.js';

const HOUR = 3_600_000;
const ZERO = 0n;
const minOf = (a: bigint, b: bigint) => (a < b ? a : b);
const maxOf = (a: bigint, b: bigint) => (a > b ? a : b);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Guarantee methods that need a payment provider and a merchant agreement explicitly approved for that use. None is approved by default: see capabilities.ts. */
export const CARD_METHODS: readonly GuaranteeMethod[] = ['CARD_GUARANTEE', 'CARD_PREAUTH'];

// ───────────── matching ─────────────
export type ConditionKey = keyof PolicyConditions;
/** Every condition the policy sets, with whether the booking meets it. */
export function checkConditions(c: PolicyConditions, f: BookingFacts): Array<{ condition: ConditionKey; met: boolean }> {
  const out: Array<{ condition: ConditionKey; met: boolean }> = [];
  const t = (condition: ConditionKey, met: boolean) => out.push({ condition, met });
  const nights = f.lines.reduce((a, l) => Math.max(a, l.nights.length), 0);
  const value = f.lines.reduce((a, l) => a + l.totalMinor, ZERO);
  if (c.sources?.length) t('sources', c.sources.includes(f.source) || (!!f.reportsAs && c.sources.includes(f.reportsAs)));
  if (c.roomTypeIds?.length) t('roomTypeIds', f.lines.some((l) => c.roomTypeIds!.includes(l.roomTypeId)));
  if (c.ratePlanIds?.length) t('ratePlanIds', f.lines.some((l) => c.ratePlanIds!.includes(l.ratePlanId)));
  if (c.refundability) t('refundability', refundability(f) === c.refundability);
  if (c.minNights !== undefined) t('minNights', nights >= c.minNights);
  if (c.maxNights !== undefined) t('maxNights', nights <= c.maxNights);
  if (c.minRooms !== undefined) t('minRooms', f.lines.length >= c.minRooms);
  if (c.maxRooms !== undefined) t('maxRooms', f.lines.length <= c.maxRooms);
  if (c.minValueMinor !== undefined) t('minValueMinor', value >= BigInt(c.minValueMinor));
  if (c.maxValueMinor !== undefined) t('maxValueMinor', value <= BigInt(c.maxValueMinor));
  if (c.minLeadDays !== undefined) t('minLeadDays', f.leadDays >= c.minLeadDays);
  if (c.maxLeadDays !== undefined) t('maxLeadDays', f.leadDays <= c.maxLeadDays);
  if (c.arrivalFrom !== undefined) t('arrivalFrom', f.arrival >= c.arrivalFrom);
  if (c.arrivalTo !== undefined) t('arrivalTo', f.arrival <= c.arrivalTo);
  if (c.companyIds?.length) t('companyIds', !!f.companyId && c.companyIds.includes(f.companyId));
  if (c.guestClasses?.length) t('guestClasses', c.guestClasses.some((g) => f.guestClasses.includes(g)));
  if (c.riskLevels?.length) t('riskLevels', !!f.risk && c.riskLevels.includes(f.risk.level));
  return out;
}
/** How narrowly a policy is aimed: one point per condition, a date window counts once, a branch's own policy one more. */
export function specificity(p: Pick<PaymentPolicy, 'conditions' | 'propertyId'>): number {
  const keys = new Set(Object.entries(p.conditions).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && !v.length)).map(([k]) => (k === 'arrivalTo' ? 'arrivalFrom' : k)));
  return keys.size + (p.propertyId ? 1 : 0);
}

/** A booking that came through an online travel agency (its source names the OTA). */
export const isOtaSource = (source: string): boolean => source.startsWith('OTA_');

/**
 * A booking is non-refundable when every room's cancellation would be charged from the moment it was booked: its free cancellation had already ended.
 * As billing reads the rate's rule (rates `cancellationFee`): free while the hours to check-in are at least the rule's free hours, so a rule of 0 hours is
 * free until check-in time on the day of arrival, and a room with no rule is free.
 */
export function refundability(f: Pick<BookingFacts, 'lines' | 'bookedAtMs'>): 'NON_REFUNDABLE' | 'FLEXIBLE' {
  return f.lines.length && f.lines.every((l) => l.cancellation && l.checkInMs - Math.max(0, l.cancellation.freeUntilHoursBefore) * HOUR <= f.bookedAtMs) ? 'NON_REFUNDABLE' : 'FLEXIBLE';
}
/** When free cancellation ends for the booking: the earliest room's check-in less its free hours. A room with no cancellation rule can be cancelled free until it arrives. */
export function freeCancelEndsMs(f: Pick<BookingFacts, 'lines'>): number | null {
  if (!f.lines.length) return null;
  return Math.min(...f.lines.map((l) => l.checkInMs - Math.max(0, l.cancellation?.freeUntilHoursBefore ?? 0) * HOUR));
}

// ───────────── amounts ─────────────
/** The advance one room needs under a requirement. Never more than the room's own total. */
export function lineAmount(r: PolicyRequirement, l: BookingFacts['lines'][number], share: bigint): bigint {
  const total = l.totalMinor;
  let v: bigint;
  switch (r.method) {
    case 'NONE': case 'CARD_GUARANTEE': case 'CARD_PREAUTH': case 'CORPORATE_CREDIT': v = ZERO; break;
    case 'FIRST_NIGHT': v = l.nights[0] ?? ZERO; break;
    case 'NIGHTS': v = l.nights.slice(0, Math.max(0, r.nights ?? 1)).reduce((a, n) => a + n, ZERO); break;
    case 'PERCENT': v = (total * BigInt(r.percentBp ?? 0) + 5000n) / 10000n; break;
    case 'FULL': v = total; break;
    case 'PER_ROOM': v = BigInt(r.amountMinor ?? '0'); break;
    case 'FIXED': v = share; break;                                                     // a booking-wide amount, shared between the rooms
    case 'SCHEDULE': v = share; break;                                                  // the first instalment is the guarantee: worked out on the whole stay, then shared
  }
  return maxOf(ZERO, minOf(v, total));
}
/**
 * A booking-wide amount shared by the rooms in proportion to their totals, never more than a room's own total. What rounding leaves goes one unit at a
 * time to the rooms with the largest remainders (the first on a tie) that have room for it, so the shares always add up to the amount (or to the stay).
 */
export function shareFixed(amount: bigint, totals: readonly bigint[]): bigint[] {
  const sum = totals.reduce((a, b) => a + b, ZERO);
  if (sum <= ZERO || amount <= ZERO) return totals.map(() => ZERO);
  const capped = minOf(amount, sum);
  const parts = totals.map((t) => (capped * t) / sum);
  let left = capped - parts.reduce((a, b) => a + b, ZERO);
  const order = totals.map((t, k) => ({ k, rem: (capped * t) % sum })).sort((a, b) => (a.rem === b.rem ? a.k - b.k : a.rem > b.rem ? -1 : 1));
  while (left > ZERO) for (const { k } of order) { if (left > ZERO && parts[k]! < totals[k]!) { parts[k] = parts[k]! + 1n; left -= 1n; } }
  return parts;
}

/** The instant a due rule points at. `late`: how long a guest booked after that point gets. */
export function dueAt(rule: DueRule, f: BookingFacts, lateHours: number): number {
  const freeEnd = freeCancelEndsMs(f) ?? f.firstCheckInMs;
  const floor = f.bookedAtMs + Math.max(1, lateHours) * HOUR;
  let at: number;
  if (rule.at === 'BOOKING') at = f.bookedAtMs + Math.max(1, rule.withinHours) * HOUR;   // counted from the booking itself, so no booking is late for it: kept as set (at least an hour)
  else {
    at = rule.at === 'FREE_CANCEL_END' ? freeEnd + (rule.withinHours ?? 0) * HOUR : f.firstCheckInMs - rule.days * 24 * HOUR;
    if (at < floor) at = floor;                                                        // past or close when booked: the guest gets a fair window
  }
  // never after the guest is due to arrive; a booking made after check-in time (tonight's, in the evening) cannot be due before it was made: it gets the fair window
  return Math.min(at, f.bookedAtMs < f.firstCheckInMs ? f.firstCheckInMs : floor);
}
/** From when the guest may be asked. A request before free cancellation ends is only for what the guest agreed to pay then. */
export function requestFrom(rule: DueRule, f: BookingFacts): number {
  if (rule.at === 'FREE_CANCEL_END') return Math.max(f.bookedAtMs, freeCancelEndsMs(f) ?? f.bookedAtMs);
  if (rule.at === 'BEFORE_ARRIVAL') return Math.max(f.bookedAtMs, f.firstCheckInMs - (rule.days + 2) * 24 * HOUR);     // two days' notice before the due date
  return f.bookedAtMs;
}

// ───────────── choosing the policy ─────────────
export interface Candidate { policy: PaymentPolicy; matched: boolean; failed: ConditionKey[]; specificity: number; amountMinor: bigint; dueAtMs: number }
export interface Resolution { winner: Candidate | null; candidates: Candidate[]; conflict: Candidate[] }

/** Policies that apply to this branch, the matched ones ranked by precedence. */
export function resolvePolicy(policies: readonly PaymentPolicy[], f: BookingFacts): Resolution {
  const own = policies.filter((p) => p.propertyId === null || p.propertyId === f.propertyId);
  const candidates = own.map((policy): Candidate => {
    const checks = checkConditions(policy.conditions, f);
    // company credit bills a company: a booking that names none cannot be held to it, so the next policy (or the rate plan's own advance) applies
    if (policy.requirement.method === 'CORPORATE_CREDIT' && !f.companyId) checks.push({ condition: 'companyIds', met: false });
    const amounts = amountsFor(policy.requirement, f);
    return { policy, matched: checks.every((c) => c.met), failed: checks.filter((c) => !c.met).map((c) => c.condition), specificity: specificity(policy),
      amountMinor: amounts.reduce((a, b) => a + b, ZERO), dueAtMs: dueAt(policy.requirement.due, f, policy.requirement.lateBookingHours ?? 2) };
  });
  const ranked = candidates.filter((c) => c.matched).sort(rank);
  const top = ranked[0] ?? null;
  const conflict = top ? ranked.filter((c) => c !== top && c.policy.priority === top.policy.priority && c.specificity === top.specificity) : [];
  return { winner: top, candidates: [...ranked, ...candidates.filter((c) => !c.matched)], conflict: conflict.length ? [top!, ...conflict] : [] };
}
function rank(a: Candidate, b: Candidate): number {
  return b.policy.priority - a.policy.priority || b.specificity - a.specificity || (a.amountMinor === b.amountMinor ? 0 : a.amountMinor > b.amountMinor ? -1 : 1)
    || a.dueAtMs - b.dueAtMs || (a.policy.publishedAt < b.policy.publishedAt ? 1 : a.policy.publishedAt > b.policy.publishedAt ? -1 : 0);
}
export function amountsFor(r: PolicyRequirement, f: BookingFacts): bigint[] {
  const totals = f.lines.map((l) => l.totalMinor);
  const whole = r.method === 'FIXED' ? BigInt(r.amountMinor ?? '0') : r.method === 'SCHEDULE' ? firstInstalment(r, totals.reduce((a, b) => a + b, ZERO)) : ZERO;
  const shares = whole > ZERO ? shareFixed(whole, totals) : f.lines.map(() => ZERO);
  return f.lines.map((l, k) => lineAmount(r, l, shares[k]!));
}
/** The first instalment of a schedule on the whole stay: the same amount the schedule's first stage asks for. */
function firstInstalment(r: PolicyRequirement, stayTotal: bigint): bigint {
  return (stayTotal * BigInt(r.stages?.[0]?.percentBp ?? 0) + 5000n) / 10000n;
}

// ───────────── the booking's terms ─────────────
/**
 * Everything the booking is held to: who pays whom, how much in advance and by when, cancellation and no-show limits, and why.
 * Stored with the booking and never recomputed from later policies (a modified booking re-applies these same terms to its new dates and price).
 */
export function decideTerms(i: { facts: BookingFacts; policies: readonly PaymentPolicy[]; channel: ChannelProfile | null; hold: boolean; confirmOnPayment?: boolean }): TermsSnapshot {
  const f = i.facts; const why: TermsSnapshot['explanation'] = [];
  const rateLines = f.lines.map((l) => l.rateDepositMinor);
  const res = resolvePolicy(i.policies, f);
  let basis: TermsSnapshot['basis'] = 'RATE_PLAN'; let method: GuaranteeMethod = 'NONE'; let perLine = rateLines; let due: number | null = null; let from: number | null = null;
  let stages: Array<{ amountMinor: bigint; dueAtMs: number }> = []; let policy: TermsSnapshot['policy'] = null;
  if (res.winner) {
    const p = res.winner.policy, r = p.requirement;
    basis = 'POLICY'; policy = { id: p.id, key: p.key, version: p.version, name: p.name }; method = r.method;
    perLine = amountsFor(r, f);
    why.push({ code: 'POLICY_APPLIED', params: { name: p.name, version: p.version, priority: p.priority } });
    if (p.conditions.riskLevels?.length && f.risk) why.push({ code: 'RISK_AT_BOOKING', params: { level: f.risk.level, score: f.risk.score } });
    if (res.conflict.length) why.push({ code: 'POLICY_TIE', params: { with: res.conflict.filter((c) => c !== res.winner).map((c) => c.policy.name).join(', ') } });
    if (CARD_METHODS.includes(r.method)) { perLine = f.lines.map(() => ZERO); why.push({ code: 'CARD_METHOD_NOT_APPROVED', params: { method: r.method } }); method = 'NONE'; }
    const total = perLine.reduce((a, b) => a + b, ZERO);
    if (total > ZERO) { due = dueAt(r.due, f, r.lateBookingHours ?? 2); from = requestFrom(r.due, f); }
    if (r.method === 'SCHEDULE' && r.stages?.length) {
      const stayTotal = f.lines.reduce((a, l) => a + l.totalMinor, ZERO);
      let given = ZERO;
      stages = r.stages.map((s, k) => {
        const last = k === r.stages!.length - 1;
        const amt = last && r.stages!.reduce((a, x) => a + x.percentBp, 0) >= 10000 ? stayTotal - given : (stayTotal * BigInt(s.percentBp) + 5000n) / 10000n;
        given += amt; return { amountMinor: amt, dueAtMs: dueAt(s.due, f, r.lateBookingHours ?? 2) };
      });
    }
  } else {
    if (rateLines.some((x) => x > ZERO)) {
      method = 'NIGHTS';
      why.push({ code: 'RATE_PLAN_DEPOSIT' });
      const hours = f.lines.map((l) => l.rateDueWithinHours).find((h) => h !== undefined && h !== null);
      due = hours ? f.bookedAtMs + hours * HOUR : null; from = f.bookedAtMs;
    } else why.push({ code: 'NO_DEPOSIT_RULE' });
  }
  // a company-credit policy that would have applied but for the company: say why it did not
  if (res.candidates.some((c) => c.policy.requirement.method === 'CORPORATE_CREDIT' && !f.companyId && c.failed.length === 1 && c.failed[0] === 'companyIds')) why.push({ code: 'CORPORATE_CREDIT_NEEDS_COMPANY' });

  // who collects. A company's booking is billed to the company unless a policy aimed at companies says otherwise; a walk-in pays at the desk.
  let responsibility: TermsSnapshot['responsibility'] = 'GUEST_PAYS_PROPERTY'; const restrictions: string[] = [];
  const ota = isOtaSource(f.source);
  const aimedAtCompanies = !!res.winner && (!!res.winner.policy.conditions.companyIds?.length || !!res.winner.policy.conditions.guestClasses?.includes('CORPORATE'));
  if (f.companyId && (method === 'CORPORATE_CREDIT' || !aimedAtCompanies)) { responsibility = 'COMPANY_BILLED'; why.push({ code: 'COMPANY_BILLED' }); }
  else if (f.channel === 'WALKIN') { responsibility = 'PAY_AT_CHECK_IN'; if (basis === 'POLICY') perLine = perLine.map(() => ZERO); why.push({ code: 'WALK_IN_PAYS_AT_CHECK_IN' }); }
  if (ota && i.channel) {
    // a virtual card is the guest's money too: the OTA charged the guest and pays the hotel with a card number, so the guest is never asked again
    if (i.channel.collection === 'OTA_COLLECTS' || i.channel.collection === 'VIRTUAL_CARD') { responsibility = 'OTA_COLLECTED'; perLine = perLine.map(() => ZERO); stages = []; if (i.channel.collection === 'OTA_COLLECTS') why.push({ code: 'OTA_COLLECTS', params: { source: f.source } }); }
    else if (i.channel.offPlatformRequests !== 'ALLOWED') { restrictions.push('NO_OFF_PLATFORM_REQUESTS'); responsibility = 'PAY_AT_PROPERTY'; why.push({ code: i.channel.offPlatformRequests === 'NOT_ALLOWED' ? 'OTA_FORBIDS_REQUESTS' : 'OTA_TERMS_UNCONFIRMED', params: { source: f.source } }); }
    if (i.channel.collection === 'VIRTUAL_CARD') { restrictions.push('VIRTUAL_CARD_CHARGED_OUTSIDE'); why.push({ code: 'VIRTUAL_CARD_OUTSIDE', params: { source: f.source } }); }
  } else if (ota) {
    // the branch has not saved its terms with this OTA: nobody has checked that its contract allows asking its guests, so they are not asked directly
    restrictions.push('NO_OFF_PLATFORM_REQUESTS'); if (responsibility === 'GUEST_PAYS_PROPERTY') responsibility = 'PAY_AT_PROPERTY';
    why.push({ code: 'OTA_PROFILE_MISSING', params: { source: f.source } });
  }
  // A flexible OTA booking: nothing is asked before its free cancellation ends, whatever a policy says (only the terms the guest saw at the OTA bind them).
  // Recorded here once Revenue Protect governs the booking (a policy, or a profile for the OTA). The API also works it out from the booking as it is now before any request
  // (TermsService.askState), so a booking made before the OTA's terms were saved waits too.
  if (ota && (basis === 'POLICY' || i.channel) && refundability(f) === 'FLEXIBLE' && from !== null && perLine.some((x) => x > ZERO)) {
    const end = freeCancelEndsMs(f);
    if (end !== null && end > from) { from = end; if (due !== null && due < end) due = Math.min(Math.max(end + HOUR, due), f.firstCheckInMs); restrictions.push('NOT_BEFORE_FREE_CANCEL_END'); why.push({ code: 'FLEXIBLE_OTA_WAITS', params: { until: iso(end) } }); }
  }

  const required = perLine.reduce((a, b) => a + b, ZERO);
  if (required === ZERO) { due = null; from = null; }
  if (required === ZERO || responsibility === 'COMPANY_BILLED') stages = [];           // nothing is asked of the guest (the company is billed): no instalments either
  else if (stages.length && from !== null) stages = stages.map((s, k) => ({ ...s, dueAtMs: k === 0 && due !== null ? due : Math.max(s.dueAtMs, due ?? s.dueAtMs) }));   // the first is the advance; none falls due before it
  const guarantee: TermsSnapshot['guarantee'] = responsibility === 'OTA_COLLECTED' ? 'OTA_PREPAID' : responsibility === 'COMPANY_BILLED' ? 'COMPANY' : 'NONE';
  const needsGuarantee = !i.hold && required > ZERO && responsibility !== 'COMPANY_BILLED' && responsibility !== 'PAY_AT_CHECK_IN' && responsibility !== 'OTA_COLLECTED';
  if (i.hold && i.confirmOnPayment) why.push({ code: 'HOLD_CONFIRMS_ON_PAYMENT' });
  const maxNoShow = f.lines.reduce((a, l) => a + l.noShowFeeMinor, ZERO);
  const freeEnd = freeCancelEndsMs(f);
  return {
    basis, policy, method, responsibility, guarantee, needsGuarantee, currency: f.currency,
    requiredMinor: required.toString(), perLineMinor: perLine.map(String),
    dueAt: iso(due), requestFrom: iso(from), stages: stages.map((s) => ({ amountMinor: s.amountMinor.toString(), dueAt: iso(s.dueAtMs)! })),
    refundability: refundability(f), freeCancelUntil: iso(freeEnd), maxNoShowFeeMinor: maxNoShow.toString(),
    channel: { source: f.source, collection: i.channel?.collection ?? null, offPlatformRequests: i.channel?.offPlatformRequests ?? null, restrictions },
    explanation: why, evaluatedAt: new Date(f.bookedAtMs).toISOString(), ...(f.risk ? { risk: f.risk } : {}),
  };
}

/**
 * A modified booking keeps the terms it was made under: the same method re-applied to its new rooms and prices. Never a policy published since.
 * Returns the new advance per room, or null where the terms were the rate plan's own (the rate engine then works it out as before).
 */
export function reapplyTerms(t: Pick<TermsSnapshot, 'basis' | 'method' | 'responsibility'> & { requirement?: PolicyRequirement | null }, f: BookingFacts): bigint[] | null {
  if (t.basis !== 'POLICY' || !t.requirement) return null;
  if (t.responsibility === 'OTA_COLLECTED' || t.responsibility === 'PAY_AT_CHECK_IN') return f.lines.map(() => ZERO);
  if (CARD_METHODS.includes(t.requirement.method)) return f.lines.map(() => ZERO);
  return amountsFor(t.requirement, f);
}

// ───────────── checking a policy before it is saved ─────────────
export interface PolicyProblem { field: string; code: string; message: string }
/** What is wrong with a policy as written. `approved`: the card capabilities a gateway at the branch is approved for (none, today). */
export function validatePolicy(p: Pick<PaymentPolicy, 'conditions' | 'requirement'>, approved: readonly GuaranteeMethod[] = []): PolicyProblem[] {
  const out: PolicyProblem[] = []; const r = p.requirement, c = p.conditions;
  const add = (field: string, code: string, message: string) => out.push({ field, code, message });
  if (CARD_METHODS.includes(r.method) && !approved.includes(r.method)) add('requirement.method', 'CAPABILITY_NOT_APPROVED', 'No payment provider at this branch is approved for card guarantees or pre-authorisations. This stays off until the provider and the merchant agreement allow it.');
  if (r.method === 'NIGHTS' && !(r.nights && r.nights >= 1 && r.nights <= 30)) add('requirement.nights', 'INVALID', 'Give the number of nights, 1 to 30');
  if (r.method === 'PERCENT' && !(r.percentBp && r.percentBp > 0 && r.percentBp <= 10000)) add('requirement.percentBp', 'INVALID', 'Give a percentage above 0 and up to 100');
  if ((r.method === 'FIXED' || r.method === 'PER_ROOM') && !(r.amountMinor && /^\d+$/.test(r.amountMinor) && BigInt(r.amountMinor) > ZERO)) add('requirement.amountMinor', 'INVALID', 'Give an amount above zero');
  if (r.method === 'SCHEDULE') {
    const s = r.stages ?? [];
    if (s.length < 2 || s.length > 6) add('requirement.stages', 'INVALID', 'A schedule has 2 to 6 instalments');
    const sum = s.reduce((a, x) => a + x.percentBp, 0);
    if (s.some((x) => x.percentBp <= 0) || sum > 10000) add('requirement.stages', 'INVALID', 'Each instalment is above 0%, and together they are at most 100%');
  }
  if (r.due.at === 'BOOKING' && !(r.due.withinHours >= 0 && r.due.withinHours <= 720)) add('requirement.due', 'INVALID', 'Due within 0 to 720 hours of booking');
  if (r.due.at === 'BEFORE_ARRIVAL' && !(r.due.days >= 0 && r.due.days <= 365)) add('requirement.due', 'INVALID', 'Due 0 to 365 days before arrival');
  if (c.minNights !== undefined && c.maxNights !== undefined && c.minNights > c.maxNights) add('conditions.maxNights', 'INVALID', 'The most nights is below the fewest');
  if (c.minRooms !== undefined && c.maxRooms !== undefined && c.minRooms > c.maxRooms) add('conditions.maxRooms', 'INVALID', 'The most rooms is below the fewest');
  if (c.minLeadDays !== undefined && c.maxLeadDays !== undefined && c.minLeadDays > c.maxLeadDays) add('conditions.maxLeadDays', 'INVALID', 'The longest lead time is below the shortest');
  if (c.minValueMinor !== undefined && c.maxValueMinor !== undefined && BigInt(c.minValueMinor) > BigInt(c.maxValueMinor)) add('conditions.maxValueMinor', 'INVALID', 'The highest value is below the lowest');
  if (c.arrivalFrom && c.arrivalTo && c.arrivalFrom > c.arrivalTo) add('conditions.arrivalTo', 'INVALID', 'The window ends before it starts');
  return out;
}

/** Published policies that would tie with this one (same priority, same specificity, overlapping branch), for a warning before it is published. */
export function overlapping(p: Pick<PaymentPolicy, 'key' | 'priority' | 'conditions' | 'propertyId'>, published: readonly PaymentPolicy[]): PaymentPolicy[] {
  return published.filter((o) => o.key !== p.key && o.priority === p.priority && specificity(o) === specificity(p) && (o.propertyId === null || p.propertyId === null || o.propertyId === p.propertyId) && mayOverlap(o.conditions, p.conditions));
}
function mayOverlap(a: PolicyConditions, b: PolicyConditions): boolean {
  const lists: Array<'sources' | 'roomTypeIds' | 'ratePlanIds' | 'companyIds' | 'guestClasses' | 'riskLevels'> = ['sources', 'roomTypeIds', 'ratePlanIds', 'companyIds', 'guestClasses', 'riskLevels'];
  for (const k of lists) { const x = a[k] as string[] | undefined, y = b[k] as string[] | undefined; if (x?.length && y?.length && !x.some((v) => y.includes(v))) return false; }
  if (a.refundability && b.refundability && a.refundability !== b.refundability) return false;
  const apart = (lo1?: number, hi1?: number, lo2?: number, hi2?: number) => (hi1 !== undefined && lo2 !== undefined && hi1 < lo2) || (hi2 !== undefined && lo1 !== undefined && hi2 < lo1);
  if (apart(a.minNights, a.maxNights, b.minNights, b.maxNights) || apart(a.minRooms, a.maxRooms, b.minRooms, b.maxRooms) || apart(a.minLeadDays, a.maxLeadDays, b.minLeadDays, b.maxLeadDays)) return false;
  if ((a.arrivalTo && b.arrivalFrom && a.arrivalTo < b.arrivalFrom) || (b.arrivalTo && a.arrivalFrom && b.arrivalTo < a.arrivalFrom)) return false;
  return true;
}
