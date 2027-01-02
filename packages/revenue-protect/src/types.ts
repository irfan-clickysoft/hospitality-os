/** Plain data for the Revenue Protect engine. The API loads it; nothing here touches I/O. Money is bigint minor units; in stored JSON, decimal strings of minor units. */
import type { Risk, RiskLevel } from './risk.js';

/** A code from the business's list of booking sources: OTA_… for an online travel agency. */
export type Source = string;
export type Channel = 'DIRECT' | 'PHONE' | 'WALKIN' | 'OTA' | 'CORPORATE' | 'AGENT';
/** How the hotel knows the guest. Never nationality, residency or any personal characteristic. */
export type GuestClass = 'NEW' | 'RETURNING' | 'VIP' | 'CORPORATE' | 'PRIOR_NO_SHOW';

export interface CancellationRule { freeUntilHoursBefore: number; feeType: 'NIGHTS' | 'PERCENT' | 'FIXED'; feeValue: number }

/** Where a booking applies a policy. Every condition is optional; a policy applies when all the ones it sets are met. */
export interface PolicyConditions {
  sources?: Source[];
  roomTypeIds?: string[];
  ratePlanIds?: string[];
  refundability?: 'NON_REFUNDABLE' | 'FLEXIBLE';
  minNights?: number; maxNights?: number;
  minRooms?: number; maxRooms?: number;
  /** The booking's value before tax, in minor units. */
  minValueMinor?: string; maxValueMinor?: string;
  /** Days from the day it is booked to arrival: 0 is a same-day booking. */
  minLeadDays?: number; maxLeadDays?: number;
  /** Arrival between these dates, inclusive: a peak season or a special event. */
  arrivalFrom?: string; arrivalTo?: string;
  companyIds?: string[];
  guestClasses?: GuestClass[];
  /** The booking's risk when it is made (see bookingRisk): a policy for risky bookings, such as a deposit at once. */
  riskLevels?: RiskLevel[];
}

export type GuaranteeMethod = 'NONE' | 'FIRST_NIGHT' | 'NIGHTS' | 'FIXED' | 'PERCENT' | 'FULL' | 'PER_ROOM' | 'SCHEDULE' | 'CARD_GUARANTEE' | 'CARD_PREAUTH' | 'CORPORATE_CREDIT';
/** When an advance is due: hours after booking, when free cancellation ends, or days before arrival. */
export type DueRule = { at: 'BOOKING'; withinHours: number } | { at: 'FREE_CANCEL_END'; withinHours?: number } | { at: 'BEFORE_ARRIVAL'; days: number };
export interface Stage { percentBp: number; due: DueRule }
export interface PolicyRequirement {
  method: GuaranteeMethod;
  nights?: number;
  /** FIXED (for the booking) or PER_ROOM (each room), in minor units. */
  amountMinor?: string;
  /** PERCENT, in basis points (2500 = 25%). */
  percentBp?: number;
  /** SCHEDULE: instalments as a share of the stay; the first is the guarantee. */
  stages?: Stage[];
  due: DueRule;
  /** A guest who books after the due time has already passed gets this many hours. Default 2. */
  lateBookingHours?: number;
}
export interface PaymentPolicy {
  id: string; key: string; version: number;
  /** Null: every branch of the business. */
  propertyId: string | null;
  name: string; priority: number;
  conditions: PolicyConditions; requirement: PolicyRequirement;
  publishedAt: string;
}

/** Who takes the money for bookings from one OTA, and what the hotel may do. Set per branch by a manager who has read that OTA's terms. */
export interface ChannelProfile {
  source: Source;
  /** OTA_COLLECTS: the OTA charges the guest and pays the hotel (nothing is asked of the guest). PROPERTY_COLLECTS: the guest pays the hotel. VIRTUAL_CARD: the OTA charges the guest and sends a card the hotel charges outside Stay360 (nothing is asked of the guest either). */
  collection: 'OTA_COLLECTS' | 'PROPERTY_COLLECTS' | 'VIRTUAL_CARD';
  /** Whether the hotel may send this OTA's guests a payment link. UNCONFIRMED until someone records having read the terms. */
  offPlatformRequests: 'ALLOWED' | 'NOT_ALLOWED' | 'UNCONFIRMED';
  /** Hours the OTA gives a guest to replace a card reported invalid. */
  cardReplacementHours: number;
  /** Hours after the planned arrival within which a no-show must be reported to the OTA. */
  noShowReportHours: number;
  /** Whether a cancellation must be accepted by the OTA before rooms are released. Always true for an OTA. */
  cancellationNeedsConfirmation: boolean;
}

/** One room of a booking, as the engine needs it. */
export interface LineFacts {
  roomTypeId: string; ratePlanId: string; arrival: string; departure: string;
  /** Each night's price after discount, before tax. */
  nights: bigint[];
  totalMinor: bigint;
  /** What the rate plan's own deposit rule asks for this room (how it worked before policies). */
  rateDepositMinor: bigint;
  rateDueWithinHours?: number | null;
  cancellation: CancellationRule | null;
  noShowFeeMinor: bigint;
  /** The instant of check-in on the arrival date, in the hotel's clock. */
  checkInMs: number;
}
export interface BookingFacts {
  propertyId: string; source: Source;
  /** The built-in source that one the business added counts as: a policy for it is for this one too. */ reportsAs?: Source;
  channel: Channel; companyId: string | null; guestClasses: GuestClass[];
  currency: string;
  /** The hotel's business date when booked, and the instant. */
  bookedOn: string; bookedAtMs: number;
  arrival: string; firstCheckInMs: number;
  leadDays: number;
  lines: LineFacts[];
  /** The booking's risk when it is made; absent where the plan has no risk levels (a policy aimed at risk levels then never applies). */
  risk?: Risk;
}

export interface Explanation { code: string; params?: Record<string, string | number | null> }
/** What a booking is held to. Stored with it and never recomputed from later policies. */
export interface TermsSnapshot {
  basis: 'RATE_PLAN' | 'POLICY';
  policy: { id: string; key: string; version: number; name: string } | null;
  method: GuaranteeMethod;
  /** Who pays whom. */
  responsibility: 'GUEST_PAYS_PROPERTY' | 'PAY_AT_PROPERTY' | 'OTA_COLLECTED' | 'COMPANY_BILLED' | 'PAY_AT_CHECK_IN';
  guarantee: 'NONE' | 'COMPANY' | 'OTA_PREPAID';
  /** The booking is unguaranteed until the advance arrives. */
  needsGuarantee: boolean;
  currency: string;
  requiredMinor: string; perLineMinor: string[];
  dueAt: string | null;
  /** The guest is not asked before this instant. */
  requestFrom: string | null;
  stages: Array<{ amountMinor: string; dueAt: string }>;
  refundability: 'NON_REFUNDABLE' | 'FLEXIBLE';
  freeCancelUntil: string | null;
  /** The most a no-show can cost the guest, from the rates' own rules. */
  maxNoShowFeeMinor: string;
  channel: { source: Source; collection: ChannelProfile['collection'] | null; offPlatformRequests: ChannelProfile['offPlatformRequests'] | null; restrictions: string[] };
  explanation: Explanation[];
  evaluatedAt: string;
  /** The risk the booking carried when it was made, with its reasons. Absent for bookings made before risk was scored, or without risk levels in the plan. */
  risk?: Risk;
}
