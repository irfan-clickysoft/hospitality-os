import { sql } from 'kysely';

/** Charged when a booking is cancelled late or nobody comes: money for a room that was not used, so it is shown apart from what was sold. */
const FEES = sql`('CANCEL_FEE','NOSHOW_FEE')`;

/**
 * What was put on bills for one business day besides the room nights, before tax: `other` is food, laundry and the like, `fees` the cancellation and no-show charges.
 * A charge taken back (a waived fee, a line added by mistake) comes off again, on the day it is taken back. Cash paid out for a guest is not a sale.
 *
 * `inRoom` is the part of `other` that a rate includes in the room's price (D1: breakfast or a transfer carved out of the night by the audit), with any of
 * those lines taken back or moved to another bill. A figure that counts the room nights at their booked prices already holds it, so it takes `inRoom` off
 * `other`; a figure built from what was posted (room revenue posted, other revenue posted) keeps `other` as it is. A line is traced back through reversals
 * and moves between bills to the posting it started as, so a moved breakfast still counts as the room's.
 */
export const otherSales = (tenantId: string, propertyId: string, businessDate: string) => sql<{ other: string; fees: string; in_room: string }>`
  WITH RECURSIVE day AS (
    SELECT p.id, p.txn_code, p.amount_minor FROM folio_posting p
    WHERE p.tenant_id = ${tenantId} AND p.property_id = ${propertyId} AND p.business_date = ${businessDate}::date AND p.txn_code NOT IN ('ROOM','ROOM_EXTRAS','PAID_OUT')
      AND (p.posting_type = 'CHARGE' OR (p.posting_type = 'REVERSAL' AND EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.id = p.reverses_posting_id AND x.posting_type = 'CHARGE')))
  ), origin AS (
    SELECT d.id AS start, p.posting_type, p.source_type, p.source_ref, p.reverses_posting_id, 0 AS hops FROM day d JOIN folio_posting p ON p.tenant_id = ${tenantId} AND p.id = d.id
    UNION ALL
    SELECT o.start, x.posting_type, x.source_type, x.source_ref, x.reverses_posting_id, o.hops + 1 FROM origin o
    JOIN folio_posting x ON x.tenant_id = ${tenantId}
      AND x.id = (CASE WHEN o.posting_type = 'REVERSAL' THEN o.reverses_posting_id WHEN o.source_type = 'WINDOW_MOVE' THEN o.source_ref::uuid END)
    WHERE o.hops < 50
  )
  SELECT coalesce(sum(d.amount_minor) FILTER (WHERE d.txn_code NOT IN ${FEES}), 0)::text AS other, coalesce(sum(d.amount_minor) FILTER (WHERE d.txn_code IN ${FEES}), 0)::text AS fees,
    coalesce(sum(d.amount_minor) FILTER (WHERE d.txn_code NOT IN ${FEES} AND EXISTS (SELECT 1 FROM origin o WHERE o.start = d.id AND o.source_type = 'ROOM_NIGHT')), 0)::text AS in_room
  FROM day d`;
