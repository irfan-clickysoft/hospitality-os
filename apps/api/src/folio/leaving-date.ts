import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, civilDateIn, diffDays } from '@hos/domain-types';

type Trx = Transaction<DB>;
/** A guest who arrives before this hour (local time) takes the night that is ending, not the next one. */
const NIGHT_ENDS_HOUR = 6;
/** A branch further behind the calendar than this is not worked day by day (a training copy, a hotel not yet in daily use): there its own date counts for arrivals. */
const MOST_DAYS_LATE = 7;

interface Moment { businessDate: string; timezone: string; now: number }
/**
 * The night an instant belongs to at the hotel: the day before until 6 AM by the hotel's own clock, that day from then on. Read off the clock, not six hours
 * back in time, so that on the days the clocks go forward or back the change-over is still at 6 AM (it moved to 7 AM or 5 AM before).
 */
export function nightAt(timeZone: string, ms: number): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  return Number(p.hour) < NIGHT_ENDS_HOUR ? addDays(date, -1) : date;
}
const daysLate = (f: Moment) => diffDays(civilDateIn(f.timezone, f.now), f.businessDate);
/** Whether the night audit is late, so that the calendar is ahead of the business date and decides which day it is. */
export const auditLate = (f: Moment): boolean => daysLate(f) > 0 && daysLate(f) <= MOST_DAYS_LATE;
/** Whether the calendar is what stays are dated by: not at a branch so far behind that guests are put on its own date. Kept with every check-in, for the day the guest leaves. */
export const datedByCalendar = (f: Moment): boolean => daysLate(f) <= MOST_DAYS_LATE;
/**
 * The day a guest who arrives now is booked and charged from. Usually that is the business date. When last night's audit has not been run, a guest who comes in the morning arrives today, and has
 * nothing to pay for a night that is over; until 6 AM a guest still takes the night that is ending, so it stays the date before.
 */
export function arrivalDay(f: Moment): string {
  const night = nightAt(f.timezone, f.now);
  return auditLate(f) && night > f.businessDate ? night : f.businessDate;
}
/** The first day of a stay that can still change: the open business date, or the day of arrival for a guest who came in while the audit was late (their stay starts after the open date). */
export const openFrom = (businessDate: string, l: { arrival: string }): string => (l.arrival > businessDate ? l.arrival : businessDate);

export interface LeavingFacts { businessDate: string; timezone: string; now: number; arrival: string; bookedAt: Date | string | null; checkedInAt: Date | string | null; checkedInBusinessDate: string | null; /** the stay was dated by the calendar when the guest checked in (see datedByCalendar) */ byCalendar?: boolean }

/**
 * The date a guest who checks out now is leaving on. Usually that is the business date. But until the night audit is run the business date is still yesterday's, although the guest slept here
 * last night: from midnight the calendar decides, so the night is on the bill whether or not the audit has been run.
 *
 * One exception: a branch whose business date was already behind when a stay was both booked and started gave that stay dates that are behind too (a guest who walked in on the 20th is on the books
 * from the 15th). Those days are taken off, so nobody is charged for the branch's backlog. A stay dated by the calendar is not such a stay: its first night is the one the desk chose, also when a
 * guest who came last night was entered in the morning.
 */
export function leavingDate(f: LeavingFacts): string {
  const today = civilDateIn(f.timezone, f.now);
  if (today <= f.businessDate) return f.businessDate;
  const nightOf = (at: Date | string) => nightAt(f.timezone, new Date(at).getTime());
  const behind = !f.byCalendar && f.bookedAt && f.checkedInAt && f.checkedInBusinessDate ? Math.max(0, Math.min(diffDays(nightOf(f.bookedAt), f.arrival), diffDays(nightOf(f.checkedInAt), f.checkedInBusinessDate))) : 0;
  const date = addDays(today, -behind);
  return date > f.businessDate ? date : f.businessDate;
}

/** The first night not on the bill of a guest who leaves on `date`: that day, or the day after arrival (a stay is never shorter than one night), and never past the booked departure. */
export const chargedUntil = (date: string, l: { arrival: string; departure: string }): string => {
  const until = date > l.arrival ? date : addDays(l.arrival, 1);
  return until < l.departure ? until : l.departure;
};

/** The dates this guest may be said to have left on, last first: the date worked out above, and, while the night audit is late, any date from the open business date that leaves a night off the bill. */
export function leavingChoices(leaves: string, businessDate: string, l: { arrival: string; departure: string }): string[] {
  const first = chargedUntil(businessDate, l), out: string[] = [];
  for (let d = chargedUntil(leaves, l); d >= first; d = addDays(d, -1)) out.push(d);
  return out;
}

/** The leaving date of each of these rooms, by room line. */
export async function leavingDates(trx: Trx, propertyId: string, lineIds: string[], now: number): Promise<Map<string, string>> {
  if (!lineIds.length) return new Map();
  const p = await trx.selectFrom('property').select(['business_date', 'timezone']).where('id', '=', propertyId).executeTakeFirstOrThrow();
  const rows = await trx.selectFrom('reservation_room').select(['id', 'arrival', 'created_at', 'checked_in_at', 'checked_in_business_date',
    sql<boolean>`EXISTS (SELECT 1 FROM reservation_history h WHERE h.tenant_id = reservation_room.tenant_id AND h.reservation_id = reservation_room.reservation_id AND h.reservation_room_id = reservation_room.id AND h.action = 'CHECK_IN_DETAILS' AND h.details->>'byCalendar' = 'true')`.as('by_calendar')]).where('id', 'in', lineIds).execute();
  return new Map(rows.map((l) => [l.id, leavingDate({ businessDate: p.business_date, timezone: p.timezone, now, arrival: l.arrival, bookedAt: l.created_at as never, checkedInAt: l.checked_in_at as never, checkedInBusinessDate: l.checked_in_business_date, byCalendar: l.by_calendar })]));
}
