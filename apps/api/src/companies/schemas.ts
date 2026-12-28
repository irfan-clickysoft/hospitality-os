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
  /** D5: a travel agent is a company record of its own kind, with an IATA number if it has one and the commission it earns. */
  kind: z.enum(['COMPANY', 'TRAVEL_AGENT']).default('COMPANY'),
  iataCode: z.string().trim().regex(/^\d{7,8}$/, 'An IATA number has 7 or 8 digits').nullish(),
  /** The agent's commission: a percentage of the room charge (or of the room and extras), paid by us against their invoice or kept by them out of what they pay us. Changing it is a second-factor action. */
  commission: z.object({ pct: z.number().min(0).max(100), settlement: z.enum(['WE_PAY', 'THEY_DEDUCT']), base: z.enum(['ROOM', 'ROOM_EXTRAS']).default('ROOM') }).strict().nullish(),
  /** Whether the agreement pays commission on cancellation and no-show fees too. */
  commissionOnFees: z.boolean().default(false),
});
/** Changing the credit limit or the payment terms is a second-factor action. */
export const UpdateCompany = patchOf(CreateCompany);
export const SetStatus = z.object({ status: z.enum(['ACTIVE', 'ON_HOLD', 'ARCHIVED']), reason: reason.optional() })
  .refine((v) => v.status === 'ACTIVE' || !!v.reason, { message: 'Give a reason', path: ['reason'] });
export const ListCompanies = z.object({ q: z.string().trim().max(80).optional(), status: z.enum(['ACTIVE', 'ON_HOLD', 'ARCHIVED']).optional(), kind: z.enum(['COMPANY', 'TRAVEL_AGENT']).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) });

export const BillToCompany = z.object({
  companyId: uuid.optional(), amount: money.optional(), note: text(300).nullish(),
  /** A bill window of the stay (15.02) instead of its own bill; its company is the default. */
  folioId: uuid.optional(),
  /** Needed to bill above the credit limit or while the company is on hold: a manager's decision, with a reason. */
  override: z.object({ reason }).optional(),
});
export const VoidItem = z.object({ reason });

export const RecordReceipt = z.object({
  method: z.enum(['BANK_TRANSFER', 'CHEQUE', 'WALLET']), amount: money, reference: z.string().trim().min(3).max(80), counterparty: text(120).nullish(),
  receivedOn: businessDate, note: text(300).nullish(),
  /** Tax the company withheld from this payment. It settles what is owed too, and needs the certificate or challan number. */
  withheld: money.default('0'), withholdingRef: text(80).nullish(),
  applyTo: z.array(uuid).max(200).default([]), paymentAccountId: uuid.nullish(),
});
export const VerifyReceipt = z.object({ approve: z.boolean(), note: text(300).nullish() });
export const StatementQuery = z.object({ from: businessDate.optional(), to: businessDate.optional() });
export const AgingQuery = z.object({ asOf: businessDate.optional() });
export const IdParam = z.object({ id: uuid });
