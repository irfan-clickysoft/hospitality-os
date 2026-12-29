import { z } from 'zod';
import { patchOf } from '../common/validate.js';
import { businessDate, uuid } from '../property-setup/schemas.js';

/** Money on the wire is a decimal string ("12500.00"), never a float. */
export const money = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 12500 or 12500.00');
const channel = z.enum(['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE', 'AGENT']);
const hoursRule = z.object({ freeUntilHoursBefore: z.number().int().min(0).max(24 * 60), feeType: z.enum(['NIGHTS', 'PERCENT', 'FIXED']), feeValue: z.number().int().min(0).max(10_000_000) });
const noShow = z.object({ feeType: z.enum(['NIGHTS', 'PERCENT', 'FIXED']), feeValue: z.number().int().min(0).max(10_000_000) });
const deposit = z.object({ type: z.enum(['NIGHTS', 'PERCENT', 'FIXED']), value: z.number().int().min(0).max(10_000_000), dueWithinHours: z.number().int().min(1).max(24 * 30).optional() });

const planBase = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{2,24}$/), name: z.string().min(2).max(80), description: z.string().max(1000).nullish(),
  mealPlan: z.enum(['ROOM_ONLY', 'BREAKFAST', 'HALF_BOARD', 'FULL_BOARD']).default('ROOM_ONLY'),
  audience: z.enum(['PUBLIC', 'CORPORATE', 'AGENT', 'MEMBER']).default('PUBLIC'), residency: z.enum(['ANY', 'RESIDENT', 'NON_RESIDENT']).default('ANY'),
  channels: z.array(channel).min(1).default(['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE', 'AGENT']), companyIds: z.array(uuid).max(500).default([]),
  minLos: z.number().int().min(1).max(365).default(1), maxLos: z.number().int().min(1).max(365).nullish(),
  minAdvanceDays: z.number().int().min(0).max(730).default(0), maxAdvanceDays: z.number().int().min(0).max(730).nullish(),
  extraBed: money.default('0'), extraAdultMeal: money.default('0'), extraChildMeal: money.default('0'),
  cancellationRule: hoursRule.nullish(), noShowRule: noShow.nullish(), depositRule: deposit.nullish(),
  validFrom: businessDate.nullish(), validTo: businessDate.nullish(), sortOrder: z.number().int().default(0),
  /** Only quoted when a promotion code that opens it is given (A7). */
  promoOnly: z.boolean().optional(),
  /** The prices entered include tax (D1 slice 4). Set on a base plan; a plan derived from it follows it. */
  pricesIncludeTax: z.boolean().optional(),
  /** Stays on this rate earn commission (D5); false: none, whoever booked them. */
  commissionable: z.boolean().optional(),
  /** This rate's own commission percentage, in place of the travel agent's or the booking source's (D5); null: theirs. */
  commissionPct: z.number().min(0).max(100).multipleOf(0.01).nullish(),
  derive: z.discriminatedUnion('type', [
    z.object({ parentPlanId: uuid, type: z.literal('PERCENT'), value: z.number().int().min(-9000).max(100000), roundTo: money.default('1') }),   // basis points: 2500 = +25%
    z.object({ parentPlanId: uuid, type: z.literal('FIXED'), value: z.string().regex(/^-?\d{1,9}(\.\d{1,2})?$/), roundTo: money.default('1') }),
  ]).nullish(),
});
export const CreatePlan = planBase.refine((v) => !v.maxLos || v.maxLos >= v.minLos, 'maxLos must be ≥ minLos')
  .refine((v) => !v.validFrom || !v.validTo || v.validTo >= v.validFrom, 'validTo must be on/after validFrom')
  .refine((v) => v.audience !== 'MEMBER' || v.companyIds.length === 0, 'A rate for loyalty members is not tied to companies or agents')
  ;
export const UpdatePlan = patchOf(planBase).extend({ status: z.enum(['ACTIVE', 'INACTIVE']).optional(), version: z.number().int() });

