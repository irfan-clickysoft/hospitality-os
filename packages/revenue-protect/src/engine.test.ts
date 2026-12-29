import { describe, expect, it } from 'vitest';
import { amountsFor, assess, checkStep, afterStep, CASE_STEPS, decideTerms, dueSteps, DEFAULT_RISK, DEFAULT_WORKFLOWS, followUpSettings, nextStep, overlapping, reapplyTerms, refundability, resolvePolicy,
  reviewNoShow, scoreRisk, bookingRisk, leadBand, noShowRate, segmentOf, shareFixed, validatePolicy, validateSteps, approvedCardMethods, isOtaSource, RISK_FACTORS, type AssuranceInput, type BookingFacts, type ChannelProfile, type PaymentPolicy, type RiskInput } from './index.js';

const H = 3_600_000;
const NOW = Date.parse('2026-12-01T06:00:00Z');                       // 11:00 in Karachi
const CHECKIN = Date.parse('2026-12-10T09:00:00Z');                   // 14:00 on 10 Dec in Karachi
const R = (n: number) => BigInt(n) * 100n;
function facts(o: Partial<BookingFacts> = {}, lines?: Array<Partial<BookingFacts['lines'][number]>>): BookingFacts {
  const base = { roomTypeId: 'std', ratePlanId: 'bar', arrival: '2026-12-10', departure: '2026-12-13', nights: [R(12000), R(12000), R(14000)], totalMinor: R(38000), rateDepositMinor: R(12000), rateDueWithinHours: 24,
    cancellation: { freeUntilHoursBefore: 72, feeType: 'NIGHTS' as const, feeValue: 1 }, noShowFeeMinor: R(12000), checkInMs: CHECKIN };
  return { propertyId: 'p1', source: 'PHONE', channel: 'PHONE', companyId: null, guestClasses: ['NEW'], currency: 'PKR', bookedOn: '2026-12-01', bookedAtMs: NOW, arrival: '2026-12-10', firstCheckInMs: CHECKIN, leadDays: 9,
    lines: (lines ?? [{}]).map((l) => ({ ...base, ...l })), ...o };
}
let n = 0;
function policy(o: Partial<PaymentPolicy> & Pick<PaymentPolicy, 'requirement'>): PaymentPolicy {
  n++; return { id: `id${n}`, key: `k${n}`, version: 1, propertyId: null, name: `P${n}`, priority: 0, conditions: {}, publishedAt: `2026-11-0${(n % 9) + 1}T00:00:00Z`, ...o };
}
const ota = (o: Partial<ChannelProfile> = {}): ChannelProfile => ({ source: 'OTA_BOOKING_COM', collection: 'PROPERTY_COLLECTS', offPlatformRequests: 'ALLOWED', cardReplacementHours: 24, noShowReportHours: 48, cancellationNeedsConfirmation: true, ...o });

describe('amounts', () => {
  it('works out each method per room, never above the room', () => {
    const f = facts({}, [{}, { nights: [R(10000)], totalMinor: R(10000) }]);
    const a = (r: PaymentPolicy['requirement']) => amountsFor(r, f);
    const due = { at: 'BOOKING' as const, withinHours: 24 };
    expect(a({ method: 'FIRST_NIGHT', due })).toEqual([R(12000), R(10000)]);
    expect(a({ method: 'NIGHTS', nights: 2, due })).toEqual([R(24000), R(10000)]);
    expect(a({ method: 'PERCENT', percentBp: 2500, due })).toEqual([R(9500), R(2500)]);
    expect(a({ method: 'FULL', due })).toEqual([R(38000), R(10000)]);
    expect(a({ method: 'PER_ROOM', amountMinor: R(15000).toString(), due })).toEqual([R(15000), R(10000)]);
    expect(a({ method: 'NONE', due })).toEqual([0n, 0n]);
    expect(a({ method: 'CARD_GUARANTEE', due })).toEqual([0n, 0n]);
    const fixed = a({ method: 'FIXED', amountMinor: R(9600).toString(), due });
    expect(fixed[0]! + fixed[1]!).toBe(R(9600));
  });
  it('shares a fixed amount by the rooms\' value, the remainder on the first room', () => {
    expect(shareFixed(100n, [300n, 300n, 300n])).toEqual([34n, 33n, 33n]);
    expect(shareFixed(100n, [1n, 1n, 1n])).toEqual([1n, 1n, 1n]);                 // never more than the stay
    expect(shareFixed(500n, [100n, 100n])).toEqual([100n, 100n]);
    expect(shareFixed(10n, [0n, 0n])).toEqual([0n, 0n]);
  });
});

describe('choosing the policy', () => {
  it('higher priority wins, then the more specific one, then a branch\'s own', () => {
    const wide = policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } } });
    const phone = policy({ conditions: { sources: ['PHONE'] }, requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 12 } } });
    const branch = policy({ propertyId: 'p1', conditions: { sources: ['PHONE'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 12 } } });
    const urgent = policy({ priority: 10, requirement: { method: 'NONE', due: { at: 'BOOKING', withinHours: 1 } } });
    expect(resolvePolicy([wide, phone], facts()).winner!.policy).toBe(phone);
    expect(resolvePolicy([wide, phone, branch], facts()).winner!.policy).toBe(branch);
    expect(resolvePolicy([wide, phone, branch, urgent], facts()).winner!.policy).toBe(urgent);
  });
  it('another branch\'s policy never applies, and unmet conditions are named', () => {
    const other = policy({ propertyId: 'p2', requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const long = policy({ conditions: { minNights: 7, sources: ['PHONE'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const r = resolvePolicy([other, long], facts());
    expect(r.winner).toBeNull();
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0]!.failed).toEqual(['minNights']);
  });
  it('a full tie is a conflict, settled by the stricter amount and reported', () => {
    const a = policy({ conditions: { sources: ['PHONE'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } } });
    const b = policy({ conditions: { maxNights: 5 }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 24 } } });
    const r = resolvePolicy([a, b], facts());
    expect(r.winner!.policy).toBe(b);
    expect(r.conflict.map((c) => c.policy)).toEqual([b, a]);
    const t = decideTerms({ facts: facts(), policies: [a, b], channel: null, hold: false });
    expect(t.explanation.map((e) => e.code)).toContain('POLICY_TIE');
  });
  it('matches every kind of condition', () => {
    const f = facts({ leadDays: 0, arrival: '2026-12-24', guestClasses: ['RETURNING', 'VIP'] }, [{}, {}]);
    const c = (conditions: PaymentPolicy['conditions']) => resolvePolicy([policy({ conditions, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } })], f).winner !== null;
    expect(c({ maxLeadDays: 0 })).toBe(true); expect(c({ minLeadDays: 1 })).toBe(false);
    expect(c({ arrivalFrom: '2026-12-20', arrivalTo: '2026-12-31' })).toBe(true); expect(c({ arrivalFrom: '2027-01-01' })).toBe(false);
    expect(c({ minRooms: 2 })).toBe(true); expect(c({ maxRooms: 1 })).toBe(false);
    expect(c({ minValueMinor: R(70000).toString() })).toBe(true); expect(c({ minValueMinor: R(80000).toString() })).toBe(false);
    expect(c({ guestClasses: ['VIP'] })).toBe(true); expect(c({ guestClasses: ['PRIOR_NO_SHOW'] })).toBe(false);
    expect(c({ refundability: 'FLEXIBLE' })).toBe(true); expect(c({ refundability: 'NON_REFUNDABLE' })).toBe(false);
    expect(c({ roomTypeIds: ['std'], ratePlanIds: ['bar'] })).toBe(true); expect(c({ companyIds: ['c1'] })).toBe(false);
  });
});

