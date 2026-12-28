import type { Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, zonedToUtcMs } from '@hos/domain-types';

type Trx = Transaction<DB>;
const HOUR = 3_600_000;
/** From its hour on, the night audit that runs by itself keeps trying for this long. After that a person closes the day. */
export const KEEP_TRYING_HOURS = 3;
/** A run that stopped at a step is tried again: what stopped it may have passed. After this many it is left to a person. */
export const MOST_FAILURES = 3;

export const onTheHour = (h: number) => `${String(h).padStart(2, '0')}:00`;
/** BEFORE: it will run by itself later. TRYING: now, or as soon as nothing is in the way. OVER: not by itself any more, a person closes the day. */
export type AutoPhase = 'BEFORE' | 'TRYING' | 'OVER';

export interface AutoSchedule { active: boolean; run_hour: number; missing_guests: 'NO_SHOW' | 'WAIT'; set_by: string; set_at: Date | string }
export interface AutoReason { kind: string; count: number }

/** When the hour comes on a calendar day of the branch, and whether it is that time now. A schedule set after the hour has struck begins the next night: nobody switches it on and has the day closed under them. */
export function trying(s: Pick<AutoSchedule, 'run_hour' | 'set_at'>, day: string, timezone: string, now: number): { from: number; before: boolean; now: boolean } {
  const from = zonedToUtcMs(day, onTheHour(s.run_hour), timezone);
  return { from, before: now < from, now: now >= from && now < from + KEEP_TRYING_HOURS * HOUR && new Date(s.set_at).getTime() <= from };
}
export async function loadSchedule(trx: Trx, propertyId: string): Promise<AutoSchedule | undefined> {
  return trx.selectFrom('night_run_schedule').select(['active', 'run_hour', 'missing_guests', 'set_by', 'set_at']).where('property_id', '=', propertyId).executeTakeFirst();
}
export async function loadAttempt(trx: Trx, propertyId: string, businessDate: string) {
  const a = await trx.selectFrom('night_run_attempt').select(['id', 'status', 'reasons', 'error', 'failures', 'last_at', 'told']).where('property_id', '=', propertyId).where('business_date', '=', businessDate).executeTakeFirst();
  return a ? { ...a, reasons: a.reasons as AutoReason[] } : undefined;
}

export interface AutoState { time: string; until: string; phase: AutoPhase; attempt: { status: 'WAITING' | 'FAILED' | 'DONE'; reasons: AutoReason[]; at: Date | string; told: number } | null }
/** Where the run that closes `businessDate` by itself stands, for the reminders and the Night audit screen: it is due on the morning after that day. Null where it is not switched on. */
export async function autoState(trx: Trx, propertyId: string, businessDate: string, timezone: string, now: number): Promise<AutoState | null> {
  const s = await loadSchedule(trx, propertyId);
  if (!s?.active) return null;
  const w = trying(s, addDays(businessDate, 1), timezone, now);
  const a = await loadAttempt(trx, propertyId, businessDate);
  const reopened = !!(await trx.selectFrom('night_audit_run').select('id').where('property_id', '=', propertyId).where('business_date', '=', businessDate).where('status', '=', 'REOPENED').limit(1).executeTakeFirst());
  const phase: AutoPhase = reopened || (a?.failures ?? 0) >= MOST_FAILURES ? 'OVER' : w.before ? 'BEFORE' : w.now ? 'TRYING' : 'OVER';      // a day a manager reopened is theirs to close
  return { time: onTheHour(s.run_hour), until: onTheHour(s.run_hour + KEEP_TRYING_HOURS), phase, attempt: a ? { status: a.status, reasons: a.reasons, at: a.last_at, told: a.told } : null };
}
