import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, civilDateIn, diffDays } from '@hos/domain-types';

type Trx = Transaction<DB>;
const HOUR = 3_600_000;
/** A guest who arrives before this hour (local time) takes the night that is ending, not the next one. */
const NIGHT_ENDS_HOUR = 6;

export interface LeavingFacts { businessDate: string; timezone: string; now: number; arrival: string; bookedAt: Date | string | null; checkedInAt: Date | string | null; checkedInBusinessDate: string | null }

/**
 * The date a guest who checks out now is leaving on. Usually that is the business date. But until the night audit is run the business date is still yesterday's, although the guest slept here
 * last night: from midnight the calendar decides, so the night is on the bill whether or not the audit has been run.
 *
 * One exception: a branch whose business date was already behind when a stay was both booked and started gave that stay dates that are behind too (a guest who walked in on the 20th is on the books
 * from the 15th). Those days are taken off, so nobody is charged for the branch's backlog.
 */
export function leavingDate(f: LeavingFacts): string {
  const today = civilDateIn(f.timezone, f.now);
  if (today <= f.businessDate) return f.businessDate;
  const nightOf = (at: Date | string) => civilDateIn(f.timezone, new Date(at).getTime() - NIGHT_ENDS_HOUR * HOUR);
  const behind = f.bookedAt && f.checkedInAt && f.checkedInBusinessDate ? Math.max(0, Math.min(diffDays(nightOf(f.bookedAt), f.arrival), diffDays(nightOf(f.checkedInAt), f.checkedInBusinessDate))) : 0;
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
  const rows = await trx.selectFrom('reservation_room').select(['id', 'arrival', 'created_at', 'checked_in_at', 'checked_in_business_date']).where('id', 'in', lineIds).execute();
  return new Map(rows.map((l) => [l.id, leavingDate({ businessDate: p.business_date, timezone: p.timezone, now, arrival: l.arrival, bookedAt: l.created_at as never, checkedInAt: l.checked_in_at as never, checkedInBusinessDate: l.checked_in_business_date })]));
}
