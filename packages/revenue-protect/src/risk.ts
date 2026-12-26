/**
 * Booking risk: which bookings a person should look at first, and why. Deterministic rules with weights a manager can change, never a trained model.
 *
 * It only orders work. It never authorises a charge, a cancellation or the refusal of a confirmed booking.
 * By construction it cannot use who the guest is: the input has no nationality, residency, name, age, gender or any personal characteristic, only what happened with this booking and,
 * for a documented earlier no-show, what happened at the same branch.
 */
import { OUTSTANDING, type AssuranceStatus } from './assurance.js';

export type RiskFactor =
  | 'PAYMENT_OVERDUE' | 'PAYMENT_FAILED' | 'PAYMENT_FAILED_REPEATEDLY' | 'UNRESPONSIVE' | 'WRONG_CONTACT' | 'OVERLAPPING_BOOKINGS' | 'HIGH_VALUE_UNSECURED'
  | 'EXTENDED_STAY_UNSECURED' | 'PRIOR_NO_SHOW' | 'ARRIVING_SOON_UNSECURED' | 'CANCELLATION_REQUESTED'
  | 'VERIFIED_ADVANCE_PAYMENT' | 'ARRIVAL_CONFIRMED' | 'PAYMENT_PROMISED' | 'LATE_ARRIVAL_CONFIRMED';
export const RISK_FACTORS: readonly RiskFactor[] = ['PAYMENT_OVERDUE', 'PAYMENT_FAILED', 'PAYMENT_FAILED_REPEATEDLY', 'UNRESPONSIVE', 'WRONG_CONTACT', 'OVERLAPPING_BOOKINGS', 'HIGH_VALUE_UNSECURED',
  'EXTENDED_STAY_UNSECURED', 'PRIOR_NO_SHOW', 'ARRIVING_SOON_UNSECURED', 'CANCELLATION_REQUESTED', 'VERIFIED_ADVANCE_PAYMENT', 'ARRIVAL_CONFIRMED', 'PAYMENT_PROMISED', 'LATE_ARRIVAL_CONFIRMED'];
export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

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
}
export const DEFAULT_RISK: RiskSettings = {
  weights: {
    PAYMENT_OVERDUE: 40, PAYMENT_FAILED: 10, PAYMENT_FAILED_REPEATEDLY: 25, UNRESPONSIVE: 20, WRONG_CONTACT: 20, OVERLAPPING_BOOKINGS: 25, HIGH_VALUE_UNSECURED: 15,
    EXTENDED_STAY_UNSECURED: 10, PRIOR_NO_SHOW: 25, ARRIVING_SOON_UNSECURED: 20, CANCELLATION_REQUESTED: 15,
    VERIFIED_ADVANCE_PAYMENT: -30, ARRIVAL_CONFIRMED: -15, PAYMENT_PROMISED: -10, LATE_ARRIVAL_CONFIRMED: -10,
  },
  thresholds: { medium: 25, high: 50, critical: 80 },
  highValueMinor: '10000000', extendedStayNights: 7, soonHours: 24, unansweredHours: 12,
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
  cancellationRequested: boolean; arrivalConfirmed: boolean; lateArrivalConfirmed: boolean; paymentPromised: boolean;
}
export interface Risk { level: RiskLevel; score: number; factors: Array<{ factor: RiskFactor; points: number }> }

export function scoreRisk(i: RiskInput, s: RiskSettings = DEFAULT_RISK): Risk {
  const unsecured = OUTSTANDING.includes(i.assurance);
  const hit: RiskFactor[] = [];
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
  if (i.assurance === 'SECURED' || i.assurance === 'FULLY_PAID') hit.push('VERIFIED_ADVANCE_PAYMENT');
  if (i.arrivalConfirmed) hit.push('ARRIVAL_CONFIRMED');
  if (i.paymentPromised && unsecured) hit.push('PAYMENT_PROMISED');
  if (i.lateArrivalConfirmed) hit.push('LATE_ARRIVAL_CONFIRMED');
  const factors = hit.map((factor) => ({ factor, points: s.weights[factor] ?? 0 })).filter((f) => f.points !== 0);
  const score = Math.max(0, factors.reduce((a, f) => a + f.points, 0));
  const level: RiskLevel = score >= s.thresholds.critical ? 'CRITICAL' : score >= s.thresholds.high ? 'HIGH' : score >= s.thresholds.medium ? 'MEDIUM' : 'LOW';
  return { level, score, factors: factors.sort((a, b) => b.points - a.points) };
}

/** A manager's changes, checked and laid over the defaults. */
export function riskSettings(saved: Partial<Omit<RiskSettings, 'weights'>> & { weights?: Partial<Record<RiskFactor, number>> } | null | undefined): RiskSettings {
  if (!saved) return DEFAULT_RISK;
  return { ...DEFAULT_RISK, ...saved, weights: { ...DEFAULT_RISK.weights, ...(saved.weights ?? {}) }, thresholds: { ...DEFAULT_RISK.thresholds, ...(saved.thresholds ?? {}) } };
}