describe('the booking\'s terms', () => {
  it('without any policy, behave exactly as the rate plan\'s deposit rule did', () => {
    const t = decideTerms({ facts: facts(), policies: [], channel: null, hold: false });
    expect(t.basis).toBe('RATE_PLAN'); expect(t.requiredMinor).toBe(R(12000).toString()); expect(t.needsGuarantee).toBe(true);
    expect(t.dueAt).toBe(new Date(NOW + 24 * H).toISOString());
    const hold = decideTerms({ facts: facts(), policies: [], channel: null, hold: true });
    expect(hold.needsGuarantee).toBe(false);
    const company = decideTerms({ facts: facts({ companyId: 'c1' }), policies: [], channel: null, hold: false });
    expect(company.guarantee).toBe('COMPANY'); expect(company.needsGuarantee).toBe(false); expect(company.requiredMinor).toBe(R(12000).toString());
    const walkin = decideTerms({ facts: facts({ channel: 'WALKIN', source: 'WALK_IN' }), policies: [], channel: null, hold: false });
    expect(walkin.needsGuarantee).toBe(false); expect(walkin.perLineMinor).toEqual([R(12000).toString()]);
  });
  it('never asks a guest for money the OTA collects', () => {
    const p = policy({ requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const t = decideTerms({ facts: facts({ source: 'OTA_AGODA', channel: 'OTA' }), policies: [p], channel: ota({ source: 'OTA_AGODA', collection: 'OTA_COLLECTS' }), hold: false });
    expect(t.responsibility).toBe('OTA_COLLECTED'); expect(t.requiredMinor).toBe('0'); expect(t.guarantee).toBe('OTA_PREPAID'); expect(t.needsGuarantee).toBe(false);
    // a virtual card is the guest's money already taken by the OTA: nothing is asked, even where its terms allow asking, with or without a policy
    for (const policies of [[p], []]) {
      const v = decideTerms({ facts: facts({ source: 'OTA_AGODA', channel: 'OTA' }), policies, channel: ota({ source: 'OTA_AGODA', collection: 'VIRTUAL_CARD', offPlatformRequests: 'ALLOWED' }), hold: false });
      expect(v.responsibility).toBe('OTA_COLLECTED'); expect(v.requiredMinor).toBe('0'); expect(v.needsGuarantee).toBe(false); expect(v.requestFrom).toBeNull();
      expect(v.channel.restrictions).toContain('VIRTUAL_CARD_CHARGED_OUTSIDE');
    }
  });
  it('a flexible OTA booking is never asked to pay before its free cancellation ends', () => {
    const p = policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 2 } } });
    const t = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }), policies: [p], channel: ota(), hold: false });
    const freeEnd = CHECKIN - 72 * H;
    expect(t.requestFrom).toBe(new Date(freeEnd).toISOString());
    expect(Date.parse(t.dueAt!)).toBeGreaterThan(freeEnd);
    expect(t.channel.restrictions).toContain('NOT_BEFORE_FREE_CANCEL_END');
    const nonRef = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }, [{ cancellation: { freeUntilHoursBefore: 720, feeType: 'PERCENT', feeValue: 10000 } }]), policies: [p], channel: ota(), hold: false });
    expect(nonRef.refundability).toBe('NON_REFUNDABLE'); expect(nonRef.requestFrom).toBe(new Date(NOW).toISOString());
    // a rule of 0 hours is free until check-in time, as billing charges it: such an OTA booking waits until then
    const untilArrival = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }, [{ cancellation: { freeUntilHoursBefore: 0, feeType: 'PERCENT', feeValue: 10000 } }]), policies: [p], channel: ota(), hold: false });
    expect(untilArrival.refundability).toBe('FLEXIBLE'); expect(untilArrival.requestFrom).toBe(new Date(CHECKIN).toISOString()); expect(untilArrival.channel.restrictions).toContain('NOT_BEFORE_FREE_CANCEL_END');
  });
  it('an OTA whose terms forbid payment links, or that nobody has confirmed, gets no link', () => {
    const p = policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 2 } } });
    for (const off of ['NOT_ALLOWED', 'UNCONFIRMED'] as const) {
      const t = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }, [{ cancellation: null }]), policies: [p], channel: ota({ offPlatformRequests: off }), hold: false });
      expect(t.channel.restrictions).toContain('NO_OFF_PLATFORM_REQUESTS'); expect(t.responsibility).toBe('PAY_AT_PROPERTY');
    }
  });
  it('an OTA whose terms the branch has not saved: the same advance, but its guest is not asked directly (paid at the hotel)', () => {
    const t = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }), policies: [], channel: null, hold: false });
    const direct = decideTerms({ facts: facts(), policies: [], channel: null, hold: false });
    expect(t.requiredMinor).toBe(direct.requiredMinor); expect(BigInt(t.requiredMinor)).toBeGreaterThan(0n);
    expect(t).toMatchObject({ responsibility: 'PAY_AT_PROPERTY', channel: { collection: null, restrictions: ['NO_OFF_PLATFORM_REQUESTS'] } });
    expect(t.explanation.map((e) => e.code)).toContain('OTA_PROFILE_MISSING');
    expect(direct.responsibility).toBe('GUEST_PAYS_PROPERTY');
    expect([isOtaSource('OTA_AGODA'), isOtaSource('WEBSITE'), isOtaSource('PHONE')]).toEqual([true, false, false]);
  });
  it('card guarantees stay off: nothing is asked in their name', () => {
    const p = policy({ requirement: { method: 'CARD_GUARANTEE', due: { at: 'BOOKING', withinHours: 1 } } });
    const t = decideTerms({ facts: facts(), policies: [p], channel: null, hold: false });
    expect(t.requiredMinor).toBe('0'); expect(t.explanation.map((e) => e.code)).toContain('CARD_METHOD_NOT_APPROVED');
    expect(approvedCardMethods(['PAYFAST', 'SAFEPAY'])).toEqual([]);
  });
  it('a company booking is billed to the company unless a policy is aimed at companies', () => {
    const all = policy({ requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    expect(decideTerms({ facts: facts({ companyId: 'c1' }), policies: [all], channel: null, hold: false }).responsibility).toBe('COMPANY_BILLED');
    const aimed = policy({ conditions: { companyIds: ['c1'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 1 } } });
    const t = decideTerms({ facts: facts({ companyId: 'c1' }), policies: [aimed], channel: null, hold: false });
    expect(t.responsibility).toBe('GUEST_PAYS_PROPERTY'); expect(t.needsGuarantee).toBe(true);
  });
  it('a late booking gets a fair window, and nothing is due after arrival', () => {
    const p = policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BEFORE_ARRIVAL', days: 14 }, lateBookingHours: 3 } });
    const t = decideTerms({ facts: facts(), policies: [p], channel: null, hold: false });
    expect(t.dueAt).toBe(new Date(NOW + 3 * H).toISOString());
    const soon = facts({ firstCheckInMs: NOW + H }, [{ checkInMs: NOW + H }]);
    expect(Date.parse(decideTerms({ facts: soon, policies: [p], channel: null, hold: false }).dueAt!)).toBe(NOW + H);
    // booked after check-in time for tonight: due the fair window after booking, whatever the rule, never before it was made
    const tonight = facts({ firstCheckInMs: NOW - 6 * H }, [{ checkInMs: NOW - 6 * H }]);
    for (const due of [{ at: 'BOOKING', withinHours: 24 }, { at: 'BEFORE_ARRIVAL', days: 1 }, { at: 'FREE_CANCEL_END' }] as const) {
      const t2 = decideTerms({ facts: tonight, policies: [policy({ requirement: { method: 'FIRST_NIGHT', due, lateBookingHours: 3 } })], channel: null, hold: false });
      expect(Date.parse(t2.dueAt!), due.at).toBe(NOW + 3 * H);
      expect(Date.parse(t2.requestFrom!)).toBeLessThan(Date.parse(t2.dueAt!));                                    // asked before it is due
    }
  });
  it('a staged schedule: the first instalment guarantees, the last makes up the stay', () => {
    const p = policy({ requirement: { method: 'SCHEDULE', stages: [{ percentBp: 3000, due: { at: 'BOOKING', withinHours: 24 } }, { percentBp: 7000, due: { at: 'BEFORE_ARRIVAL', days: 2 } }], due: { at: 'BOOKING', withinHours: 24 } } });
    const t = decideTerms({ facts: facts(), policies: [p], channel: null, hold: false });
    expect(t.requiredMinor).toBe(R(11400).toString());
    expect(t.stages.map((s) => s.amountMinor)).toEqual([R(11400).toString(), R(26600).toString()]);
  });
  it('a modified booking re-applies its own terms, not a policy published since', () => {
    const p = policy({ requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 24 } } });
    const longer = facts({}, [{ nights: [R(12000), R(12000), R(14000), R(14000)], totalMinor: R(52000) }]);
    expect(reapplyTerms({ basis: 'POLICY', method: 'PERCENT', responsibility: 'GUEST_PAYS_PROPERTY', requirement: p.requirement }, longer)).toEqual([R(26000)]);
    expect(reapplyTerms({ basis: 'RATE_PLAN', method: 'NIGHTS', responsibility: 'GUEST_PAYS_PROPERTY', requirement: null }, longer)).toBeNull();
    expect(reapplyTerms({ basis: 'POLICY', method: 'FULL', responsibility: 'OTA_COLLECTED', requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } }, longer)).toEqual([0n]);
  });
  it('refundability follows the rooms\' own cancellation rules, as billing charges them (the API test checks billing itself)', () => {
    expect(refundability(facts())).toBe('FLEXIBLE');
    // non-refundable: free cancellation had already ended when the booking was made (30 days' notice, booked 9 days ahead)
    expect(refundability(facts({}, [{ cancellation: { freeUntilHoursBefore: 720, feeType: 'PERCENT', feeValue: 10000 } }]))).toBe('NON_REFUNDABLE');
    // 0 hours is free until check-in time: flexible
    const zero = { freeUntilHoursBefore: 0, feeType: 'PERCENT' as const, feeValue: 10000 };
    expect(refundability(facts({}, [{ cancellation: zero }]))).toBe('FLEXIBLE');
    // booked after check-in time on the day of arrival under the same rule: already charged, so non-refundable
    expect(refundability(facts({ bookedAtMs: CHECKIN + H }, [{ cancellation: zero }]))).toBe('NON_REFUNDABLE');
    // every room counts: one room still free makes the booking flexible
    expect(refundability(facts({}, [{ cancellation: { freeUntilHoursBefore: 720, feeType: 'NIGHTS', feeValue: 1 } }, {}]))).toBe('FLEXIBLE');
  });
});

