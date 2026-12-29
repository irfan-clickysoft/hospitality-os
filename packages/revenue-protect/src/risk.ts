/**
 * Booking risk: which bookings a person should look at first, and why. Deterministic rules with weights a manager can change, never a trained model.
 *
 * It only orders work. It never authorises a charge, a cancellation or the refusal of a confirmed booking.
 * By construction it cannot use who the guest is: the input has no nationality, residency, name, age, gender or any personal characteristic, only what happened with this booking,
 * what the same guest did at the same branch before (a documented no-show, a completed stay), and how often bookings like it (the same source, a lead time in the same band)
 * ended as no-shows at the branch: counts the branch can see for itself, never a figure from elsewhere.
 */
import { OUTSTANDING, type AssuranceStatus } from './assurance.js';

export type RiskFactor =
  | 'PAYMENT_OVERDUE' | 'PAYMENT_FAILED' | 'PAYMENT_FAILED_REPEATEDLY' | 'UNRESPONSIVE' | 'WRONG_CONTACT' | 'OVERLAPPING_BOOKINGS' | 'HIGH_VALUE_UNSECURED'
  | 'EXTENDED_STAY_UNSECURED' | 'PRIOR_NO_SHOW' | 'ARRIVING_SOON_UNSECURED' | 'CANCELLATION_REQUESTED'
  | 'NO_SHOW_PRONE_SOURCE' | 'NO_SHOW_PRONE_LEAD_TIME'
  | 'VERIFIED_ADVANCE_PAYMENT' | 'ARRIVAL_CONFIRMED' | 'PAYMENT_PROMISED' | 'LATE_ARRIVAL_CONFIRMED' | 'RETURNING_GUEST';
export const RISK_FACTORS: readonly RiskFactor[] = ['PAYMENT_OVERDUE', 'PAYMENT_FAILED', 'PAYMENT_FAILED_REPEATEDLY', 'UNRESPONSIVE', 'WRONG_CONTACT', 'OVERLAPPING_BOOKINGS', 'HIGH_VALUE_UNSECURED',
  'EXTENDED_STAY_UNSECURED', 'PRIOR_NO_SHOW', 'ARRIVING_SOON_UNSECURED', 'CANCELLATION_REQUESTED', 'NO_SHOW_PRONE_SOURCE', 'NO_SHOW_PRONE_LEAD_TIME',
  'VERIFIED_ADVANCE_PAYMENT', 'ARRIVAL_CONFIRMED', 'PAYMENT_PROMISED', 'LATE_ARRIVAL_CONFIRMED', 'RETURNING_GUEST'];
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export const RISK_LEVELS: readonly RiskLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

/** Days from booking to arrival, in bands: a branch's no-show rate is counted per band. */
export type LeadBand = 'D0_1' | 'D2_7' | 'D8_30' | 'D31_90' | 'D91_PLUS';
export const LEAD_BANDS: readonly LeadBand[] = ['D0_1', 'D2_7', 'D8_30', 'D31_90', 'D91_PLUS'];
export function leadBand(days: number): LeadBand {
  return days <= 1 ? 'D0_1' : days <= 7 ? 'D2_7' : days <= 30 ? 'D8_30' : days <= 90 ? 'D31_90' : 'D91_PLUS';
}
/** How bookings like this one ended at the branch: of those that reached their arrival day, how many were no-shows. */
export interface History { noShows: number; total: number }

