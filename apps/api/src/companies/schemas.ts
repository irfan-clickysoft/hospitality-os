import { z } from 'zod';
import { patchOf } from '../common/validate.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { money } from '../folio/schemas.js';

const text = (max: number) => z.string().trim().max(max);
const reason = z.string().trim().min(3).max(300);

export const CreateCompany = z.object({
  name: z.string().trim().min(2).max(160), ntn: text(40).nullish(), strn: text(40).nullish(), address: text(400).nullish(),
  contactName: text(120).nullish(), contactPhone: text(40).nullish(), contactEmail: z.string().trim().email().max(160).nullish(),
  creditLimit: money.default('0'), termsDays: z.number().int().min(0).max(365).default(30), notes: text(500).nullish(),
});
/** Changing the credit limit or the payment terms is a second-factor action. */
export const UpdateCompany = patchOf(CreateCompany);
export const SetStatus = z.object({ status: z.enum(['ACTIVE', 'ON_HOLD', 'ARCHIVED']), reason: reason.optional() })
  .refine((v) => v.status === 'ACTIVE' || !!v.reason, { message: 'Give a reason', path: ['reason'] });
export const ListCompanies = z.object({ q: z.string().trim().max(80).optional(), status: z.enum(['ACTIVE', 'ON_HOLD', 'ARCHIVED']).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) });

export const BillToCompany = z.object({
  companyId: uuid.optional(), amount: money.optional(), note: text(300).nullish(),
  /** A bill window of the stay (15.02) instead of its own bill; its company is the default. */
  folioId: uuid.optional(),
  /** Needed to bill above the credit limit or while the company is on hold: a manager's decision, with a reason. */
  override: z.object({ reason }).optional(),
});
export const VoidItem = z.object({ reason });

export const RecordReceipt = z.object({
  method: z.enum(['BANK_TRANSFER', 'CHEQUE', 'PAY_ORDER', 'WALLET']), amount: money, reference: z.string().trim().min(3).max(80), counterparty: text(120).nullish(),
  receivedOn: businessDate, note: text(300).nullish(),
  /** Tax the company withheld from this payment. It settles what is owed too, and needs the certificate or challan number. */
  withheld: money.default('0'), withholdingRef: text(80).nullish(),
  applyTo: z.array(uuid).max(200).default([]), paymentAccountId: uuid.nullish(),
  /** A cheque or pay order: the bank it is drawn on, the date written on it, and the day it was paid into the account above (left out while the hotel still holds it). */
  drawnOn: z.string().trim().min(2).max(80).nullish(), chequeDate: businessDate.nullish(), depositedOn: businessDate.nullish(), expectedOn: businessDate.nullish(),
});
/** `clearedOn`: the day the bank statement shows a cheque's money. `returned`: the bank sent the cheque back unpaid. */
/** accountId: the account the person deciding saw a cheque or pay order paid into. Saying it arrived, or came back, needs it, so a change made after they looked is not approved unseen. */
export const VerifyReceipt = z.object({ approve: z.boolean(), note: text(300).nullish(), clearedOn: businessDate.nullish(), returned: z.boolean().optional(), accountId: uuid.nullish() });
export const DepositReceipt = z.object({ depositedOn: businessDate, paymentAccountId: uuid.nullish(), expectedOn: businessDate.nullish() });
export const ClearingQuery = z.object({ depositedOn: businessDate, drawnOn: z.string().trim().max(80).optional(), accountId: uuid.optional() });
export const StatementQuery = z.object({ from: businessDate.optional(), to: businessDate.optional() });
export const AgingQuery = z.object({ asOf: businessDate.optional() });
export const IdParam = z.object({ id: uuid });
