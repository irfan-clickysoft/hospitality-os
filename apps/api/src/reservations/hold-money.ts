import { sql } from 'kysely';

/** For a reservation `r`: money has come in and was not given back, a transfer waits to be checked, the guest has sent a transfer slip nobody has dealt with yet, or the guest is at the payment page (or its answer is still open). */
export const holdHasMoney = (now: Date) => sql<boolean>`(
  coalesce((SELECT sum(CASE WHEN p.kind <> 'REFUND' THEN p.amount_minor WHEN p.status = 'CAPTURED' THEN -p.amount_minor ELSE 0 END) FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
    WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND p.status IN ('CAPTURED','PENDING_VERIFICATION')), 0) > 0
  OR EXISTS (SELECT 1 FROM payment_slip s WHERE s.tenant_id = r.tenant_id AND s.reservation_id = r.id AND s.status = 'SUBMITTED')
  OR EXISTS (SELECT 1 FROM online_payment_request q WHERE q.tenant_id = r.tenant_id AND q.reservation_id = r.id
    AND ((q.status = 'OPEN' AND (q.last_result = 'PENDING' OR q.started_at > ${new Date(now.getTime() - 30 * 60_000)})) OR (q.review_reason IS NOT NULL AND q.reviewed_at IS NULL))))`;