export interface RiskSettings {
  /** Points for each factor; the reassuring ones are negative. */
  weights: Record<RiskFactor, number>;
  thresholds: { medium: number; high: number; critical: number };
  /** A booking worth at least this (minor units, before tax) is high value. */
  highValueMinor: string;
  extendedStayNights: number;
  /** Arriving within this many hours. */
  soonHours: number;
  /** A payment link sent this many hours ago and never opened. */
  unansweredHours: number;
  /** The branch's own bookings counted for no-show rates: arrivals in this many days before today. */
  historyDays: number;
  /** A source or lead-time band needs at least this many such bookings before its rate counts. */
  minSample: number;
  /** A rate at or above this percentage makes the source or lead time a factor. */
  highRatePct: number;
}
export const DEFAULT_RISK: RiskSettings = {
  weights: {
    PAYMENT_OVERDUE: 40, PAYMENT_FAILED: 10, PAYMENT_FAILED_REPEATEDLY: 25, UNRESPONSIVE: 20, WRONG_CONTACT: 20, OVERLAPPING_BOOKINGS: 25, HIGH_VALUE_UNSECURED: 15,
    EXTENDED_STAY_UNSECURED: 10, PRIOR_NO_SHOW: 25, ARRIVING_SOON_UNSECURED: 20, CANCELLATION_REQUESTED: 15, NO_SHOW_PRONE_SOURCE: 15, NO_SHOW_PRONE_LEAD_TIME: 10,
    VERIFIED_ADVANCE_PAYMENT: -30, ARRIVAL_CONFIRMED: -15, PAYMENT_PROMISED: -10, LATE_ARRIVAL_CONFIRMED: -10, RETURNING_GUEST: -10,
  },
  thresholds: { medium: 25, high: 50, critical: 80 },
  highValueMinor: '10000000', extendedStayNights: 7, soonHours: 24, unansweredHours: 12, historyDays: 365, minSample: 20, highRatePct: 15,
};

export interface RiskInput {
  assurance: AssuranceStatus;
  hoursToArrival: number;
  nights: number; rooms: number; valueMinor: bigint;
  failedAttempts: number;
  /** Hours since the guest was sent the link without opening it; null when not sent or opened. */
  unansweredHours: number | null;
  noAnswerCalls: number; wrongContact: boolean;
  /** Other live bookings of the same guest at this branch whose dates overlap this one. */
  overlapping: number;
  /** Documented no-shows of the same guest at this branch. */
  priorNoShows: number;
  /** Completed stays of the same guest at this branch. A guest with a no-show there gets no credit for them. */
  priorStays?: number;
  cancellationRequested: boolean; arrivalConfirmed: boolean; lateArrivalConfirmed: boolean; paymentPromised: boolean;
  /** The booking's source, and how bookings from it ended at the branch. */
  source?: string; sourceHistory?: History | null;
  /** Days from booking to arrival, and how bookings with a lead time in the same band ended at the branch. */
  leadDays?: number; leadHistory?: History | null;
}
export interface RiskFactorHit { factor: RiskFactor; points: number; params?: Record<string, string | number> }
export interface Risk { level: RiskLevel; score: number; factors: RiskFactorHit[] }

/** The rate as a whole percentage, when the sample is big enough to mean something; else null. */
export function noShowRate(h: History | null | undefined, s: Pick<RiskSettings, 'minSample'> = DEFAULT_RISK): number | null {
  return h && h.total >= s.minSample && h.total > 0 ? Math.round((h.noShows * 100) / h.total) : null;
}

