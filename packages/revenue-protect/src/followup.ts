/**
 * Follow-up: what happens, and when, while a booking's advance is outstanding. A branch chooses the steps per kind of booking; the defaults follow the usual practice
 * (request at once, a reminder after an hour, a call after four, the manager after twelve, a last reminder before the deadline, a review at the deadline).
 *
 * The deadline step is a review by a person. Nothing here cancels a booking: an OTA booking is never cancelled because a payment link was not used.
 */
export type Segment = 'SAME_DAY' | 'NEXT_DAY' | 'HIGH_RISK' | 'HIGH_VALUE' | 'MULTI_ROOM' | 'EXTENDED_STAY' | 'PEAK' | 'CORPORATE' | 'FUTURE';
/** Checked in this order: the first that fits a booking decides its steps. */
export const SEGMENTS: readonly Segment[] = ['SAME_DAY', 'NEXT_DAY', 'HIGH_RISK', 'HIGH_VALUE', 'MULTI_ROOM', 'EXTENDED_STAY', 'PEAK', 'CORPORATE', 'FUTURE'];
export type StepAction = 'REMIND' | 'CALL' | 'ESCALATE' | 'FINAL_REMINDER' | 'DEADLINE_REVIEW';
export interface Step {
  key: string; action: StepAction;
  /** Minutes after the guest was asked. */
  afterMinutes?: number;
  /** Minutes before the deadline (0: at the deadline). */
  beforeDeadlineMinutes?: number;
}
export interface FollowUpSettings {
  /** Off until a manager switches it on. */
  active: boolean;
  /** Reminders go by email by themselves where the guest has an address and email is set up; otherwise they wait for a person. */
  autoEmail: boolean;
  /** No guest gets two messages closer together than this. */
  minGapMinutes: number;
  highValueMinor: string; extendedStayNights: number;
  peak: Array<{ from: string; to: string; name?: string }>;
  workflows: Partial<Record<Segment, Step[]>>;
}

const DEFAULT: Step[] = [
  { key: 'remind-1', action: 'REMIND', afterMinutes: 60 },
  { key: 'call-1', action: 'CALL', afterMinutes: 240 },
  { key: 'escalate-1', action: 'ESCALATE', afterMinutes: 720 },
  { key: 'final', action: 'FINAL_REMINDER', beforeDeadlineMinutes: 120 },
  { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 },
];
export const DEFAULT_WORKFLOWS: Record<Segment, Step[]> = {
  SAME_DAY: [{ key: 'call-1', action: 'CALL', afterMinutes: 30 }, { key: 'escalate-1', action: 'ESCALATE', afterMinutes: 90 }, { key: 'final', action: 'FINAL_REMINDER', beforeDeadlineMinutes: 60 }, { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 }],
  NEXT_DAY: [{ key: 'remind-1', action: 'REMIND', afterMinutes: 60 }, { key: 'call-1', action: 'CALL', afterMinutes: 180 }, { key: 'escalate-1', action: 'ESCALATE', afterMinutes: 480 }, { key: 'final', action: 'FINAL_REMINDER', beforeDeadlineMinutes: 120 }, { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 }],
  HIGH_RISK: [{ key: 'remind-1', action: 'REMIND', afterMinutes: 30 }, { key: 'call-1', action: 'CALL', afterMinutes: 90 }, { key: 'escalate-1', action: 'ESCALATE', afterMinutes: 240 }, { key: 'final', action: 'FINAL_REMINDER', beforeDeadlineMinutes: 180 }, { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 }],
  HIGH_VALUE: [{ key: 'remind-1', action: 'REMIND', afterMinutes: 60 }, { key: 'call-1', action: 'CALL', afterMinutes: 120 }, { key: 'escalate-1', action: 'ESCALATE', afterMinutes: 360 }, { key: 'final', action: 'FINAL_REMINDER', beforeDeadlineMinutes: 180 }, { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 }],
  MULTI_ROOM: DEFAULT, EXTENDED_STAY: DEFAULT, PEAK: DEFAULT, CORPORATE: [{ key: 'call-1', action: 'CALL', afterMinutes: 240 }, { key: 'deadline', action: 'DEADLINE_REVIEW', beforeDeadlineMinutes: 0 }], FUTURE: DEFAULT,
};
export const DEFAULT_FOLLOW_UP: FollowUpSettings = { active: false, autoEmail: true, minGapMinutes: 60, highValueMinor: '10000000', extendedStayNights: 7, peak: [], workflows: {} };

