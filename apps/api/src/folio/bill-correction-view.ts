import { sql, type RawBuilder } from 'kysely';
import { Money } from '@hos/domain-types';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { Trx } from './folio.service.js';

/** BCR-0001: numbered across the company, so the desk and finance can name one on the phone. */
export const correctionNo = (seq: number) => `BCR-${String(seq).padStart(4, '0')}`;
const fmt = (m: bigint | string, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

export interface BillCorrectionView {
  id: string; no: string; status: 'REQUESTED' | 'DONE' | 'REJECTED' | 'CANCELLED'; reason: string;
  branch: { id: string; code: string; name: string }; reservationId: string | null; confirmationNo: string | null; folioId: string; folioNo: string; billOpen: boolean; guest: string | null; rooms: string | null;
  /** the wrong line, who added it and when. `stands` is false once it was taken off some other way */
  line: { id: string; description: string; amount: { amount: string; currency: string }; date: string; addedBy: string | null; addedAt: string; stands: boolean };
  /** the right amount before tax; null when the line should not be on the bill at all */
  right: { amount: string; currency: string } | null;
  requestedBy: string | null; requestedAt: string; mine: boolean;
  decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
}

/** Corrections asked for, with what whoever decides needs: the guest, the room, the line and who added it. `where` narrows them (an `AND …` fragment on `q`). */
export async function loadBillCorrections(trx: Trx, where: RawBuilder<unknown>, userId: string | null, limit = 200): Promise<BillCorrectionView[]> {
  const rows = await sql<{
    id: string; seq: number; status: BillCorrectionView['status']; reason: string; right_minor: string | null; property_id: string; code: string; pname: string; reservation_id: string | null; confirmation_no: string | null;
    folio_id: string; folio_no: string; folio_status: string; guest: string | null; rooms: string | null; posting_id: string; txn_code: string; description: string | null; amount: string; currency: string; business_date: string;
    posted_at: Date; added_by: string | null; reversed: boolean; requested_by: string; requested_by_name: string | null; requested_at: Date; decided_by_name: string | null; decided_at: Date | null; decision_note: string | null;
  }>`
    SELECT q.id, q.seq, q.status, q.reason, q.right_minor::text AS right_minor, q.property_id, pr.code, pr.name AS pname, r.id AS reservation_id, r.confirmation_no,
      q.folio_id, f.folio_no, f.status AS folio_status, coalesce(g.full_name, fg.full_name) AS guest,
      (SELECT string_agg(DISTINCT rm.number, ', ') FROM reservation_room rr JOIN room_assignment a ON a.tenant_id = rr.tenant_id AND a.assignment_ref = rr.id AND a.status = 'IN_HOUSE' JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE rr.tenant_id = r.tenant_id AND rr.reservation_id = r.id) AS rooms,
      q.posting_id, p.txn_code, p.description, p.amount_minor::text AS amount, p.currency, p.business_date::text AS business_date, p.posted_at, au.full_name AS added_by,
      EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.reverses_posting_id = p.id) AS reversed,
      q.requested_by, ru.full_name AS requested_by_name, q.requested_at, du.full_name AS decided_by_name, q.decided_at, q.decision_note
    FROM bill_correction q
      JOIN property pr ON pr.tenant_id = q.tenant_id AND pr.id = q.property_id
      JOIN folio f ON f.tenant_id = q.tenant_id AND f.id = q.folio_id
      JOIN folio_posting p ON p.tenant_id = q.tenant_id AND p.id = q.posting_id
      LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
      LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id
      LEFT JOIN staff_user au ON au.tenant_id = p.tenant_id AND au.id = p.created_by
      LEFT JOIN staff_user ru ON ru.tenant_id = q.tenant_id AND ru.id = q.requested_by
      LEFT JOIN staff_user du ON du.tenant_id = q.tenant_id AND du.id = q.decided_by
    WHERE q.tenant_id = ${currentTenant().tenantId} ${where}
    ORDER BY q.requested_at DESC
    LIMIT ${limit}`.execute(trx);
  return rows.rows.map((x) => ({
    id: x.id, no: correctionNo(x.seq), status: x.status, reason: x.reason,
    branch: { id: x.property_id, code: x.code, name: x.pname }, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, folioId: x.folio_id, folioNo: x.folio_no, billOpen: x.folio_status === 'OPEN', guest: x.guest, rooms: x.rooms,
    line: { id: x.posting_id, description: x.description ?? x.txn_code, amount: fmt(x.amount, x.currency), date: x.business_date, addedBy: x.added_by, addedAt: x.posted_at.toISOString(), stands: !x.reversed },
    right: x.right_minor === null ? null : fmt(x.right_minor, x.currency),
    requestedBy: x.requested_by_name, requestedAt: x.requested_at.toISOString(), mine: x.requested_by === userId,
    decidedBy: x.decided_by_name, decidedAt: x.decided_at?.toISOString() ?? null, decisionNote: x.decision_note,
  }));
}