export function scoreRisk(i: RiskInput, s: RiskSettings = DEFAULT_RISK): Risk {
  const unsecured = OUTSTANDING.includes(i.assurance);
  const hit: RiskFactor[] = []; const params: Partial<Record<RiskFactor, Record<string, string | number>>> = {};
  if (i.assurance === 'OVERDUE') hit.push('PAYMENT_OVERDUE');
  if (unsecured && i.failedAttempts >= 2) hit.push('PAYMENT_FAILED_REPEATEDLY'); else if (unsecured && i.failedAttempts === 1) hit.push('PAYMENT_FAILED');   // failures count only while the advance is still owed
  if (unsecured && ((i.unansweredHours !== null && i.unansweredHours >= s.unansweredHours) || i.noAnswerCalls >= 2)) hit.push('UNRESPONSIVE');
  if (i.wrongContact) hit.push('WRONG_CONTACT');
  if (i.overlapping > 0) hit.push('OVERLAPPING_BOOKINGS');
  if (unsecured && i.valueMinor >= BigInt(s.highValueMinor)) hit.push('HIGH_VALUE_UNSECURED');
  if (unsecured && i.nights >= s.extendedStayNights) hit.push('EXTENDED_STAY_UNSECURED');
  if (i.priorNoShows > 0) hit.push('PRIOR_NO_SHOW');
  if (unsecured && i.hoursToArrival <= s.soonHours) hit.push('ARRIVING_SOON_UNSECURED');
  if (i.cancellationRequested) hit.push('CANCELLATION_REQUESTED');
  const srcRate = noShowRate(i.sourceHistory, s);
  if (srcRate !== null && srcRate >= s.highRatePct) { hit.push('NO_SHOW_PRONE_SOURCE'); params.NO_SHOW_PRONE_SOURCE = { source: i.source ?? 'OTHER', rate: srcRate, of: i.sourceHistory!.total }; }
  const leadRate = noShowRate(i.leadHistory, s);
  if (leadRate !== null && leadRate >= s.highRatePct) { hit.push('NO_SHOW_PRONE_LEAD_TIME'); params.NO_SHOW_PRONE_LEAD_TIME = { band: leadBand(i.leadDays ?? 0), rate: leadRate, of: i.leadHistory!.total }; }
  if (i.assurance === 'SECURED' || i.assurance === 'FULLY_PAID') hit.push('VERIFIED_ADVANCE_PAYMENT');
  if (i.arrivalConfirmed) hit.push('ARRIVAL_CONFIRMED');
  if (i.paymentPromised && unsecured) hit.push('PAYMENT_PROMISED');
  if (i.lateArrivalConfirmed) hit.push('LATE_ARRIVAL_CONFIRMED');
  if ((i.priorStays ?? 0) > 0 && i.priorNoShows === 0) { hit.push('RETURNING_GUEST'); params.RETURNING_GUEST = { stays: i.priorStays! }; }
  const factors: RiskFactorHit[] = hit.map((factor) => ({ factor, points: s.weights[factor] ?? 0, ...(params[factor] ? { params: params[factor] } : {}) })).filter((f) => f.points !== 0);
  const score = Math.max(0, factors.reduce((a, f) => a + f.points, 0));
  const level: RiskLevel = score >= s.thresholds.critical ? 'CRITICAL' : score >= s.thresholds.high ? 'HIGH' : score >= s.thresholds.medium ? 'MEDIUM' : 'LOW';
  return { level, score, factors: factors.sort((a, b) => b.points - a.points) };
}

/**
 * The risk a booking carries when it is made, before any money is asked for: only the guest's own record at the branch, other bookings of theirs that overlap it,
 * and how bookings with its source and lead time have ended there. What it chooses is the booking's terms (a payment policy can be aimed at a risk level) and how closely
 * its follow-up is run; it never refuses a booking.
 */
export function bookingRisk(i: { priorNoShows: number; priorStays: number; overlapping: number; source: string; sourceHistory: History | null; leadDays: number; leadHistory: History | null }, s: RiskSettings = DEFAULT_RISK): Risk {
  return scoreRisk({ assurance: 'NOT_REQUIRED', hoursToArrival: Infinity, nights: 0, rooms: 0, valueMinor: 0n, failedAttempts: 0, unansweredHours: null, noAnswerCalls: 0, wrongContact: false,
    overlapping: i.overlapping, priorNoShows: i.priorNoShows, priorStays: i.priorStays, cancellationRequested: false, arrivalConfirmed: false, lateArrivalConfirmed: false, paymentPromised: false,
    source: i.source, sourceHistory: i.sourceHistory, leadDays: i.leadDays, leadHistory: i.leadHistory }, s);
}

/** A manager's changes, checked and laid over the defaults. */
export function riskSettings(saved: Partial<Omit<RiskSettings, 'weights'>> & { weights?: Partial<Record<RiskFactor, number>> } | null | undefined): RiskSettings {
  if (!saved) return DEFAULT_RISK;
  return { ...DEFAULT_RISK, ...saved, weights: { ...DEFAULT_RISK.weights, ...(saved.weights ?? {}) }, thresholds: { ...DEFAULT_RISK.thresholds, ...(saved.thresholds ?? {}) } };
}
