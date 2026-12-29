import { z } from 'zod';
import { CARD_FAILURES, RISK_FACTORS, SEGMENTS, VALIDATED_VIA } from '@hos/revenue-protect';

const SOURCES = ['WALK_IN', 'PHONE', 'WHATSAPP', 'WEBSITE', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER'] as const;
export const OTA_SOURCES = ['OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER'] as const;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'a date like 2026-12-31');
const instant = z.string().datetime({ offset: true });
const minor = z.string().regex(/^\d{1,13}$/, 'an amount in the smallest unit (paisa)');
const note = z.string().trim().max(1000);

// ───────────── follow-up ─────────────
export const CONTACT_OUTCOMES = ['ARRIVAL_CONFIRMED', 'PAYMENT_PROMISED', 'PAYMENT_HELP', 'NO_ANSWER', 'WRONG_CONTACT', 'CANCELLATION_REQUESTED', 'LATE_ARRIVAL', 'MANAGER_FOLLOW_UP'] as const;
export const Contact = z.object({
  how: z.enum(['PHONE', 'WHATSAPP', 'EMAIL', 'SMS', 'IN_PERSON']), outcome: z.enum(CONTACT_OUTCOMES),
  /** PAYMENT_PROMISED: when the guest said they would pay. */ promisedAt: instant.optional(),
  /** LATE_ARRIVAL: when the guest said they would arrive. */ arrivalAt: instant.optional(),
  taskId: z.string().uuid().optional(), note: note.optional(),
}).strict()
  .refine((c) => c.outcome !== 'PAYMENT_PROMISED' || !!c.promisedAt, { message: 'Say when the guest will pay', path: ['promisedAt'] })
  .refine((c) => c.outcome !== 'LATE_ARRIVAL' || !!c.arrivalAt, { message: 'Say when the guest will arrive', path: ['arrivalAt'] });
export const TaskDone = z.object({ how: z.enum(['EMAIL', 'WHATSAPP', 'PHONE', 'SMS', 'IN_PERSON', 'NOT_NEEDED']), note: note.optional() }).strict();
export const Exception = z.object({
  kind: z.enum(['WAIVE', 'EXTEND', 'REVOKE']), untilAt: instant.optional(),
  reasonCode: z.enum(['RETURNING_GUEST', 'CORPORATE_ARRANGEMENT', 'PAYMENT_PROBLEM', 'GUEST_IN_CONTACT', 'MANAGER_DISCRETION', 'OTHER']), note: z.string().trim().min(3).max(1000),
}).strict().refine((e) => (e.kind === 'EXTEND') === !!e.untilAt, { message: 'Give the new time only when giving more time', path: ['untilAt'] });

// ───────────── settings ─────────────
const Step = z.object({ key: z.string().regex(/^[a-z0-9-]{1,24}$/), action: z.enum(['REMIND', 'CALL', 'ESCALATE', 'FINAL_REMINDER', 'DEADLINE_REVIEW']), afterMinutes: z.number().int().min(0).max(43200).optional(), beforeDeadlineMinutes: z.number().int().min(0).max(43200).optional() }).strict();
export const FollowUp = z.object({
  active: z.boolean(), autoEmail: z.boolean(), minGapMinutes: z.number().int().min(15).max(1440),
  highValueMinor: minor, extendedStayNights: z.number().int().min(2).max(60),
  peak: z.array(z.object({ from: date, to: date, name: z.string().trim().max(60).optional() }).strict().refine((p) => p.from <= p.to, 'The period ends before it starts')).max(20),
  workflows: z.partialRecord(z.enum(SEGMENTS as [string, ...string[]]), z.array(Step).max(12)).default({}),
}).strict();
export const Risk = z.object({
  weights: z.partialRecord(z.enum(RISK_FACTORS as [string, ...string[]]), z.number().int().min(-100).max(100)).default({}),
  thresholds: z.object({ medium: z.number().int().min(1).max(500), high: z.number().int().min(1).max(500), critical: z.number().int().min(1).max(500) }).strict().refine((t) => t.medium < t.high && t.high < t.critical, 'Each level starts above the one before'),
  highValueMinor: minor, extendedStayNights: z.number().int().min(2).max(60), soonHours: z.number().int().min(1).max(168), unansweredHours: z.number().int().min(1).max(168),
  historyDays: z.number().int().min(30).max(1095).optional(), minSample: z.number().int().min(5).max(1000).optional(), highRatePct: z.number().int().min(1).max(100).optional(),
}).strict();
export const NoShow = z.object({ cutoffTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), graceMinutes: z.number().int().min(0).max(720) }).strict();
export const Settings = z.object({ followUp: FollowUp.optional(), risk: Risk.optional(), noShow: NoShow.optional() }).strict();
export const ChannelProfile = z.object({
  collection: z.enum(['OTA_COLLECTS', 'PROPERTY_COLLECTS', 'VIRTUAL_CARD']),
  offPlatformRequests: z.enum(['ALLOWED', 'NOT_ALLOWED', 'UNCONFIRMED']),
  cardReplacementHours: z.number().int().min(1).max(168), noShowReportHours: z.number().int().min(1).max(720),
  /** Where in the branch's contract with the OTA this was read. Needed to allow payment requests. */
  termsNote: z.string().trim().max(1000).nullish(),
}).strict().refine((p) => p.offPlatformRequests !== 'ALLOWED' || (p.termsNote ?? '').trim().length >= 3, { message: 'Say where in the contract it allows asking its guests for a payment', path: ['termsNote'] });

