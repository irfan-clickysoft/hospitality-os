import { sql } from 'kysely';

/**
 * Whether a guest's request (`q`, on reservation `r`) can still matter, for SQL that selects from both under those names. The bell, the list the desk answers from, the report and the
 * owner's daily email all use it. It is read from the booking, never written on the request: a cancelled booking that is reinstated brings its requests back.
 *  - the booking is live: not cancelled, not a no-show, not checked out;
 *  - a pickup, an early check-in, and adding, taking away or cancelling rooms are over once every room has arrived;
 *  - a drop to the airport may still be ahead of a guest who has just checked out.
 */
export const requestNeeded = (businessDate: string) => sql<boolean>`(
  (r.status IN ('OPTION','CONFIRMED','CHECKED_IN') AND (q.kind NOT IN ('AIRPORT_PICKUP','EARLY_CHECKIN','ADD_ROOM','REMOVE_ROOM','CANCEL_BOOKING')
    OR EXISTS (SELECT 1 FROM reservation_room rr WHERE rr.tenant_id = r.tenant_id AND rr.reservation_id = r.id AND rr.status IN ('OPTION','CONFIRMED'))))
  OR (r.status = 'CHECKED_OUT' AND q.kind = 'AIRPORT_DROP' AND q.needed_on >= ${businessDate}::date))`;
