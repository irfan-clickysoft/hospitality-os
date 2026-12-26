import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { isGuaranteed } from '@hos/revenue-protect';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;

export interface LatePromise {
  lineId: string; reservationId: string; confirmationNo: string; guest: string; arrival: string; departure: string;
  /** The arrival time the guest gave (the latest one recorded). */
  promisedUntil: string;
  /** Held by the night audit (the room kept and the night charged) rather than marked a no-show. */
  guaranteed: boolean;
}

/**
 * The arrivals due by `bd` that have not come, for which someone recorded a late-arrival time that is still to come (Revenue Protect: "Will arrive late").
 * The night audit holds the guaranteed ones: it keeps the room and charges the night on the night itself. The others are still marked no-shows.
 * The audit's checks and its no-show step both read this, so what the screen says is what the audit does.
 */
export async function latePromises(trx: Trx, propertyId: string, bd: string, nowMs: number): Promise<LatePromise[]> {
  const rows = await sql<{ line_id: string; reservation_id: string; confirmation_no: string; guest: string; arrival: string; departure: string; guarantee_type: string; until: Date }>`
    SELECT l.id AS line_id, l.reservation_id, r.confirmation_no, g.full_name AS guest, l.arrival::text AS arrival, l.departure::text AS departure, r.guarantee_type, c.until
    FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      JOIN LATERAL (SELECT max(arrival_at) AS until FROM rp_contact_log c WHERE c.tenant_id = r.tenant_id AND c.reservation_id = r.id AND c.outcome = 'LATE_ARRIVAL') c ON true
    WHERE l.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND l.status = 'CONFIRMED' AND l.arrival <= ${bd}::date AND l.departure > ${bd}::date
      AND c.until > ${new Date(nowMs)}
    ORDER BY l.arrival, r.confirmation_no, l.id`.execute(trx);
  return rows.rows.map((x) => ({ lineId: x.line_id, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, arrival: x.arrival, departure: x.departure,
    promisedUntil: new Date(x.until).toISOString(), guaranteed: isGuaranteed(x.guarantee_type) }));
}

/** The room lines whose night `bd` the audit held and that are still waiting for their guest. */
export async function heldLines(trx: Trx, propertyId: string, bd: string): Promise<Set<string>> {
  const rows = await trx.selectFrom('late_arrival_hold').select('reservation_room_id').where('property_id', '=', propertyId).where('business_date', '=', bd).where('outcome', '=', 'HELD').execute();
  return new Set(rows.map((r) => r.reservation_room_id));
}

/** Whether the audit held last night for this room line and the guest has not come yet: such a guest may still check in today, even on their departure date. */
export async function heldLastNight(trx: Trx, lineId: string, bd: string): Promise<boolean> {
  return !!(await trx.selectFrom('late_arrival_hold').select('id').where('reservation_room_id', '=', lineId).where('business_date', '=', addDays(bd, -1)).where('outcome', '=', 'HELD').executeTakeFirst());
}

/** Closes the holds still open on a room line: the guest came, did not come, or the booking was cancelled. Reopened (back to HELD) when a check-in is undone. */
export async function resolveHolds(trx: Trx, lineId: string, outcome: 'ARRIVED' | 'NO_SHOW' | 'RELEASED' | 'HELD', at: Date): Promise<number> {
  const from = outcome === 'HELD' ? 'ARRIVED' : 'HELD';
  const r = await trx.updateTable('late_arrival_hold').set({ outcome, resolved_at: outcome === 'HELD' ? null : at }).where('reservation_room_id', '=', lineId).where('outcome', '=', from).executeTakeFirst();
  return Number(r.numUpdatedRows);
}
