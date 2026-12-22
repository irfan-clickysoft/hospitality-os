import { sql, type RawBuilder } from 'kysely';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { FolioService, Trx } from './folio.service.js';

export interface OpenRejection { id: string; amount: string; currency: string; note: string | null; created_by: string; verified_at: Date; folio_id: string; reservation_id: string | null; guest: string | null }

const ref = (column: string) => sql`upper(regexp_replace(${sql.ref(column)}, '[[:space:]-]', '', 'g'))`;

/**
 * The payments finance rejected that somebody still has to do something about. This is the one place that decides it: the bell and the inbox, the warning on the booking and the
 * owner's daily email all read it, so they always agree. A rejection needs nothing more when
 *  - somebody said so (finance rejected it as a duplicate, or it was marked afterwards);
 *  - another payment was recorded on the bill since;
 *  - the same transfer (the same bank reference) is already on the bill, whichever of the two entries came first;
 *  - or the booking owes nothing: the money is there by another entry, or the booking was cancelled with nothing to pay.
 * Two payments of the same amount are not enough: two guests may each pay half, and one of those not arriving matters.
 */
export async function openRejections(trx: Trx, folios: Pick<FolioService, 'bookingOwedIn'>, propertyId: string, where: RawBuilder<unknown>): Promise<OpenRejection[]> {
  const rows = (await sql<OpenRejection & { kind: string; residency: 'RESIDENT' | 'NON_RESIDENT' | null }>`
    SELECT p.id, p.kind, p.amount_minor::text AS amount, p.currency, p.note, p.created_by, p.verified_at, p.folio_id, f.reservation_id, r.residency, g.full_name AS guest
    FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
      LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
    WHERE p.tenant_id = ${currentTenant().tenantId} AND p.property_id = ${propertyId} AND p.status = 'REJECTED' AND p.reject_cleared_at IS NULL AND f.status = 'OPEN' AND ${where}
      AND NOT EXISTS (SELECT 1 FROM payment q WHERE q.tenant_id = p.tenant_id AND q.folio_id = p.folio_id AND q.id <> p.id AND q.kind <> 'REFUND' AND q.status IN ('CAPTURED','PENDING_VERIFICATION')
        AND (q.created_at > p.verified_at OR (p.kind <> 'REFUND' AND length(${ref('p.reference')}) >= 5 AND ${ref('q.reference')} = ${ref('p.reference')})))
    ORDER BY p.verified_at DESC LIMIT 20`.execute(trx)).rows;
  const owed = new Map<string, bigint>(); const open: OpenRejection[] = [];
  for (const { kind, residency, ...x } of rows) {
    if (kind !== 'REFUND' && x.reservation_id && residency) {
      if (!owed.has(x.reservation_id)) owed.set(x.reservation_id, await folios.bookingOwedIn(trx, propertyId, x.reservation_id, residency));
      if (owed.get(x.reservation_id)! <= 0n) continue;
    }
    open.push(x);
  }
  return open;
}
