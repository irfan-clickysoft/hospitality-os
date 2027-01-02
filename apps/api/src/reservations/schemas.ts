import { CANCEL_CODES, INITIATORS } from './cancel-reasons.js';
import { DiscountReason } from '../discounts/schemas.js';
import { z } from 'zod';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { CreateGuest } from '../guests/schemas.js';

/** A time of day, 24-hour, as in the property's own clock. */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 14:30');
export const SOURCES = ['WALK_IN', 'PHONE', 'WHATSAPP', 'WEBSITE', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER'] as const;
const text = (n: number) => z.string().max(n).nullish();
/** A reference from outside (an OTA's booking number). Spaces around it do not count, and an empty one is none. */
const reference = z.string().trim().max(80).transform((v) => v || null).nullish();

export const MAX_HOLD_DAYS = 30;
export const CreateReservation = z.object({
  guestId: uuid.optional(),
  guest: CreateGuest.optional(),
  lines: z.array(z.object({ quoteToken: z.string().min(40).max(4000) })).min(1).max(10),
  source: z.enum(SOURCES),
  /** Why a discount on any of the rooms was given. Required when a room carries a discount (an approved discount brings its own). */
  discountReason: DiscountReason.optional(),
  /** A code from the business's market segments. Left out, it is filled in from the source, company or group. */
  marketSegment: z.string().trim().max(30).transform((v) => v || null).nullish(), externalRef: reference, companyId: uuid.nullish(),
  /** The commission agent who brought the guest, from the business's list. */
  agentId: uuid.nullish(),
  /** Hold the rooms as an OPTION (no payment yet) for half-hour steps, whole days, or until the end of a date — never past the arrival day. Omit to confirm now. */
  hold: z.object({
    minutes: z.number().int().min(30).max(4320).refine((m) => m % 30 === 0, 'Holds run in half-hour steps').optional(),
    days: z.number().int().min(1).max(MAX_HOLD_DAYS).optional(),
    untilDate: businessDate.optional(),
  }).strict().refine((h) => [h.minutes, h.days, h.untilDate].filter((x) => x !== undefined).length === 1, 'Give the hold as half-hours, days, or a date — one of them').optional(),
  /** A hold the guest pays for online: it becomes a confirmed booking by itself once the advance is in, and lapses like any hold if it is not (Revenue Protect). Only with `hold`. */
  confirmOnPayment: z.boolean().optional(),
  /** A manager's approval (with a reason) for a booking that a compliance rule holds for approval. */
  complianceApproval: z.object({ reason: z.string().trim().min(3).max(300) }).optional(),
  notesInternal: text(2000), notesGuest: text(2000), specialRequests: text(2000), expectedArrival: hhmm.optional(),
  /** The booking this one was copied from (same property). The copy is priced afresh and carries no money from it; both histories record the copy. */
  copiedFrom: uuid.optional(),
  /** Rooms this person held while making the booking (A7): they are given back as the booking takes its own. */
  holdIds: z.array(uuid).max(10).optional(),
}).refine((v) => (v.guestId ? 1 : 0) + (v.guest ? 1 : 0) === 1, { message: 'provide either guestId or guest' });

export const UpdateReservation = z.object({ source: z.enum(SOURCES).optional(), expectedArrival: z.union([hhmm, z.literal(''), z.null()]).optional(), notesInternal: text(2000), notesGuest: text(2000), specialRequests: text(2000), externalRef: reference, marketSegment: z.string().trim().min(1).max(30).optional(), /** null takes the agent off */ agentId: uuid.nullable().optional(), version: z.number().int() });
export const ModifyLine = z.object({
  arrival: businessDate.optional(), departure: businessDate.optional(), roomTypeId: uuid.optional(),
  adults: z.number().int().min(1).max(20).optional(), children: z.number().int().min(0).max(20).optional(), extraBeds: z.number().int().min(0).max(5).optional(),
  /** Keep the originally quoted nightly prices (e.g. a complimentary upgrade). Needs the rate-override permission. */
  keepRate: z.boolean().default(false), reason: z.string().min(3).max(300), version: z.number().int(),
});
/** `code` is the standard reason and `initiator` who started it (worked out from the reason when not given); the reason text is the note. */
const initiator = z.enum(INITIATORS);
export const CancelReservation = z.object({ reason: z.string().min(3).max(300), code: z.enum(CANCEL_CODES).optional(), initiator: initiator.optional(), waiveFee: z.boolean().default(false), lineIds: z.array(uuid).max(10).optional() });
/** `lineIds`: the rooms that did not arrive; without it, every room of the booking that is still active. */
export const NoShow = z.object({ reason: z.string().min(3).max(300).default('Guest did not arrive'), code: z.enum(CANCEL_CODES).optional(), initiator: initiator.optional(), waiveFee: z.boolean().default(false), lineIds: z.array(uuid).min(1).max(10).optional() });
/** `lineIds`: only these rooms come back (a guest marked as a no-show who came after all); without it, every cancelled or no-show room of the booking. */
export const Reinstate = z.object({ reason: z.string().min(3).max(300), lineIds: z.array(z.uuid()).min(1).max(50).optional() });
export const WaiveFee = z.object({ reason: z.string().trim().min(3).max(300) });
export const Confirm = z.object({ reason: z.string().max(300).nullish() });
export const AssignRoom = z.object({ roomId: uuid });
export const AvailableRoomsQuery = z.object({ roomTypeId: uuid.optional(), arrival: businessDate, departure: businessDate, guestId: uuid.optional(), bedWish: z.enum(['TWIN', 'DOUBLE']).optional() });
export const ListQuery = z.object({
  status: z.enum(['OPTION', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT', 'CANCELLED', 'NO_SHOW']).optional(), view: z.enum(['arrivals', 'departures', 'in-house']).optional(), date: businessDate.optional(),
  arrivalFrom: businessDate.optional(), arrivalTo: businessDate.optional(), q: z.string().max(80).optional(), source: z.enum(SOURCES).optional(), segment: z.string().trim().min(1).max(30).optional(), atRisk: z.enum(['true', 'false']).optional(),
  /** Only the bookings a travel agent brought (D5). */
  agentId: uuid.optional(),
  /** Only this guest's bookings, the latest first. */
  guestId: uuid.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25), cursor: z.string().max(200).optional(),
});
