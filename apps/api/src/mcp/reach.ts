/** What one connected outside app (the voice agent) may touch: one business, the branches its approver chose, and its scopes. Built only from a verified key or token. */
export interface Reach { tenantId: string; connectionId: string; approverId: string; propertyIds: string[]; scopes: string[] }
/** What the voice platform tells us about the call in progress: the caller's number when it is shown (Vapi sends X-Customer-Number on tool calls). */
export interface CallInfo { callerNumber: string | null }
export type Scope = 'guest_info.read' | 'callback.write';

/** A problem worded for the guest on the phone (a wrong date, a branch we don't have). Anything else is reported as a general error, never with internal detail. */
export class GuestFacingError extends Error {}
