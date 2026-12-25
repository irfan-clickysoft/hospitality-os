/**
 * Staff-assisted OTA workflows. Stay360 has no live connection to any OTA (docs/channel-manager §B.2, founder decision N-18), so every step that happens at the OTA
 * is done by a person in the OTA's extranet and recorded here with the OTA's reference. The system enforces the order, the waiting times and who may do what,
 * and it only releases rooms once the OTA has accepted the cancellation. It never reports a card as invalid by itself, and an unpaid payment link is not a card problem.
 */
export type CaseKind = 'INVALID_CARD' | 'OTA_CANCELLATION' | 'OTA_NO_SHOW' | 'CHARGEBACK';
export type CaseStatus = 'OPEN' | 'DONE' | 'CLOSED';
/** What the OTA or the provider was told, as a genuine card failure: never "did not pay the link". */
export const CARD_FAILURES = ['DECLINED_BY_ISSUER', 'EXPIRED', 'INVALID_NUMBER', 'INSUFFICIENT_FUNDS', 'CARD_NOT_ACCEPTED', 'AUTHENTICATION_FAILED'] as const;
export const VALIDATED_VIA = ['CARD_TERMINAL', 'PAYMENT_PROVIDER', 'OTA_CARD_TOOL'] as const;

export interface StepDef {
  key: string;
  who: 'STAFF' | 'MANAGER';
  /** The OTA's or provider's own reference must be recorded. */
  reference?: boolean;
  /** Choices the person makes; some end the case. */
  outcomes?: Record<string, 'NEXT' | 'DONE' | 'CLOSED'>;
  /** Starts a wait before the next step may be done. */
  startsWait?: 'CARD_REPLACEMENT' | 'CANCELLATION_WAIT';
  /** What the system does once this step is recorded. */
  effect?: 'CANCEL_BOOKING' | 'MARK_NO_SHOW';
}
export const CASE_STEPS: Record<CaseKind, StepDef[]> = {
  INVALID_CARD: [
    { key: 'REPORTED_TO_OTA', who: 'STAFF', reference: true, startsWait: 'CARD_REPLACEMENT' },
    { key: 'RECHECKED', who: 'STAFF', outcomes: { CARD_UPDATED: 'CLOSED', STILL_INVALID: 'NEXT' } },
    { key: 'CANCELLATION_APPROVED', who: 'MANAGER', outcomes: { APPROVED: 'NEXT', KEEP_BOOKING: 'CLOSED' } },
    { key: 'CANCELLATION_SUBMITTED', who: 'STAFF', reference: true },
    { key: 'OTA_CONFIRMED', who: 'STAFF', reference: true, outcomes: { ACCEPTED: 'NEXT', REFUSED: 'CLOSED' }, effect: 'CANCEL_BOOKING' },
    { key: 'AVAILABILITY_REOPENED', who: 'STAFF', outcomes: { DONE: 'DONE' } },
  ],
  OTA_CANCELLATION: [
    { key: 'CANCELLATION_APPROVED', who: 'MANAGER', outcomes: { APPROVED: 'NEXT', KEEP_BOOKING: 'CLOSED' }, startsWait: 'CANCELLATION_WAIT' },
    { key: 'CANCELLATION_SUBMITTED', who: 'STAFF', reference: true },
    { key: 'OTA_CONFIRMED', who: 'STAFF', reference: true, outcomes: { ACCEPTED: 'NEXT', REFUSED: 'CLOSED' }, effect: 'CANCEL_BOOKING' },
    { key: 'AVAILABILITY_REOPENED', who: 'STAFF', outcomes: { DONE: 'DONE' } },
  ],
  OTA_NO_SHOW: [
    { key: 'REPORTED_TO_OTA', who: 'STAFF', reference: true, effect: 'MARK_NO_SHOW' },
    { key: 'AVAILABILITY_REOPENED', who: 'STAFF', outcomes: { DONE: 'DONE' } },
  ],
  CHARGEBACK: [
    { key: 'EVIDENCE_SENT', who: 'STAFF', reference: true },
    { key: 'DECIDED', who: 'MANAGER', outcomes: { WON: 'DONE', LOST: 'DONE', ACCEPTED: 'DONE' } },
  ],
};

export interface CaseState { kind: CaseKind; status: CaseStatus; done: string[]; waitUntilMs: number | null }
export type StepRefusal = 'CASE_CLOSED' | 'NOT_NEXT' | 'WAIT_NOT_OVER' | 'REFERENCE_NEEDED' | 'OUTCOME_NEEDED' | 'MANAGER_ONLY';

export function nextStep(c: Pick<CaseState, 'kind' | 'status' | 'done'>): StepDef | null {
  if (c.status !== 'OPEN') return null;
  return CASE_STEPS[c.kind].find((s) => !c.done.includes(s.key)) ?? null;
}
/** Whether this step may be recorded now, and if not, why. */
export function checkStep(c: CaseState, step: string, i: { reference?: string | null; outcome?: string | null; manager: boolean; nowMs: number }): StepRefusal | null {
  if (c.status !== 'OPEN') return 'CASE_CLOSED';
  const next = nextStep(c);
  if (!next || next.key !== step) return 'NOT_NEXT';
  if (c.waitUntilMs !== null && i.nowMs < c.waitUntilMs) return 'WAIT_NOT_OVER';
  if (next.who === 'MANAGER' && !i.manager) return 'MANAGER_ONLY';
  if (next.reference && !(i.reference && i.reference.trim().length >= 2)) return 'REFERENCE_NEEDED';
  if (next.outcomes && !(i.outcome && i.outcome in next.outcomes)) return 'OUTCOME_NEEDED';
  return null;
}
/** What recording the step leads to: the case's new status, and the effect to carry out (only on the way forward). */
export function afterStep(c: CaseState, step: StepDef, outcome: string | null): { status: CaseStatus; effect: StepDef['effect'] | null } {
  const go = step.outcomes && outcome ? step.outcomes[outcome]! : 'NEXT';
  const last = CASE_STEPS[c.kind].at(-1)!.key === step.key;
  const status: CaseStatus = go === 'CLOSED' ? 'CLOSED' : go === 'DONE' || last ? 'DONE' : 'OPEN';
  return { status, effect: go === 'CLOSED' ? null : step.effect ?? null };
}
