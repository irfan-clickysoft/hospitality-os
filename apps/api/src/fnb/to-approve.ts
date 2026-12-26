import { sql } from 'kysely';
import { fmt, type Trx } from '../companies/companies.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/** Food on this booking that is not on the menu and still waits for the head chef or a manager. It is not on the bill yet, so the guest must not leave before someone has said yes or no.
 *  `lineId` keeps it to one room, for a guest who leaves while others of the booking stay. */
export async function foodToApprove(trx: Trx, reservationId: string, lineId: string | null) {
  const r = await sql<{ id: string; number: string; room: string; what: string; total: string; currency: string }>`
    SELECT o.id, o.number, o.room_number AS room, o.total_minor::text AS total, o.currency,
      (SELECT string_agg(l.quantity || ' × ' || l.name, ', ' ORDER BY l.name) FROM fnb_order_line l WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id) AS what
    FROM fnb_order o WHERE o.tenant_id = ${currentTenant().tenantId} AND o.reservation_id = ${reservationId} AND o.status = 'TO_APPROVE' ${lineId ? sql`AND o.reservation_room_id = ${lineId}` : sql``}
    ORDER BY o.created_at`.execute(trx);
  return r.rows.map((x) => ({ id: x.id, number: x.number, room: x.room, what: x.what, total: fmt(x.total, x.currency) }));
}
