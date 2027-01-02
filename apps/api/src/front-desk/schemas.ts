import { DiscountReason } from '../discounts/schemas.js';
import { z } from 'zod';
import { RecordPayment, money } from '../folio/schemas.js';
import { DOCUMENT_KEYS, GUEST_TYPES } from '../registration/rules.js';
import { Address, CreateGuest } from '../guests/schemas.js';
import { businessDate, uuid } from '../property-setup/schemas.js';

export const Occupant = z.object({
  fullName: z.string().trim().min(2).max(160),
  isPrimary: z.boolean().default(false),
  ageGroup: z.enum(['ADULT', 'CHILD']).default('ADULT'),
  /** Children, and family members covered by one ID, may have none. The main guest's is required (checked with the booking, not here). */
  idType: z.enum(['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'STATE_ID', 'OTHER']).nullish(),
  idNumber: z.string().trim().max(40).nullish(),
  nationality: z.string().regex(/^[A-Za-z]{2}$/, 'two-letter country code like PK').transform((v) => v.toUpperCase()).nullish(),
  idExpiry: businessDate.nullish(),
  /** The kind of guest, which decides the documents asked for; worked out from the card if not given. */
  guestType: z.enum(GUEST_TYPES).nullish(),
  /** For each document: seen, or not available with the reason. */
  documents: z.partialRecord(z.enum(DOCUMENT_KEYS), z.object({ state: z.enum(['SEEN', 'NOT_AVAILABLE']), note: z.string().trim().max(200).nullish() })).default({}),
  /** The foreign-guest record kept under the Foreigners Act. */
  foreign: z.object({
    passportIssuePlace: z.string().trim().max(120).nullish(), visaType: z.string().trim().max(80).nullish(), stayExpiry: businessDate.nullish(), entryDate: businessDate.nullish(), entryPort: z.string().trim().max(120).nullish(),
    localAddress: z.string().trim().max(300).nullish(), nextDestination: z.string().trim().max(160).nullish(), froInstruction: z.boolean().nullish(), formCRef: z.string().trim().max(80).nullish(),
    residentialPermitRef: z.string().trim().max(80).nullish(), remarks: z.string().trim().max(500).nullish(),
  }).nullish(),
  /** Which other person on the card is this child's accompanying adult (their position in the list, from 0). */
  guardianIndex: z.number().int().min(0).max(11).nullish(),
  /** How a companion is related to the main guest (spouse, child, friend…). */
  relationship: z.string().trim().max(40).nullish(),
  /** Use the identity document this guest showed on an earlier stay (the main guest only; it must not have expired). Send no type or number with it. */
  useIdOnFile: z.boolean().default(false),
  /** This person is from the guest's pre-check-in (their position in it, from 0): the ID number they sent is used. Send no type or number with it. */
  fromPreCheckin: z.number().int().min(0).max(11).nullish(),
});
export const Occupants = z.array(Occupant.refine((o) => !!o.idNumber === !!o.idType, { message: 'Give both the type and the number of the ID, or neither', path: ['idNumber'] })).min(1).max(12);

export const CheckIn = z.object({
  roomId: uuid.optional(),
  occupants: Occupants,
  purposeOfVisit: z.string().trim().max(80).nullish(),
  /** Put the guest in a room that is not marked clean. Needs the override permission and a fresh second factor. */
  allowNotReady: z.boolean().default(false),
  complianceApproval: z.object({ reason: z.string().trim().min(3).max(300) }).optional(),
});
/** How a same-day early departure is charged: by the property's short-stay rule, a whole night, or an amount the desk chooses (zero waives it; needs the override-rate permission and a reason). */
export const ShortStay = z.object({ mode: z.enum(['RULE', 'FULL_NIGHT', 'CUSTOM']), amount: money.optional(), reason: z.string().trim().min(3).max(300).optional() })
  .refine((v) => v.mode !== 'CUSTOM' || (v.amount !== undefined && !!v.reason), { message: 'Give the amount and the reason', path: ['amount'] });
export const CheckOut = z.object({
  shortStay: ShortStay.optional(),
  /** While the night audit is late: the date the guest really left, when they had gone before last night. It takes a night off the bill, so it needs the rate override permission and a reason. */
  leftOn: businessDate.optional(),
  reason: z.string().min(3).max(300).optional(),
  /** Let the guest leave with an unpaid or overpaid folio. Needs the checkout-with-balance permission and a fresh second factor. */
  balanceReason: z.string().min(3).max(300).optional(),
});
/** Charge or waive an early check-in / late checkout fee. Without an amount, the fee the property's steps suggest is charged. */
export const TimingFeeDecision = z.object({ kind: z.enum(['EARLY_CHECKIN', 'LATE_CHECKOUT']), action: z.enum(['CHARGE', 'WAIVE']), amount: money.optional(), reason: z.string().trim().max(300).optional() }).strict();
export const TimingFeeQuery = z.object({ kind: z.enum(['EARLY_CHECKIN', 'LATE_CHECKOUT']) });
export const UndoCheckIn = z.object({ reason: z.string().min(3).max(300) });
/** More nights for a guest in the house: the new departure date. The extra nights keep the guest's price: the same share off the rate as their last night had (a guest given
 *  7,000 off a 14,000 room pays 7,000 a night for the extra nights too). keepPrice false charges today's rate instead. A discount given here
 *  (a percentage, or an amount off each night) prices the extra nights instead, in the same step as the extension: both happen or neither does. */
export const ExtendStay = z.object({
  departure: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), keepPrice: z.boolean().default(true),
  /** another room of the same type, when the guest's own is wanted for the extra nights: they move there today */
  roomId: uuid.optional(), allowNotReady: z.boolean().default(false),
  discount: z.object({ kind: z.enum(['PCT', 'OFF']), value: z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'a number'), reason: DiscountReason }).strict().optional(),
}).strict();
/**
 * A guest whose group booking ends stays on in a booking of their own: from the last day of the group booking to `departure`, in the same room, on their own bill.
 * The group booking stays as it was. The nights start at today's rate; `price: 'GROUP'` charges what the guest paid a night in the group instead,
 * and a discount (a percentage, or an amount off each night) can be given instead of either, within the person's discount limit.
 */