export const SetBaseRates = z.object({ items: z.array(z.object({
  roomTypeId: uuid, amount: money, weekendAmount: money.nullish(), extraAdult: money.default('0'), extraChild: money.default('0'),
})).min(1).max(100) });
export const CreateSeason = z.object({
  name: z.string().min(2).max(60), startDate: businessDate, endDate: businessDate, priority: z.number().int().min(0).max(100).default(0),
  values: z.array(z.object({ roomTypeId: uuid, amount: money, weekendAmount: money.nullish() })).min(1).max(100),
}).refine((v) => v.endDate > v.startDate, 'endDate must be after startDate');
export const SetOverrides = z.object({
  roomTypeId: uuid, from: businessDate, to: businessDate /* exclusive */, amount: money, dryRun: z.boolean().default(false), confirmWarnings: z.boolean().default(false),
}).refine((v) => v.to > v.from, 'to must be after from');
export const CreateRestriction = z.object({
  roomTypeId: uuid.nullish(), startDate: businessDate, endDate: businessDate, minLos: z.number().int().min(1).max(365).nullish(), maxLos: z.number().int().min(1).max(365).nullish(),
  closedToArrival: z.boolean().default(false), closedToDeparture: z.boolean().default(false), stopSell: z.boolean().default(false),
  minAdvanceDays: z.number().int().min(0).max(730).nullish(), maxAdvanceDays: z.number().int().min(0).max(730).nullish(), note: z.string().max(200).nullish(),
}).refine((v) => v.endDate > v.startDate, 'endDate must be after startDate')
  .refine((v) => v.minLos || v.maxLos || v.closedToArrival || v.closedToDeparture || v.stopSell || v.minAdvanceDays || v.maxAdvanceDays, 'a restriction must restrict something');
export const CalendarQuery = z.object({ planId: uuid, from: businessDate, to: businessDate });
export const QuoteRequest = z.object({
  arrival: businessDate, departure: businessDate, adults: z.number().int().min(1).max(20), children: z.number().int().min(0).max(20).default(0), extraBeds: z.number().int().min(0).max(5).default(0),
  channel: channel.default('DIRECT'), residency: z.enum(['RESIDENT', 'NON_RESIDENT']).default('RESIDENT'), companyId: uuid.nullish(),
  /** The travel agent the booking comes through (D5). Its contracted agent rates open to it. */
  agentId: uuid.nullish(),
  /** The member number of the guest (D9): rates sold to members only open to an open membership. The booking is then made for that member. */
  memberNo: z.string().trim().toUpperCase().regex(/^[A-Z]{1,4}[0-9]{7}$/, 'A member number like SB0000018').optional(),
  /** Show the prices in the guest's currency too, at today's rate (D6). The bill stays in the branch's currency. */
  currency: z.string().regex(/^[A-Z]{3}$/, 'a currency code such as USD').optional(),
  roomTypeId: uuid.nullish(), discountPct: z.number().min(0).max(100).default(0),
  /** Quote a room for a group's guest: the rooms its block is holding count as available to this quote. */
  groupId: uuid.optional(),
  /** A different discount for particular nights (a last-minute first night at 40%, the next nights at 10%). Nights not listed use discountPct. */
  nightDiscounts: z.array(z.object({ date: businessDate, pct: z.number().min(0).max(100) })).max(90).default([]), includeUnavailable: z.boolean().default(false),
  /** A fixed amount off the price of the stay for one room (instead of a percentage), e.g. 5000 off a 70000 stay. */
  discountAmount: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 2500 or 2500.50').optional(),
  /** An agreed price for the whole stay of one room (what the guest will pay for all nights), instead of a discount. Never raises the price. */
  agreedTotal: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 60000').optional(),
  /** An agreed price for particular nights (e.g. the first night at 9,000, the others at the normal rate). Never raises a night's price. */
  nightPrices: z.array(z.object({ date: businessDate, price: z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 9000') })).max(90).default([]),
  /** A manager's approval for a discount above what you may give; it only fits the same dates, guests, room and discount. */
  approvalId: uuid.optional(),
  /** A promotion code: opens the plans it names, at its discount (A7). */
  promoCode: z.string().trim().toUpperCase().regex(/^[A-Z0-9_-]{3,24}$/, 'A promotion code is 3 to 24 letters or digits').optional(),
}).refine((v) => v.departure > v.arrival, 'departure must be after arrival')
  .refine((v) => [v.discountAmount ? 1 : 0, v.agreedTotal ? 1 : 0, v.nightPrices.length > 0 ? 1 : 0, v.discountPct > 0 || v.nightDiscounts.length > 0 ? 1 : 0].reduce((a, b) => a + b, 0) <= 1, 'Give the discount as a percentage, per night, an amount off, or an agreed price — one of them');

export const RateChangeDecision = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }).strict();
