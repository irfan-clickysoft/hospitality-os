import { sql } from 'kysely';

/** Charged when a booking is cancelled late or nobody comes: money for a room that was not used, so it is shown apart from what was sold. */
const FEES = sql`('CANCEL_FEE','NOSHOW_FEE')`;

/**
 * What was put on bills for one business day besides the room nights, before tax: `other` is food, laundry and the like, `fees` the cancellation and no-show charges.
 * A charge taken back (a waived fee, a line added by mistake) comes off again, on the day it is taken back. Cash paid out for a guest is not a sale.
 */
export const otherSales = (tenantId: string, propertyId: string, businessDate: string) => sql<{ other: string; fees: string }>`
  SELECT coalesce(sum(p.amount_minor) FILTER (WHERE p.txn_code NOT IN ${FEES}), 0)::text AS other, coalesce(sum(p.amount_minor) FILTER (WHERE p.txn_code IN ${FEES}), 0)::text AS fees
  FROM folio_posting p WHERE p.tenant_id = ${tenantId} AND p.property_id = ${propertyId} AND p.business_date = ${businessDate}::date AND p.txn_code NOT IN ('ROOM','ROOM_EXTRAS','PAID_OUT')
    AND (p.posting_type = 'CHARGE' OR (p.posting_type = 'REVERSAL' AND EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.id = p.reverses_posting_id AND x.posting_type = 'CHARGE')))`;
