/**
 * Payment assurance: how safe the money for a booking is. Separate from the booking's own status. A confirmed OTA booking stays confirmed whatever this says:
 * an unpaid advance is a reason for a person to follow up, never a reason for the system to cancel.
 *
 * Derived from the records every time, never stored, so it cannot disagree with them. The order of the checks is the order of the rules below.
 */
export type AssuranceStatus =
  | 'NOT_REQUIRED' | 'SCHEDULED' | 'DEPOSIT_PENDING' | 'LINK_SENT' | 'PAYMENT_IN_PROGRESS' | 'UNDER_REVIEW' | 'PARTIALLY_PAID' | 'PAYMENT_FAILED' | 'OVERDUE'
  | 'SECURED' | 'FULLY_PAID' | 'EXCEPTION_APPROVED' | 'OTA_COLLECTED' | 'CORPORATE_CREDIT' | 'REFUND_PENDING' | 'REFUNDED' | 'DISPUTED';

export const ASSURANCE_STATUSES: readonly AssuranceStatus[] = ['NOT_REQUIRED', 'SCHEDULED', 'DEPOSIT_PENDING', 'LINK_SENT', 'PAYMENT_IN_PROGRESS', 'UNDER_REVIEW', 'PARTIALLY_PAID', 'PAYMENT_FAILED', 'OVERDUE',
  'SECURED', 'FULLY_PAID', 'EXCEPTION_APPROVED', 'OTA_COLLECTED', 'CORPORATE_CREDIT', 'REFUND_PENDING', 'REFUNDED', 'DISPUTED'];
/** The money the booking needs has not arrived: a person may have to act. */
export const OUTSTANDING: readonly AssuranceStatus[] = ['SCHEDULED', 'DEPOSIT_PENDING', 'LINK_SENT', 'PAYMENT_IN_PROGRESS', 'PARTIALLY_PAID', 'PAYMENT_FAILED', 'OVERDUE'];
export const SECURE: readonly AssuranceStatus[] = ['SECURED', 'FULLY_PAID', 'EXCEPTION_APPROVED', 'OTA_COLLECTED', 'CORPORATE_CREDIT', 'NOT_REQUIRED'];
export type Tone = 'ok' | 'info' | 'warn' | 'danger' | 'neutral';
export const TONE: Record<AssuranceStatus, Tone> = {
  NOT_REQUIRED: 'neutral', SCHEDULED: 'info', DEPOSIT_PENDING: 'warn', LINK_SENT: 'info', PAYMENT_IN_PROGRESS: 'info', UNDER_REVIEW: 'warn', PARTIALLY_PAID: 'warn', PAYMENT_FAILED: 'danger', OVERDUE: 'danger',
  SECURED: 'ok', FULLY_PAID: 'ok', EXCEPTION_APPROVED: 'ok', OTA_COLLECTED: 'ok', CORPORATE_CREDIT: 'ok', REFUND_PENDING: 'warn', REFUNDED: 'neutral', DISPUTED: 'danger',
};

export interface AssuranceInput {
  bookingStatus: 'OPTION' | 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED' | 'NO_SHOW';
  responsibility: 'GUEST_PAYS_PROPERTY' | 'PAY_AT_PROPERTY' | 'OTA_COLLECTED' | 'COMPANY_BILLED' | 'PAY_AT_CHECK_IN' | null;
  guaranteeType: 'NONE' | 'DEPOSIT' | 'CARD' | 'COMPANY' | 'OTA_PREPAID';
  requiredMinor: bigint; paidMinor: bigint;
  /** What the guest still owes on the booking (room and charges, after payments). */
  owedMinor: bigint;
  deadlineMs: number | null; requestFromMs: number | null;
  /** The latest online payment request, if any. */
  request: { status: 'OPEN' | 'PAID' | 'CANCELLED' | 'EXPIRED'; toldAt: number | null; startedAt: number | null; lastResult: 'PAID' | 'FAILED' | 'PENDING' | null; underReview: boolean } | null;
  refundPending: boolean; refundedMinor: bigint;
  disputeOpen: boolean; exception: boolean;
  nowMs: number;
}
const PAYING_MS = 60 * 60_000;

export interface Assurance { status: AssuranceStatus; tone: Tone; outstandingMinor: bigint; reasons: string[] }

export function assess(i: AssuranceInput): Assurance {
  const out = (status: AssuranceStatus, reasons: string[] = []): Assurance => ({ status, tone: TONE[status], outstandingMinor: OUTSTANDING.includes(status) && i.requiredMinor > i.paidMinor ? i.requiredMinor - i.paidMinor : 0n, reasons });
  if (i.disputeOpen) return out('DISPUTED', ['A chargeback or payment dispute is open']);
  if (i.request?.underReview) return out('UNDER_REVIEW', ['Money arrived online that a person has to look at']);
  if (i.refundPending) return out('REFUND_PENDING', ['A refund is waiting for approval']);
  if (i.bookingStatus === 'CANCELLED' || i.bookingStatus === 'NO_SHOW') return out(i.refundedMinor > 0n && i.paidMinor === 0n ? 'REFUNDED' : 'NOT_REQUIRED', ['The booking is closed']);
  if (i.responsibility === 'OTA_COLLECTED' || i.guaranteeType === 'OTA_PREPAID') return out('OTA_COLLECTED', ['The OTA takes the payment and pays the hotel']);
  if (i.guaranteeType === 'COMPANY' || i.responsibility === 'COMPANY_BILLED') return out('CORPORATE_CREDIT', ['Billed to an approved company account']);
  if (i.exception) return out('EXCEPTION_APPROVED', ['A manager approved an exception']);
  if (i.paidMinor > 0n && i.owedMinor <= 0n) return out('FULLY_PAID', ['Nothing more is owed']);
  if (i.requiredMinor > 0n && i.paidMinor >= i.requiredMinor) return out('SECURED', ['The advance has been received']);
  if (i.requiredMinor <= 0n || i.bookingStatus === 'CHECKED_IN' || i.bookingStatus === 'CHECKED_OUT') return out('NOT_REQUIRED', i.requiredMinor <= 0n ? ['No advance is needed'] : ['The guest has arrived']);
  const r = i.request;
  if (r && r.status === 'OPEN' && r.startedAt && r.lastResult !== 'FAILED' && i.nowMs - r.startedAt < PAYING_MS) return out('PAYMENT_IN_PROGRESS', ['The guest is on the payment page']);
  if (i.deadlineMs !== null && i.deadlineMs <= i.nowMs) return out('OVERDUE', ['The time to pay the advance has passed']);
  if (r && r.lastResult === 'FAILED' && r.status !== 'PAID') return out('PAYMENT_FAILED', ['The last online payment did not go through']);
  if (i.paidMinor > 0n) return out('PARTIALLY_PAID', ['Part of the advance has been received']);
  if (r && r.status === 'OPEN' && r.toldAt) return out('LINK_SENT', ['The guest has the payment link']);
  if (i.requestFromMs !== null && i.requestFromMs > i.nowMs) return out('SCHEDULED', ['The guest is asked later, as the booking terms say']);
  return out('DEPOSIT_PENDING', ['The advance has not been asked for or sent yet']);
}