const StayOnPrice = z.enum(['RATE', 'GROUP']);
const Amount = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'a number');
export const StayOn = z.object({
  departure: businessDate, price: StayOnPrice.default('RATE'),
  discount: z.object({ kind: z.enum(['PCT', 'OFF']), value: Amount, reason: DiscountReason }).strict().optional(),
}).strict();
export const StayOnPreview = z.object({ departure: businessDate, price: StayOnPrice.default('RATE'), discountKind: z.enum(['PCT', 'OFF']).optional(), discountValue: Amount.optional() }).strict();
/** On the last day of a group booking, the guest moves onto the booking of their own that continues it, in the same room: the group room is checked out and the new booking checked in, in one step. */
export const Changeover = z.object({ complianceApproval: z.object({ reason: z.string().trim().min(3).max(300) }).optional() }).strict();
export const MoveRoom = z.object({ roomId: uuid, reason: z.string().min(3).max(300), allowNotReady: z.boolean().default(false), changeRoomType: z.boolean().default(false) });
/** A price change for the rest of a checked-in stay: every night from `from` to departure gets a percentage off (PCT), is charged an agreed
 *  nightly price, higher or lower than the rate (PRICE), has an amount taken off each night (OFF), or is raised by a percentage (RAISE_PCT; a manager only). After a move to another room type: ADD / LESS put an amount on / take an amount off the price each night now has; NEW_RATE charges the new room type's own rate (value = % off it); NEW_RATE_OFF the same with an amount off. It replaces any discount those nights had; 0% takes it off again. Nights already on the bill are corrected there. */
export const StayDiscount = z.object({
  from: businessDate, kind: z.enum(['PCT', 'PRICE', 'RAISE_PCT', 'OFF', 'ADD', 'LESS', 'NEW_RATE', 'NEW_RATE_OFF']), value: z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'a number'), reason: DiscountReason,
}).strict();
/** The guest's signature drawn on screen: a small PNG as a data address. */
export const SignCard = z.object({ name: z.string().trim().min(2).max(160), accepted: z.literal(true), signature: z.string().max(250_000).regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'a PNG picture') }).strict();
export const WalkIn = z.object({
  guestId: uuid.optional(), guest: CreateGuest.optional(),
  roomTypeId: uuid, nights: z.number().int().min(1).max(60).default(1),
  /** Left out: today. Given only while the night audit is late, for a guest who came in last night and is entered in the morning. */
  arrival: businessDate.optional(),
  adults: z.number().int().min(1).max(20).default(2), children: z.number().int().min(0).max(20).default(0), extraBeds: z.number().int().min(0).max(5).default(0),
  ratePlanId: uuid.optional(), companyId: uuid.nullish(), roomId: uuid.optional(),
  occupants: Occupants, purposeOfVisit: z.string().trim().max(80).nullish(),
  /** The commission agent who brought the guest. */
  agentId: uuid.nullish(),
  /** A signed quote for this room with a negotiated discount or agreed price (from the quotes search). Without it the walk-in rate is charged. */
  quoteToken: z.string().max(2000).optional(), discountReason: DiscountReason.optional(),
  allowNotReady: z.boolean().default(false), complianceApproval: z.object({ reason: z.string().trim().min(3).max(300) }).optional(),
  notesInternal: z.string().max(2000).nullish(), specialRequests: z.string().max(2000).nullish(),
  /** Where a guest already on file lives now. A new guest's address is given with the guest. */
  guestAddress: Address.optional(),
  /** The registration card signed on the screen, and what the guest pays now. Each is part of the same step: if one cannot be done, nothing is. */
  signature: SignCard.optional(), payment: RecordPayment.optional(),
}).refine((v) => !v.guestAddress || !!v.guestId, { message: 'give a new guest\'s address with the guest', path: ['guestAddress'] }).refine((v) => (v.guestId ? 1 : 0) + (v.guest ? 1 : 0) === 1, { message: 'provide either guestId or guest' });
export const HousekeepingStatus = z.object({ status: z.enum(['CLEAN', 'DIRTY', 'INSPECTED']) });
export const RackQuery = z.object({ from: businessDate.optional(), days: z.coerce.number().int().min(1).max(62).default(14) });
export const OccupantsQuery = z.object({ reveal: z.enum(['true', 'false']).default('false') });