export function followUpSettings(saved: Partial<FollowUpSettings> | null | undefined): FollowUpSettings { return { ...DEFAULT_FOLLOW_UP, ...(saved ?? {}), workflows: { ...(saved?.workflows ?? {}) } }; }
export function stepsFor(s: FollowUpSettings, seg: Segment): Step[] { return s.workflows[seg]?.length ? s.workflows[seg]! : DEFAULT_WORKFLOWS[seg]; }

export interface SegmentFacts {
  arrival: string; businessDate: string; nights: number; rooms: number; valueMinor: bigint; companyId: string | null;
  /** The booking's risk when it was made: a high or critical one is followed up sooner and more often. */
  riskLevel?: string | null;
}
export function segmentOf(f: SegmentFacts, s: FollowUpSettings): Segment {
  const days = Math.round((Date.parse(f.arrival) - Date.parse(f.businessDate)) / 86_400_000);
  if (days <= 0) return 'SAME_DAY';
  if (days === 1) return 'NEXT_DAY';
  if (f.riskLevel === 'HIGH' || f.riskLevel === 'CRITICAL') return 'HIGH_RISK';
  if (f.valueMinor >= BigInt(s.highValueMinor)) return 'HIGH_VALUE';
  if (f.rooms > 1) return 'MULTI_ROOM';
  if (f.nights >= s.extendedStayNights) return 'EXTENDED_STAY';
  if (s.peak.some((p) => f.arrival >= p.from && f.arrival <= p.to)) return 'PEAK';
  if (f.companyId) return 'CORPORATE';
  return 'FUTURE';
}

/** When a step falls due. Null: it never does for this booking (a step counted back from a deadline the booking does not have). */
export function stepTime(step: Step, baseMs: number, deadlineMs: number | null): number | null {
  if (step.beforeDeadlineMinutes !== undefined) return deadlineMs === null ? null : deadlineMs - step.beforeDeadlineMinutes * 60_000;
  return baseMs + (step.afterMinutes ?? 0) * 60_000;
}
/**
 * The steps due now that have not been done. A step that would only fall due after the deadline is left out (the deadline review covers it),
 * and so is every guest message once the deadline has passed.
 */
export function dueSteps(steps: readonly Step[], o: { baseMs: number; deadlineMs: number | null; nowMs: number; done: ReadonlySet<string> }): Array<Step & { at: number }> {
  const out: Array<Step & { at: number }> = [];
  for (const st of steps) {
    if (o.done.has(st.key)) continue;
    const at = stepTime(st, o.baseMs, o.deadlineMs);
    if (at === null || at > o.nowMs) continue;
    const message = st.action === 'REMIND' || st.action === 'FINAL_REMINDER';
    if (o.deadlineMs !== null && st.action !== 'DEADLINE_REVIEW' && at > o.deadlineMs) continue;
    if (message && o.deadlineMs !== null && o.nowMs >= o.deadlineMs) continue;
    out.push({ ...st, at });
  }
  return out.sort((a, b) => a.at - b.at);
}

export function validateSteps(steps: readonly Step[]): string | null {
  if (steps.length > 12) return 'At most 12 steps';
  const keys = new Set<string>();
  for (const s of steps) {
    if (!/^[a-z0-9-]{1,24}$/.test(s.key) || keys.has(s.key)) return 'Each step needs its own short name';
    keys.add(s.key);
    if ((s.afterMinutes === undefined) === (s.beforeDeadlineMinutes === undefined)) return 'Give each step either minutes after asking or minutes before the deadline';
    const m = s.afterMinutes ?? s.beforeDeadlineMinutes!;
    if (!Number.isInteger(m) || m < 0 || m > 30 * 24 * 60) return 'Minutes between 0 and 30 days';
  }
  return null;
}