describe('checking a policy', () => {
  it('refuses card methods no gateway is approved for, and nonsense amounts and windows', () => {
    expect(validatePolicy({ conditions: {}, requirement: { method: 'CARD_PREAUTH', due: { at: 'BOOKING', withinHours: 1 } } }).map((p) => p.code)).toEqual(['CAPABILITY_NOT_APPROVED']);
    expect(validatePolicy({ conditions: { minNights: 5, maxNights: 2 }, requirement: { method: 'PERCENT', percentBp: 0, due: { at: 'BOOKING', withinHours: 1 } } })).toHaveLength(2);
    expect(validatePolicy({ conditions: {}, requirement: { method: 'SCHEDULE', stages: [{ percentBp: 8000, due: { at: 'BOOKING', withinHours: 1 } }, { percentBp: 4000, due: { at: 'BEFORE_ARRIVAL', days: 1 } }], due: { at: 'BOOKING', withinHours: 1 } } })).toHaveLength(1);
    expect(validatePolicy({ conditions: { sources: ['PHONE'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } } })).toEqual([]);
  });
  it('warns of published policies that would tie', () => {
    const a = policy({ conditions: { sources: ['PHONE'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const b = policy({ conditions: { sources: ['WEBSITE'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const c = policy({ conditions: { minNights: 3 }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 1 } } });
    const mine = { key: 'new', priority: 0, propertyId: null, conditions: { sources: ['PHONE' as const] } };
    expect(overlapping(mine, [a, b, c])).toEqual([a, c]);
  });
});

describe('payment assurance', () => {
  const base: AssuranceInput = { bookingStatus: 'CONFIRMED', responsibility: 'GUEST_PAYS_PROPERTY', guaranteeType: 'NONE', requiredMinor: R(12000), paidMinor: 0n, owedMinor: R(38000), deadlineMs: NOW + 24 * H, requestFromMs: NOW,
    request: null, refundPending: false, refundedMinor: 0n, disputeOpen: false, exception: false, nowMs: NOW };
  const s = (o: Partial<AssuranceInput>) => assess({ ...base, ...o }).status;
  it('follows the money, separately from the booking', () => {
    expect(s({})).toBe('DEPOSIT_PENDING');
    expect(s({ requestFromMs: NOW + H })).toBe('SCHEDULED');
    expect(s({ request: { status: 'OPEN', toldAt: NOW, startedAt: null, lastResult: null, underReview: false } })).toBe('LINK_SENT');
    expect(s({ request: { status: 'OPEN', toldAt: NOW, startedAt: NOW - 60_000, lastResult: null, underReview: false } })).toBe('PAYMENT_IN_PROGRESS');
    expect(s({ request: { status: 'OPEN', toldAt: NOW, startedAt: NOW - 60_000, lastResult: 'FAILED', underReview: false } })).toBe('PAYMENT_FAILED');
    expect(s({ paidMinor: R(5000) })).toBe('PARTIALLY_PAID');
    expect(s({ paidMinor: R(12000) })).toBe('SECURED');
    expect(s({ paidMinor: R(38000), owedMinor: 0n })).toBe('FULLY_PAID');
    expect(s({ deadlineMs: NOW - 1 })).toBe('OVERDUE');
    expect(s({ requiredMinor: 0n })).toBe('NOT_REQUIRED');
    expect(s({ responsibility: 'OTA_COLLECTED' })).toBe('OTA_COLLECTED');
    expect(s({ guaranteeType: 'COMPANY' })).toBe('CORPORATE_CREDIT');
    expect(s({ exception: true })).toBe('EXCEPTION_APPROVED');
    expect(s({ request: { status: 'OPEN', toldAt: NOW, startedAt: NOW, lastResult: 'PAID', underReview: true } })).toBe('UNDER_REVIEW');
    expect(s({ disputeOpen: true, paidMinor: R(12000) })).toBe('DISPUTED');
    expect(s({ refundPending: true })).toBe('REFUND_PENDING');
    expect(s({ bookingStatus: 'CANCELLED', refundedMinor: R(12000) })).toBe('REFUNDED');
  });
  it('an overdue advance does not change a confirmed booking: it only says money is outstanding', () => {
    const a = assess({ ...base, deadlineMs: NOW - 1 });
    expect(a.status).toBe('OVERDUE'); expect(a.outstandingMinor).toBe(R(12000)); expect(a.tone).toBe('danger');
  });
});

describe('risk', () => {
  const base: RiskInput = { assurance: 'DEPOSIT_PENDING', hoursToArrival: 200, nights: 3, rooms: 1, valueMinor: R(38000), failedAttempts: 0, unansweredHours: null, noAnswerCalls: 0, wrongContact: false, overlapping: 0, priorNoShows: 0,
    cancellationRequested: false, arrivalConfirmed: false, lateArrivalConfirmed: false, paymentPromised: false };
  it('scores with reasons, and levels by the thresholds', () => {
    expect(scoreRisk(base)).toEqual({ level: 'LOW', score: 0, factors: [] });
    const r = scoreRisk({ ...base, assurance: 'OVERDUE', hoursToArrival: 5, failedAttempts: 2 });
    expect(r.factors.map((f) => f.factor)).toEqual(['PAYMENT_OVERDUE', 'PAYMENT_FAILED_REPEATEDLY', 'ARRIVING_SOON_UNSECURED']);
    expect(r).toMatchObject({ level: 'CRITICAL', score: 85 });
    expect(scoreRisk({ ...base, priorNoShows: 1, overlapping: 1 }).level).toBe('HIGH');
  });
  it('a verified advance and a confirmed arrival lower it; it never goes below zero', () => {
    expect(scoreRisk({ ...base, assurance: 'SECURED', priorNoShows: 1 }).score).toBe(0);
    expect(scoreRisk({ ...base, assurance: 'OVERDUE', arrivalConfirmed: true }).score).toBe(25);
  });
  it('cannot see who the guest is', () => {
    const keys = Object.keys(base);
    for (const k of ['nationality', 'residency', 'country', 'name', 'gender', 'age', 'religion']) expect(keys).not.toContain(k);
    expect(RISK_FACTORS.every((f) => DEFAULT_RISK.weights[f] !== undefined)).toBe(true);
  });
  it('a source or lead time with many no-shows at the branch counts, but only on a big enough sample', () => {
    expect(noShowRate({ noShows: 5, total: 19 })).toBeNull();                              // below the default sample of 20
    expect(noShowRate({ noShows: 5, total: 20 })).toBe(25);
    const r = scoreRisk({ ...base, source: 'OTA_AGODA', sourceHistory: { noShows: 6, total: 30 }, leadDays: 45, leadHistory: { noShows: 4, total: 25 } });
    expect(r.factors).toEqual([
      { factor: 'NO_SHOW_PRONE_SOURCE', points: 15, params: { source: 'OTA_AGODA', rate: 20, of: 30 } },
      { factor: 'NO_SHOW_PRONE_LEAD_TIME', points: 10, params: { band: 'D31_90', rate: 16, of: 25 } },
    ]);
    expect(r).toMatchObject({ level: 'MEDIUM', score: 25 });
    expect(scoreRisk({ ...base, source: 'PHONE', sourceHistory: { noShows: 2, total: 40 } }).factors).toEqual([]);          // 5%: below 15%
    expect(scoreRisk({ ...base, source: 'PHONE', sourceHistory: { noShows: 2, total: 8 } }, { ...DEFAULT_RISK, minSample: 5 }).factors[0]).toMatchObject({ factor: 'NO_SHOW_PRONE_SOURCE', params: { rate: 25 } });
  });
  it('lead time falls in bands', () => {
    expect([0, 1, 2, 7, 8, 30, 31, 90, 91, 400].map(leadBand)).toEqual(['D0_1', 'D0_1', 'D2_7', 'D2_7', 'D8_30', 'D8_30', 'D31_90', 'D31_90', 'D91_PLUS', 'D91_PLUS']);
  });
  it('a returning guest lowers it, unless they have a no-show here', () => {
    expect(scoreRisk({ ...base, overlapping: 1, priorStays: 2 }).factors).toEqual([{ factor: 'OVERLAPPING_BOOKINGS', points: 25 }, { factor: 'RETURNING_GUEST', points: -10, params: { stays: 2 } }]);
    expect(scoreRisk({ ...base, priorNoShows: 1, priorStays: 3 }).factors.map((f) => f.factor)).toEqual(['PRIOR_NO_SHOW']);
  });
  it('at booking it sees only the guest\'s record, overlaps and the branch\'s own rates, never the money', () => {
    const b = { priorNoShows: 1, priorStays: 0, overlapping: 0, source: 'OTA_AGODA', sourceHistory: { noShows: 9, total: 30 }, leadDays: 3, leadHistory: null };
    expect(bookingRisk(b)).toMatchObject({ level: 'MEDIUM', score: 40 });
    expect(bookingRisk({ ...b, overlapping: 1 })).toMatchObject({ level: 'HIGH', score: 65 });
    expect(bookingRisk({ ...b, priorNoShows: 0, sourceHistory: null, priorStays: 4 })).toEqual({ level: 'LOW', score: 0, factors: [{ factor: 'RETURNING_GUEST', points: -10, params: { stays: 4 } }] });
  });
});

describe('risk in the terms', () => {
  const due = { at: 'BOOKING' as const, withinHours: 2 };
  const risky = policy({ conditions: { riskLevels: ['HIGH', 'CRITICAL'] }, requirement: { method: 'FULL', due } });
  const usual = policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } } });
  const high = bookingRisk({ priorNoShows: 1, priorStays: 0, overlapping: 1, source: 'PHONE', sourceHistory: null, leadDays: 9, leadHistory: null });
  it('a policy aimed at risky bookings applies to them, and says why', () => {
    const t = decideTerms({ facts: facts({ risk: high }), policies: [risky, usual], channel: null, hold: false });
    expect(t.policy!.id).toBe(risky.id); expect(t.requiredMinor).toBe(R(38000).toString());
    expect(t.explanation[1]).toEqual({ code: 'RISK_AT_BOOKING', params: { level: 'HIGH', score: 50 } });
    expect(t.risk).toEqual(high);
  });
  it('not to others, nor where risk is not scored', () => {
    const low = bookingRisk({ priorNoShows: 0, priorStays: 0, overlapping: 0, source: 'PHONE', sourceHistory: null, leadDays: 9, leadHistory: null });
    expect(decideTerms({ facts: facts({ risk: low }), policies: [risky, usual], channel: null, hold: false }).policy!.id).toBe(usual.id);
    const none = decideTerms({ facts: facts(), policies: [risky, usual], channel: null, hold: false });
    expect(none.policy!.id).toBe(usual.id); expect(none.risk).toBeUndefined();
    expect(resolvePolicy([risky], facts()).candidates[0]!.failed).toEqual(['riskLevels']);
  });
  it('policies for different risk levels do not overlap', () => {
    const a = policy({ conditions: { riskLevels: ['HIGH'] }, requirement: { method: 'FULL', due } });
    const b = policy({ conditions: { riskLevels: ['MEDIUM'] }, requirement: { method: 'FIRST_NIGHT', due } });
    expect(overlapping(a, [b])).toEqual([]);
    expect(overlapping(a, [policy({ conditions: { riskLevels: ['HIGH', 'CRITICAL'] }, requirement: { method: 'FIRST_NIGHT', due } })])).toHaveLength(1);
  });
});

describe('follow-up', () => {
  const s = followUpSettings({ active: true, peak: [{ from: '2026-12-20', to: '2027-01-02' }] });
  it('puts a booking in the first kind that fits', () => {
    const f = { arrival: '2026-12-10', businessDate: '2026-12-01', nights: 3, rooms: 1, valueMinor: R(38000), companyId: null };
    expect(segmentOf({ ...f, arrival: '2026-12-01' }, s)).toBe('SAME_DAY');
    expect(segmentOf({ ...f, arrival: '2026-12-02' }, s)).toBe('NEXT_DAY');
    expect(segmentOf({ ...f, riskLevel: 'HIGH', valueMinor: R(200000) }, s)).toBe('HIGH_RISK');
    expect(segmentOf({ ...f, riskLevel: 'CRITICAL', arrival: '2026-12-02' }, s)).toBe('NEXT_DAY');
    expect(segmentOf({ ...f, riskLevel: 'MEDIUM' }, s)).toBe('FUTURE');
    expect(segmentOf({ ...f, valueMinor: R(200000) }, s)).toBe('HIGH_VALUE');
    expect(segmentOf({ ...f, rooms: 2 }, s)).toBe('MULTI_ROOM');
    expect(segmentOf({ ...f, nights: 9 }, s)).toBe('EXTENDED_STAY');
    expect(segmentOf({ ...f, arrival: '2026-12-24' }, s)).toBe('PEAK');
    expect(segmentOf({ ...f, companyId: 'c1' }, s)).toBe('CORPORATE');
    expect(segmentOf(f, s)).toBe('FUTURE');
  });
  it('steps fall due in order; once done they are not repeated; nothing goes to the guest after the deadline', () => {
    const steps = DEFAULT_WORKFLOWS.FUTURE, base = NOW, deadline = NOW + 24 * H;
    const at = (h: number, done: string[] = []) => dueSteps(steps, { baseMs: base, deadlineMs: deadline, nowMs: NOW + h * H, done: new Set(done) }).map((x) => x.key);
    expect(at(0.5)).toEqual([]);
    expect(at(1)).toEqual(['remind-1']);
    expect(at(5, ['remind-1'])).toEqual(['call-1']);
    expect(at(12, ['remind-1', 'call-1'])).toEqual(['escalate-1']);
    expect(at(22, ['remind-1', 'call-1', 'escalate-1'])).toEqual(['final']);
    expect(at(25, ['remind-1', 'call-1', 'escalate-1'])).toEqual(['deadline']);
    const short = NOW + 3 * H;                                          // a short deadline: steps that would fall after it are left to the deadline review
    expect(dueSteps(steps, { baseMs: base, deadlineMs: short, nowMs: NOW + 2 * H, done: new Set() }).map((x) => x.key)).toEqual(['remind-1', 'final']);
    expect(dueSteps(steps, { baseMs: base, deadlineMs: short, nowMs: NOW + 13 * H, done: new Set() }).map((x) => x.key)).toEqual(['deadline']);
  });
  it('checks a branch\'s own steps', () => {
    expect(validateSteps([{ key: 'a', action: 'CALL', afterMinutes: 10 }])).toBeNull();
    expect(validateSteps([{ key: 'a', action: 'CALL' }])).toMatch(/either/);
    expect(validateSteps([{ key: 'a', action: 'CALL', afterMinutes: 1 }, { key: 'a', action: 'REMIND', afterMinutes: 2 }])).toMatch(/own/);
  });
});

describe('no-show review', () => {
  const lines = [{ id: 'l1', status: 'CONFIRMED' as const, arrival: '2026-12-10', departure: '2026-12-13', noShowFeeMinor: R(12000) }, { id: 'l2', status: 'CHECKED_IN' as const, arrival: '2026-12-10', departure: '2026-12-13', noShowFeeMinor: R(12000) }];
  const cutoff = Date.parse('2026-12-10T17:00:00Z');                  // 22:00 in Karachi
  const base = { lines, businessDate: '2026-12-10', nowMs: Date.parse('2026-12-10T18:00:00Z'), expectedArrivalMs: null, cutoffMs: cutoff, graceMinutes: 60, lateArrivalUntilMs: null, guaranteed: false, depositHeldMinor: R(5000), feesPostedMinor: 0n, ota: null };
  it('only the room that did not arrive, after the cut-off, with what may be charged and what is left to collect', () => {
    const r = reviewNoShow(base);
    expect(r.eligible).toBe(true); expect(r.lineIds).toEqual(['l1']); expect(r.maxFeeMinor).toBe(R(12000)); expect(r.toCollectMinor).toBe(R(7000)); expect(r.roomNightsReturned).toBe(3);
  });
  it('a promised late arrival, an expected time not reached, or a day not yet come stop it', () => {
    expect(reviewNoShow({ ...base, lateArrivalUntilMs: base.nowMs + H }).eligible).toBe(false);
    expect(reviewNoShow({ ...base, expectedArrivalMs: base.nowMs }).eligible).toBe(false);
    expect(reviewNoShow({ ...base, businessDate: '2026-12-09' }).eligible).toBe(false);
    expect(reviewNoShow({ ...base, businessDate: '2026-12-11', nowMs: cutoff - 10 * H }).eligible).toBe(true);
  });
  it('an OTA booking must also be reported to the OTA, by a deadline', () => {
    const r = reviewNoShow({ ...base, ota: { source: 'OTA_BOOKING_COM', reportHours: 48, firstCheckInMs: Date.parse('2026-12-10T09:00:00Z') } });
    expect(r.otaReportBy).toBe('2026-12-12T09:00:00.000Z'); expect(r.checks.find((c) => c.key === 'OTA_REPORT')!.blocking).toBe(false);
  });
});

describe('staff-assisted OTA cases', () => {
  it('invalid card: report, wait for the guest, recheck, manager, submit, OTA confirms, then rooms go back', () => {
    let c = { kind: 'INVALID_CARD' as const, status: 'OPEN' as const, done: [] as string[], waitUntilMs: null as number | null };
    expect(nextStep(c)!.key).toBe('REPORTED_TO_OTA');
    expect(checkStep(c, 'RECHECKED', { manager: true, nowMs: NOW })).toBe('NOT_NEXT');
    expect(checkStep(c, 'REPORTED_TO_OTA', { manager: false, nowMs: NOW })).toBe('REFERENCE_NEEDED');
    expect(checkStep(c, 'REPORTED_TO_OTA', { reference: 'BDC-1', manager: false, nowMs: NOW })).toBeNull();
    c = { ...c, done: ['REPORTED_TO_OTA'], waitUntilMs: NOW + 24 * H };
    expect(checkStep(c, 'RECHECKED', { outcome: 'STILL_INVALID', manager: false, nowMs: NOW + H })).toBe('WAIT_NOT_OVER');
    expect(checkStep(c, 'RECHECKED', { outcome: 'STILL_INVALID', manager: false, nowMs: NOW + 25 * H })).toBeNull();
    expect(afterStep(c, CASE_STEPS.INVALID_CARD[1]!, 'CARD_UPDATED')).toEqual({ status: 'CLOSED', effect: null });
    c = { ...c, done: ['REPORTED_TO_OTA', 'RECHECKED'], waitUntilMs: null };
    expect(checkStep(c, 'CANCELLATION_APPROVED', { outcome: 'APPROVED', manager: false, nowMs: NOW })).toBe('MANAGER_ONLY');
    const confirm = CASE_STEPS.INVALID_CARD.find((s) => s.key === 'OTA_CONFIRMED')!;
    expect(afterStep(c, confirm, 'ACCEPTED')).toEqual({ status: 'OPEN', effect: 'CANCEL_BOOKING' });
    expect(afterStep(c, confirm, 'REFUSED')).toEqual({ status: 'CLOSED', effect: null });
  });
  it('a closed case takes no more steps', () => {
    expect(checkStep({ kind: 'OTA_NO_SHOW', status: 'DONE', done: [], waitUntilMs: null }, 'REPORTED_TO_OTA', { reference: 'x1', manager: true, nowMs: NOW })).toBe('CASE_CLOSED');
  });
});

describe('card numbers in typed text', () => {
  it('finds a card number however it is spaced, and only one that passes the Luhn check', async () => {
    const { looksLikeCardNumber, holdsCardNumber } = await import('./cardtext.js');
    // well-known test numbers, not real cards
    for (const t of ['4111111111111111', 'card 4111 1111 1111 1111 declined', '5555-5555-5555-4444', 'amex 378282246310005', 'visa 4012888888881881 then', '3782 822463 10005']) expect(looksLikeCardNumber(t)).toBe(true);
    for (const t of ['4111111111111112', 'call 03001234567', '+92 300 1234567', 'CNIC 35202-1234567-1', 'Booking.com 4123456789', 'receipt 000123', '2026-12-25 14:00', 'rooms 101 102 103 104 107', 'PKR 12000 12000 10000', ''] /* both pass the Luhn check if joined */) expect(looksLikeCardNumber(t)).toBe(false);
    expect(holdsCardNumber({ note: 'fine', nested: [{ evidence: 'terminal said 4111 1111 1111 1111' }] })).toBe(true);
    expect(holdsCardNumber({ note: 'Do not honour (05)', amount: 1200, ok: true, steps: [{ key: 'call-1' }] })).toBe(false);
  });
  it('finds a card number written with what usually comes next to it, or with other separators', async () => {
    const { looksLikeCardNumber, holdsCardNumber } = await import('./cardtext.js');
    for (const t of ['card 4111111111111111 12/27', '4111111111111111 0927 cvv 123', 'card 4111 1111 1111 1111 123', '5555 5555 5555 4444 12/27', 'room 101 4111111111111111', 'guest 2 4111 1111 1111 1111',
      '03001234567 4111111111111111', 'Visa 4111.1111.1111.1111', '4111  1111  1111  1111', '4111 - 1111 - 1111 - 1111', '4111/1111/1111/1111', '4111\u00a01111\u00a01111\u00a01111', '4111\n1111\n1111\n1111',
      '4111\t1111\t1111\t1111', '\u06f4\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1\u06f1', 'amex 3782 822463 10005 exp 01/29']) expect(looksLikeCardNumber(t), t).toBe(true);
    expect(holdsCardNumber({ reference: 4111111111111111 })).toBe(true);
    expect(holdsCardNumber({ '4111111111111111': 'x' })).toBe(true);
    // still left alone: CNICs, phones, OTA references, and lists of numbers with commas, rooms or amounts that do not start as cards do
    for (const t of ['CNIC 35202-1234567-1', '3520212345671', '+92 300 1234567', '0300-1234567', 'Expedia 7212345678901', 'Rooms 1202 1203 1204 1205 to be cleaned', '1000 1000 1000 2000',
      'paid 2000, 3000, 2500, 4000, 2000']) expect(looksLikeCardNumber(t), t).toBe(false);
    // a longer list of four-digit numbers is no more likely to be refused than its first four: these lists' later fours pass the Luhn check
    const later = (k: number) => Array.from({ length: k }, (_, i) => String(2001 + i)).join(' ');
    for (const k of [5, 6, 7, 8]) expect(looksLikeCardNumber(`rooms ${later(k)}`), later(k)).toBe(looksLikeCardNumber(later(4)));
  });
  it('knows each card network by its leading digits and length, and lets lists of rooms on one floor, round amounts and years through', async () => {
    const { looksLikeCardNumber } = await import('./cardtext.js');
    const luhnOf = (body: string) => { let s = 0; for (let i = 0; i < body.length; i++) { let d = body.charCodeAt(body.length - 1 - i) - 48; if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } s += d; } return body + ((10 - (s % 10)) % 10); };
    const card = (prefix: string, len: number) => luhnOf(prefix.padEnd(len - 1, '3'));
    // Visa, Mastercard (both series), Amex, Discover, UnionPay, JCB, Diners (14 digits), Maestro (19), Mir, Troy, PayPak, RuPay: written together and in fours
    for (const [p, len] of [['4', 16], ['4', 19], ['51', 16], ['2221', 16], ['2720', 16], ['34', 15], ['37', 15], ['6011', 16], ['65', 19], ['62', 18], ['3530', 16], ['36', 14], ['6759', 19], ['2200', 16], ['9792', 16], ['220600', 16], ['6521', 16]] as const) {
      const d = card(p, len); expect(looksLikeCardNumber(d), d).toBe(true); expect(looksLikeCardNumber(d.match(/.{1,4}/g)!.join(' ')), d).toBe(true);
    }
    // a length the network does not issue, or digits no network starts with, are not a card even when the Luhn check passes
    for (const [p, len] of [['37', 16], ['51', 19], ['4', 17], ['2100', 16], ['3100', 16], ['6600', 16]] as const) expect(looksLikeCardNumber(card(p, len)), card(p, len)).toBe(false);
    // lists: rooms on one floor, round amounts and years (each passes the Luhn check as one 16-digit number)
    for (const t of ['2023 2024 2025 2026', 'rooms 4501 4502 4503 4504', 'rooms 3501 3502 3503 3504 and 3505', 'paid 2500 3000 4000 5000', 'nights 6000 4500 4500 3500']) expect(looksLikeCardNumber(t), t).toBe(false);
    for (let f = 10; f <= 69; f++) for (let a = 1; a <= 27; a++) { const t = Array.from({ length: 4 }, (_, i) => `${f}${String(a + i).padStart(2, '0')}`).join(' '); expect(looksLikeCardNumber(t), t).toBe(false); }
    const round = [1000, 1500, 2000, 2500, 3000, 3500, 4000, 4500, 5000, 6000, 7000, 8000, 9000];
    for (const a of round) for (const b of round) for (const c of round) expect(looksLikeCardNumber(`${a} ${b} ${c} 2000`)).toBe(false);
  });
});

describe('edge cases found in review', () => {
  it('a deadline counted from the booking is kept as set: no booking is late for it (at least an hour); one set against arrival still gives the fair window', () => {
    const f = facts();
    for (const lateBookingHours of [undefined, 24]) {
      const t = decideTerms({ facts: f, policies: [policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 1 }, lateBookingHours } })], channel: null, hold: false });
      expect(Date.parse(t.dueAt!) - NOW, String(lateBookingHours)).toBe(H);
    }
    const now = decideTerms({ facts: f, policies: [policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 0 } } })], channel: null, hold: false });
    expect(Date.parse(now.dueAt!) - NOW).toBe(H);
    const close = decideTerms({ facts: f, policies: [policy({ requirement: { method: 'FIRST_NIGHT', due: { at: 'BEFORE_ARRIVAL', days: 9 }, lateBookingHours: 24 } })], channel: null, hold: false });
    expect(Date.parse(close.dueAt!) - NOW).toBe(24 * H);
  });
  it('a company-credit policy does not hold a booking that names no company: the rate plan’s own advance (or the next policy) applies, and says why', () => {
    const credit = policy({ priority: 5, conditions: { sources: ['CORPORATE'] }, requirement: { method: 'CORPORATE_CREDIT', due: { at: 'BOOKING', withinHours: 24 } } });
    const none = decideTerms({ facts: facts({ source: 'CORPORATE', channel: 'CORPORATE' }), policies: [credit], channel: null, hold: false });
    expect(none).toMatchObject({ basis: 'RATE_PLAN', requiredMinor: R(12000).toString(), responsibility: 'GUEST_PAYS_PROPERTY', needsGuarantee: true });
    expect(none.explanation.map((e) => e.code)).toEqual(['RATE_PLAN_DEPOSIT', 'CORPORATE_CREDIT_NEEDS_COMPANY']);
    const next = policy({ conditions: { sources: ['CORPORATE'] }, requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 24 } } });
    const other = decideTerms({ facts: facts({ source: 'CORPORATE', channel: 'CORPORATE' }), policies: [credit, next], channel: null, hold: false });
    expect(other).toMatchObject({ basis: 'POLICY', policy: { id: next.id }, requiredMinor: R(19000).toString() });
    const named = decideTerms({ facts: facts({ source: 'CORPORATE', channel: 'CORPORATE', companyId: 'c1' }), policies: [credit, next], channel: null, hold: false });
    expect(named).toMatchObject({ basis: 'POLICY', policy: { id: credit.id }, method: 'CORPORATE_CREDIT', responsibility: 'COMPANY_BILLED', requiredMinor: '0' });
  });
  it('a shared amount always adds up to what the policy asks, even when a room costs less than its share', () => {
    expect(shareFixed(101n, [0n, 300n, 300n])).toEqual([0n, 51n, 50n]);
    expect(shareFixed(100n, [1n, 1000n, 1000n])).toEqual([0n, 50n, 50n]);
    expect(shareFixed(100n, [300n, 300n, 300n])).toEqual([34n, 33n, 33n]);
    for (const [amount, totals] of [[101n, [0n, 300n, 300n]], [100n, [1n, 1000n, 1000n]], [997n, [1n, 2n, 3n, 5000n]], [7n, [1n, 1n, 1n, 1n, 1n, 1n, 1n, 1n]]] as const) {
      const f = facts({}, totals.map((t) => ({ nights: [t], totalMinor: t })));
      const a = amountsFor({ method: 'FIXED', amountMinor: amount.toString(), due: { at: 'BOOKING', withinHours: 24 } }, f);
      const stay = totals.reduce((x, y) => x + y, 0n);
      expect(a.reduce((x, y) => x + y, 0n)).toBe(amount < stay ? amount : stay);
      a.forEach((x, k) => expect(x).toBeLessThanOrEqual(totals[k]!));
    }
  });
  it('a schedule asks first for exactly its first instalment, and keeps no instalments where nothing may be asked', () => {
    const p = policy({ requirement: { method: 'SCHEDULE', stages: [{ percentBp: 5000, due: { at: 'BOOKING', withinHours: 24 } }, { percentBp: 5000, due: { at: 'BEFORE_ARRIVAL', days: 2 } }], due: { at: 'BOOKING', withinHours: 24 } } });
    const t = decideTerms({ facts: facts({}, [{ nights: [333n], totalMinor: 333n }, { nights: [333n], totalMinor: 333n }, { nights: [333n], totalMinor: 333n }]), policies: [p], channel: null, hold: false });
    expect(t.requiredMinor).toBe('500'); expect(t.stages.map((s) => s.amountMinor)).toEqual(['500', '499']);
    expect(t.perLineMinor.reduce((a, x) => a + BigInt(x), 0n)).toBe(500n);
    const walkIn = decideTerms({ facts: facts({ channel: 'WALKIN', source: 'WALK_IN' }), policies: [p], channel: null, hold: false });
    expect(walkIn.requiredMinor).toBe('0'); expect(walkIn.stages).toEqual([]);
    const company = decideTerms({ facts: facts({ companyId: 'c1' }), policies: [p], channel: null, hold: false });
    expect(company.responsibility).toBe('COMPANY_BILLED'); expect(company.stages).toEqual([]);
    // a flexible OTA booking waits until free cancellation ends: no instalment falls due before the first
    const o = decideTerms({ facts: facts({ source: 'OTA_BOOKING_COM', channel: 'OTA' }), policies: [p], channel: ota(), hold: false });
    expect(Date.parse(o.stages[0]!.dueAt)).toBe(Date.parse(o.dueAt!)); expect(Date.parse(o.stages[0]!.dueAt)).toBeGreaterThan(Date.parse(o.requestFrom!));
    for (const s of o.stages) expect(Date.parse(s.dueAt)).toBeGreaterThanOrEqual(Date.parse(o.dueAt!));
  });
  it('failed payment attempts count only while the advance is owed', () => {
    const base: RiskInput = { assurance: 'FULLY_PAID', hoursToArrival: 200, nights: 3, rooms: 1, valueMinor: R(38000), failedAttempts: 0, unansweredHours: null, noAnswerCalls: 0, wrongContact: false, overlapping: 0, priorNoShows: 0,
      cancellationRequested: false, arrivalConfirmed: false, lateArrivalConfirmed: false, paymentPromised: false };
    for (const assurance of ['FULLY_PAID', 'SECURED'] as const) for (const failedAttempts of [1, 2, 5]) expect(scoreRisk({ ...base, assurance, failedAttempts }).factors.map((f) => f.factor), `${assurance} ${failedAttempts}`).toEqual(['VERIFIED_ADVANCE_PAYMENT']);
    expect(scoreRisk({ ...base, assurance: 'DEPOSIT_PENDING', failedAttempts: 2 }).factors.map((f) => f.factor)).toEqual(['PAYMENT_FAILED_REPEATEDLY']);
    expect(scoreRisk({ ...base, assurance: 'PAYMENT_FAILED', failedAttempts: 1 }).factors.map((f) => f.factor)).toEqual(['PAYMENT_FAILED']);
  });
});
