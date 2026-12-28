import { sql, type RawBuilder } from 'kysely';
import { Money } from '@hos/domain-types';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { Trx } from './folio.service.js';

/** RFR-0001: refund and void requests are numbered across the company, so finance and the desk can name one on the phone. */
export const requestNo = (seq: number) => `RFR-${String(seq).padStart(4, '0')}`;
const fmt = (m: bigint | string, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

export interface RefundRequestView {
  id: string; no: string; kind: 'REFUND' | 'VOID'; status: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'DONE';
  amount: { amount: string; currency: string }; method: string | null; counterparty: string | null; reason: string;
  branch: { id: string; code: string; name: string }; reservationId: string | null; confirmationNo: string | null; folioId: string; folioNo: string; guest: string | null;
  payment: { id: string; method: string; amount: { amount: string; currency: string }; receiptNo: string | null; date: string };
  requestedBy: string | null; requestedAt: string; mine: boolean;
  decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
  doneBy: string | null; doneAt: string | null; reference: string | null; refundReceiptNo: string | null;
}

/** Refund and void requests with what the desk and finance need to judge them: the guest, the booking, the payment it comes from and who asked. `where` narrows them (an `AND …` fragment on `q`). */
export async function loadRefundRequests(trx: Trx, where: RawBuilder<unknown>, userId: string | null, limit = 200): Promise<RefundRequestView[]> {
  const t = currentTenant().tenantId;
  const rows = await sql<{
    id: string; seq: number; kind: 'REFUND' | 'VOID'; status: RefundRequestView['status']; amount: string; currency: string; method: string | null; counterparty: string | null; reason: string;
    property_id: string; code: string; pname: string; reservation_id: string | null; confirmation_no: string | null; folio_id: string; folio_no: string; guest: string | null;
    payment_id: string; pay_method: string; pay_amount: string; receipt_no: string | null; pay_date: string;
    requested_by: string; requested_by_name: string | null; requested_at: Date; decided_by_name: string | null; decided_at: Date | null; decision_note: string | null;
    done_by_name: string | null; done_at: Date | null; sent_reference: string | null; refund_receipt: string | null;
  }>`
    SELECT q.id, q.seq, q.kind, q.status, q.amount_minor::text AS amount, q.currency, q.method, q.counterparty, q.reason,
      q.property_id, pr.code, pr.name AS pname, r.id AS reservation_id, r.confirmation_no, q.folio_id, f.folio_no, coalesce(g.full_name, fg.full_name) AS guest,
      q.payment_id, p.method AS pay_method, p.amount_minor::text AS pay_amount, p.receipt_no, p.business_date::text AS pay_date,
      q.requested_by, ru.full_name AS requested_by_name, q.requested_at, du.full_name AS decided_by_name, q.decided_at, q.decision_note,
      xu.full_name AS done_by_name, q.done_at, rp.reference AS sent_reference, rp.receipt_no AS refund_receipt
    FROM refund_request q
      JOIN property pr ON pr.tenant_id = q.tenant_id AND pr.id = q.property_id
      JOIN folio f ON f.tenant_id = q.tenant_id AND f.id = q.folio_id
      LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
      LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id
      JOIN payment p ON p.tenant_id = q.tenant_id AND p.id = q.payment_id
      LEFT JOIN payment rp ON rp.tenant_id = q.tenant_id AND rp.id = q.refund_payment_id
      LEFT JOIN staff_user ru ON ru.tenant_id = q.tenant_id AND ru.id = q.requested_by
      LEFT JOIN staff_user du ON du.tenant_id = q.tenant_id AND du.id = q.decided_by
      LEFT JOIN staff_user xu ON xu.tenant_id = q.tenant_id AND xu.id = q.done_by
    WHERE q.tenant_id = ${t} ${where}
    ORDER BY q.requested_at DESC
    LIMIT ${limit}`.execute(trx);
  return rows.rows.map((x) => ({
    id: x.id, no: requestNo(x.seq), kind: x.kind, status: x.status, amount: fmt(x.amount, x.currency), method: x.method, counterparty: x.counterparty, reason: x.reason,
    branch: { id: x.property_id, code: x.code, name: x.pname }, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, folioId: x.folio_id, folioNo: x.folio_no, guest: x.guest,
    payment: { id: x.payment_id, method: x.pay_method, amount: fmt(x.pay_amount, x.currency), receiptNo: x.receipt_no, date: x.pay_date },
    requestedBy: x.requested_by_name, requestedAt: x.requested_at.toISOString(), mine: x.requested_by === userId,
    decidedBy: x.decided_by_name, decidedAt: x.decided_at?.toISOString() ?? null, decisionNote: x.decision_note,
    doneBy: x.done_by_name, doneAt: x.done_at?.toISOString() ?? null, reference: x.sent_reference, refundReceiptNo: x.refund_receipt,
  }));
}

/** The refunds asked for on a bill and not yet paid or turned down: what a guest leaving with a credit is waiting for. */
export async function openRefundTotal(trx: Trx, folioId: string): Promise<bigint> {
  const r = await sql<{ s: string }>`SELECT coalesce(sum(amount_minor), 0)::text AS s FROM refund_request WHERE tenant_id = ${currentTenant().tenantId} AND folio_id = ${folioId} AND kind = 'REFUND' AND status IN ('REQUESTED','APPROVED')`.execute(trx);
  return BigInt(r.rows[0]!.s);
}

/** Cash in this drawer the cashier asked finance to cancel, and nobody has answered yet: why a count may come out short. */
export const waitingVoids = async (trx: Trx, sessionId: string) =>
  (await loadRefundRequests(trx, sql`AND q.kind = 'VOID' AND q.status = 'REQUESTED' AND p.method = 'CASH' AND p.cashier_session_id = ${sessionId}`, null, 50))
    .map((q) => ({ no: q.no, guest: q.guest, confirmationNo: q.confirmationNo, amount: q.amount }));
