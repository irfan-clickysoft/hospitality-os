/**
 * Before a booking is marked a no-show: has the guest really not come, is it late enough, did anyone promise a late arrival, what may be charged, what the OTA must be told,
 * and how many room nights go back on sale. The checks guide a person. The night audit applies one of them itself: a guaranteed booking whose late-arrival time has not
 * passed is held, not marked a no-show (apps/api/src/night-audit/late-arrivals.ts).
 */

/** The guarantees under which the room is kept for the guest all night, and the night may be charged if they do not come. */
export const GUARANTEED_TYPES = ['DEPOSIT', 'COMPANY', 'OTA_PREPAID', 'CARD'] as const;
export const isGuaranteed = (guaranteeType: string | null | undefined): boolean => (GUARANTEED_TYPES as readonly string[]).includes(guaranteeType ?? '');

export interface NoShowLine { id: string; status: 'OPTION' | 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT' | 'CANCELLED' | 'NO_SHOW'; arrival: string; departure: string; noShowFeeMinor: bigint }
export interface NoShowInput {
  lines: NoShowLine[];
  businessDate: string; nowMs: number;
  /** The guest's expected arrival time on the arrival date, if known, as an instant. */
  expectedArrivalMs: number | null;
  /** The branch's usual cut-off for arrivals on the arrival date, as an instant. */
  cutoffMs: number;
  graceMinutes: number;
  /** A late arrival someone promised, until this instant. */
  lateArrivalUntilMs: number | null;
  guaranteed: boolean;
  depositHeldMinor: bigint;
  /** Fees already posted for this booking. */
  feesPostedMinor: bigint;
  ota: { source: string; reportHours: number; firstCheckInMs: number } | null;
}
export type CheckKey = 'NOT_CHECKED_IN' | 'ARRIVAL_DAY' | 'EXPECTED_TIME_PASSED' | 'NO_LATE_ARRIVAL_PROMISE' | 'GUARANTEED_ROOM_HELD' | 'OTA_REPORT' | 'FEE_LIMIT';
export interface NoShowCheck { key: CheckKey; ok: boolean; blocking: boolean; params?: Record<string, string | number | null> }
export interface NoShowReview {
  eligible: boolean; lineIds: string[]; checks: NoShowCheck[];
  maxFeeMinor: bigint; depositHeldMinor: bigint; toCollectMinor: bigint;
  otaReportBy: string | null;
  /** Nights from tonight to departure on the rooms that did not arrive: what can be sold again. */
  roomNightsReturned: number;
}

const days = (a: string, b: string) => Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000));

export function reviewNoShow(i: NoShowInput): NoShowReview {
  const due = i.lines.filter((l) => l.status === 'CONFIRMED' && l.arrival <= i.businessDate);
  const waiting = i.lines.filter((l) => l.status === 'CONFIRMED');
  const arrival = waiting.map((l) => l.arrival).sort()[0] ?? null;
  const checks: NoShowCheck[] = [];
  checks.push({ key: 'NOT_CHECKED_IN', ok: waiting.length > 0, blocking: true, params: { rooms: waiting.length } });
  checks.push({ key: 'ARRIVAL_DAY', ok: due.length > 0, blocking: true, params: { arrival } });
  const pastDay = !!arrival && i.businessDate > arrival;                                // the night audit has already closed the arrival day
  const expected = i.expectedArrivalMs !== null ? i.expectedArrivalMs + i.graceMinutes * 60_000 : null;
  const after = Math.max(i.cutoffMs, expected ?? 0);
  checks.push({ key: 'EXPECTED_TIME_PASSED', ok: pastDay || i.nowMs >= after, blocking: true, params: { after: new Date(after).toISOString() } });
  const promise = i.lateArrivalUntilMs !== null && i.lateArrivalUntilMs > i.nowMs;
  checks.push({ key: 'NO_LATE_ARRIVAL_PROMISE', ok: !promise, blocking: true, params: { until: i.lateArrivalUntilMs ? new Date(i.lateArrivalUntilMs).toISOString() : null } });
  if (i.guaranteed) checks.push({ key: 'GUARANTEED_ROOM_HELD', ok: pastDay, blocking: false });       // a guaranteed room is normally kept until the night audit
  const maxFee = due.reduce((a, l) => a + l.noShowFeeMinor, 0n);
  checks.push({ key: 'FEE_LIMIT', ok: true, blocking: false, params: { max: maxFee.toString(), deposit: i.depositHeldMinor.toString() } });
  let reportBy: string | null = null;
  if (i.ota) { reportBy = new Date(i.ota.firstCheckInMs + i.ota.reportHours * 3_600_000).toISOString(); checks.push({ key: 'OTA_REPORT', ok: false, blocking: false, params: { source: i.ota.source, by: reportBy } }); }
  const eligible = checks.every((c) => c.ok || !c.blocking);
  const toCollect = maxFee - i.depositHeldMinor - i.feesPostedMinor;
  return { eligible, lineIds: due.map((l) => l.id), checks, maxFeeMinor: maxFee, depositHeldMinor: i.depositHeldMinor, toCollectMinor: toCollect > 0n ? toCollect : 0n, otaReportBy: reportBy,
    roomNightsReturned: due.reduce((a, l) => a + days(l.arrival > i.businessDate ? l.arrival : i.businessDate, l.departure), 0) };
}
