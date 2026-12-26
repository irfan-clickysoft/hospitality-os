import { sql } from 'kysely';
import { fmt, type Trx } from '../companies/companies.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/** Food on this booking that nobody has marked as handed over. It goes on the bill only then, so before the guest leaves somebody has to say what became of it: the bill closes, and nothing can be added afterwards.
 *  `toApprove` is not on the menu and still waits for the head chef or a manager; `open` is every other order, from placed to ready.
 *  `lineId` keeps it to one room, for a guest who leaves while others of the booking stay. `lock` waits for a kitchen that is just handing one over, so that the check-out sees what became of it. */
export async function openFood(trx: Trx, reservationId: string, lineId: string | null, lock = false) {
  const r = await sql<{ id: string; number: string; room: string; what: string; total: string; currency: string; status: 'TO_APPROVE' | 'NEW' | 'PREPARING' | 'READY' }>`
    SELECT o.id, o.number, o.room_number AS room, o.total_minor::text AS total, o.currency, o.status,
      (SELECT string_agg(l.quantity || ' × ' || l.name, ', ' ORDER BY l.name) FROM fnb_order_line l WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id) AS what
    FROM fnb_order o WHERE o.tenant_id = ${currentTenant().tenantId} AND o.reservation_id = ${reservationId} AND o.status IN ('TO_APPROVE','NEW','PREPARING','READY') ${lineId ? sql`AND o.reservation_room_id = ${lineId}` : sql``}
    ORDER BY o.created_at ${lock ? sql`FOR UPDATE OF o` : sql``}`.execute(trx);
  const one = (x: (typeof r.rows)[number]) => ({ id: x.id, number: x.number, room: x.room, what: x.what, total: fmt(x.total, x.currency) });
  return { toApprove: r.rows.filter((x) => x.status === 'TO_APPROVE').map(one), open: r.rows.filter((x) => x.status !== 'TO_APPROVE').map((x) => ({ ...one(x), status: x.status })) };
}
/** The food as a sentence, for a refusal: "1 × Karahi (1800.00); 2 × Naan (120.00)". */
export const foodList = (items: Array<{ what: string; total: { amount: string } }>) => items.map((x) => `${x.what} (${x.total.amount})`).join('; ');

/** The guest changes room: what the kitchen has not handed over yet goes to the new one. The first room is kept, because it is on the ticket the kitchen may already have; back in that room, there is nothing to say. */
export async function foodChangesRoom(trx: Trx, lineId: string, room: string) {
  await sql`UPDATE fnb_order SET moved_from = NULLIF(coalesce(moved_from, room_number), ${room}), room_number = ${room}, version = version + 1
    WHERE tenant_id = ${currentTenant().tenantId} AND reservation_room_id = ${lineId} AND status IN ('TO_APPROVE','NEW','PREPARING','READY')`.execute(trx);
}

/** The guest goes on in the same room on a booking of their own: what the kitchen has not handed over yet goes with them, and is charged there. Returns the order numbers. */
export async function foodFollows(trx: Trx, fromLineId: string, to: { reservationId: string; lineId: string; folioId: string }) {
  const r = await sql<{ number: string }>`UPDATE fnb_order SET reservation_id = ${to.reservationId}, reservation_room_id = ${to.lineId}, folio_id = ${to.folioId}, version = version + 1
    WHERE tenant_id = ${currentTenant().tenantId} AND reservation_room_id = ${fromLineId} AND status IN ('NEW','PREPARING','READY') RETURNING number`.execute(trx);
  return r.rows.map((x) => x.number).sort();
}
