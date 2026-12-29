import { DISCOUNT_CODES } from '../discounts/reasons.js';
import { z } from 'zod';
import { businessDate } from '../property-setup/schemas.js';
import { MANUAL_CODES } from './txn-codes.js';

export const money = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 2500 or 2500.50');
const reason = z.string().trim().min(3).max(300);

export const ManualCharge = z.object({
  txnCode: z.enum(MANUAL_CODES), amount: money, quantity: z.number().min(0.001).max(9999).default(1),
  description: z.string().trim().min(2).max(120), note: z.string().max(300).nullish(),
});
export const DiscountPosting = z.object({ pct: z.number().min(0.01).max(100), reason, code: z.enum(DISCOUNT_CODES).optional() });
export const ReversePosting = z.object({ reason, /** the right amount before tax: a line for it takes the wrong one's place */ rightAmount: money.optional() });
/**
 * Cash in a foreign currency the branch takes (D6): what the guest hands over, the rate the desk showed them, and any change given back in the branch's
 * own currency. The payment is the cash at that rate less the change.
 */
export const ForeignCash = z.object({ currency: z.string().regex(/^[A-Z]{3}$/), amount: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'amount like 100 or 100.50'), rateId: z.string().uuid(), change: money.default('0') });
export const RecordPayment = z.object({
  kind: z.enum(['PAYMENT', 'DEPOSIT']).default('PAYMENT'), method: z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']), amount: money.optional(), foreign: ForeignCash.nullish(),
  reference: z.string().trim().min(3).max(80).nullish(), cardLast4: z.string().regex(/^\d{4}$/).nullish(), approvalCode: z.string().trim().max(40).nullish(),
  counterparty: z.string().trim().max(80).nullish(), note: z.string().max(300).nullish(), paymentAccountId: z.string().uuid().nullish(),
}).refine((x) => x.amount !== undefined || !!x.foreign, { message: 'amount is needed', path: ['amount'] });
export const VerifyPayment = z.object({ approve: z.boolean(), note: z.string().trim().max(300).nullish(),
  /** when rejecting: the same payment is already on the bill, so nobody has to do anything about it */ duplicate: z.boolean().default(false) });
export const VoidPayment = z.object({ reason });
export const RefundPayment = z.object({
  amount: money, reason, method: z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']).optional(),
  counterparty: z.string().trim().max(120).nullish(), reference: z.string().trim().max(80).nullish(), paymentAccountId: z.string().uuid().nullish(),
});
export const OpenSession = z.object({ openingFloat: money.default('0'), registerName: z.string().trim().min(1).max(60).default('Front desk'), note: z.string().trim().min(1).max(300).nullish() });
export const CashDrop = z.object({ amount: money, note: z.string().max(200).nullish() });
/** A foreign amount: up to three decimals, checked against the currency's own when it is read (D6). */
export const foreignAmount = z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'amount like 100 or 100.50');
const currency = z.string().regex(/^[A-Z]{3}$/);
export const CloseSession = z.object({ counted: money, note: z.string().max(300).nullish(),
  foreign: z.array(z.object({ currency, counted: foreignAmount })).max(20).default([]) });
export const ReviewSession = z.object({ note: z.string().trim().max(300).nullish() });
export const SessionsQuery = z.object({ status: z.enum(['OPEN', 'CLOSED', 'REVIEWED']).optional(), date: businessDate.optional(), limit: z.coerce.number().int().min(1).max(100).default(25) });
