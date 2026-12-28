import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;

/**
 * The owner's decision of 28 December 2026 (docs/booking-page-security.md, T2): bookings made on the page with nothing paid yet, with the page's
 * open holds, may take at most the manager's share of a room type's rooms on any night (booking_page.unpaid_share_pct), and always at least one
 * room. Nothing paid: to pay at the hotel, or a bank transfer still awaited. A booking stops counting once a deposit is paid on it, when it is
 * cancelled or lapses, and at check-in. Only the page is held to this: the desk and the channels still sell those rooms.
 *
 * For each room type, the rooms still left to such bookings on the stay's worst night: 0 or less is full on the page. A night the hotel has no
 * count for is left out (the search does not offer it anyway).
 */
export async function unpaidRoomsLeft(trx: Trx, propertyId: string, types: string[], from: string, to: string, pct: number): Promise<Map<string, number>> {
  if (!types.length) return new Map();
  const t = currentTenant().tenantId;
  const r = await sql<{ room_type_id: string; left: number }>`
    WITH used AS (
      SELECT l.room_type_id, l.arrival + g AS d FROM booking_hold_line l JOIN booking_hold h ON h.tenant_id = l.tenant_id AND h.id = l.hold_id
        CROSS JOIN LATERAL generate_series(0, l.departure - l.arrival - 1) g
      WHERE h.tenant_id = ${t} AND h.property_id = ${propertyId} AND h.status = 'ACTIVE' AND l.room_type_id IN (${sql.join(types)}) AND l.arrival < ${to}::date AND l.departure > ${from}::date
      UNION ALL
      SELECT rr.room_type_id, rr.arrival + g AS d FROM booking_hold h
        JOIN reservation r ON r.tenant_id = h.tenant_id AND r.id = h.reservation_id
        JOIN reservation_room rr ON rr.tenant_id = r.tenant_id AND rr.reservation_id = r.id
        CROSS JOIN LATERAL generate_series(0, rr.departure - rr.arrival - 1) g
      WHERE h.tenant_id = ${t} AND h.property_id = ${propertyId} AND h.status = 'CONVERTED' AND r.status IN ('OPTION','CONFIRMED') AND rr.status IN ('OPTION','CONFIRMED')
        AND r.deposit_paid_minor = 0 AND rr.room_type_id IN (${sql.join(types)}) AND rr.arrival < ${to}::date AND rr.departure > ${from}::date),
    night AS (SELECT room_type_id, d, count(*)::int AS n FROM used GROUP BY 1, 2)
    SELECT i.room_type_id, min(greatest(1, ceil((i.physical - i.out_of_order - i.out_of_service) * ${pct} / 100.0))::int - coalesce(n.n, 0))::int AS left
    FROM inventory_day i LEFT JOIN night n ON n.room_type_id = i.room_type_id AND n.d = i.business_date
    WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId} AND i.room_type_id IN (${sql.join(types)}) AND i.business_date >= ${from}::date AND i.business_date < ${to}::date
    GROUP BY 1`.execute(trx);
  return new Map(r.rows.map((x) => [x.room_type_id, Number(x.left)]));
}