// ───────────── payment policies ─────────────
const Due = z.discriminatedUnion('at', [
  z.object({ at: z.literal('BOOKING'), withinHours: z.number().int().min(0).max(720) }).strict(),
  z.object({ at: z.literal('FREE_CANCEL_END'), withinHours: z.number().int().min(0).max(168).optional() }).strict(),
  z.object({ at: z.literal('BEFORE_ARRIVAL'), days: z.number().int().min(0).max(365) }).strict(),
]);
export const Requirement = z.object({
  method: z.enum(['NONE', 'FIRST_NIGHT', 'NIGHTS', 'FIXED', 'PERCENT', 'FULL', 'PER_ROOM', 'SCHEDULE', 'CARD_GUARANTEE', 'CARD_PREAUTH', 'CORPORATE_CREDIT']),
  nights: z.number().int().min(1).max(30).optional(), amountMinor: minor.optional(), percentBp: z.number().int().min(1).max(10000).optional(),
  stages: z.array(z.object({ percentBp: z.number().int().min(1).max(10000), due: Due }).strict()).max(6).optional(),
  due: Due, lateBookingHours: z.number().int().min(1).max(72).optional(),
}).strict();
export const Conditions = z.object({
  sources: z.array(z.enum(SOURCES)).max(SOURCES.length).optional(), roomTypeIds: z.array(z.string().uuid()).max(50).optional(), ratePlanIds: z.array(z.string().uuid()).max(50).optional(),
  refundability: z.enum(['NON_REFUNDABLE', 'FLEXIBLE']).optional(),
  minNights: z.number().int().min(1).max(365).optional(), maxNights: z.number().int().min(1).max(365).optional(),
  minRooms: z.number().int().min(1).max(100).optional(), maxRooms: z.number().int().min(1).max(100).optional(),
  minValueMinor: minor.optional(), maxValueMinor: minor.optional(),
  minLeadDays: z.number().int().min(0).max(730).optional(), maxLeadDays: z.number().int().min(0).max(730).optional(),
  arrivalFrom: date.optional(), arrivalTo: date.optional(),
  companyIds: z.array(z.string().uuid()).max(50).optional(),
  guestClasses: z.array(z.enum(['NEW', 'RETURNING', 'VIP', 'CORPORATE', 'PRIOR_NO_SHOW'])).max(5).optional(),
  riskLevels: z.array(z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])).min(1).max(3).optional(),
}).strict();
export const Policy = z.object({
  key: z.string().regex(/^[a-z0-9-]{2,40}$/, 'a short name of letters, digits and dashes'), name: z.string().trim().min(2).max(80),
  /** The whole business, or this branch only. */ allBranches: z.boolean().default(false),
  priority: z.number().int().min(-100).max(100).default(0), conditions: Conditions.default({}), requirement: Requirement, note: z.string().trim().max(1000).nullish(),
}).strict();
export const PolicyEdit = Policy.omit({ key: true, allBranches: true });
export const Simulate = z.object({
  roomTypeId: z.string().uuid(), ratePlanId: z.string().uuid(), arrival: date, departure: date, adults: z.number().int().min(1).max(20).default(2), rooms: z.number().int().min(1).max(10).default(1),
  source: z.enum(SOURCES), channel: z.enum(['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE', 'AGENT']), residency: z.enum(['RESIDENT', 'NON_RESIDENT']).default('RESIDENT'),
  companyId: z.string().uuid().nullish(), guestClasses: z.array(z.enum(['NEW', 'RETURNING', 'VIP', 'CORPORATE', 'PRIOR_NO_SHOW'])).max(5).default(['NEW']),
  /** A draft to try alongside the published policies. */ draftId: z.string().uuid().optional(),
}).strict();

// ───────────── OTA cases ─────────────
export const OpenCase = z.object({
  kind: z.enum(['INVALID_CARD', 'OTA_CANCELLATION', 'OTA_NO_SHOW', 'CHARGEBACK']),
  cardFailure: z.enum(CARD_FAILURES).optional(), validatedVia: z.enum(VALIDATED_VIA).optional(), evidence: z.string().trim().max(1000).optional(),
  amount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/).optional(), reason: z.string().trim().max(1000).optional(),
}).strict()
  .refine((c) => c.kind !== 'INVALID_CARD' || (!!c.cardFailure && !!c.validatedVia && (c.evidence ?? '').length >= 3), { message: 'Say how the card failed, how that was found, and what the terminal, provider or OTA tool said', path: ['cardFailure'] })
  .refine((c) => c.kind === 'INVALID_CARD' || (!c.cardFailure && !c.validatedVia), { message: 'Card details belong to an invalid-card case only', path: ['cardFailure'] })
  .refine((c) => c.kind !== 'CHARGEBACK' || !!c.amount, { message: 'Give the amount disputed', path: ['amount'] });
export const CaseStep = z.object({ step: z.string().regex(/^[A-Z_]{2,40}$/), outcome: z.string().regex(/^[A-Z_]{2,40}$/).optional(), reference: z.string().trim().min(2).max(120).optional(), note: note.optional() }).strict();
export const Period = z.object({ from: date, to: date }).strict().refine((p) => p.from <= p.to, 'The period ends before it starts');
