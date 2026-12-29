import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';

/**
 * Calls off any room move planned for this stay (D4 slice 1, 06.26) and lets the room held for it go: the booking's room or dates changed, the
 * guest moved another way or left, or the booking was cancelled. Kept apart from the planned-moves service, which the front desk and bookings
 * services use, so that neither imports the other.
 */
export async function callOffMoves(trx: Transaction<DB>, lineId: string, why: string) {
  const gone = await trx.updateTable('room_move').set({ status: 'CANCELLED', cancelled_at: sql`now()` as never, cancelled_by: null, cancel_reason: why.slice(0, 300) } as never)
    .where('reservation_room_id', '=', lineId).where('status', '=', 'PLANNED').returning(['id', 'hold_id']).execute();
  const holds = gone.map((g) => g.hold_id).filter((x): x is string => !!x);
  if (holds.length) await trx.updateTable('room_assignment').set({ status: 'ENDED', ended_at: sql`now()` as never, end_reason: 'MOVE_CALLED_OFF' }).where('id', 'in', holds).where('status', '=', 'ASSIGNED').execute();
  return gone.length;
}
