/** What one connected outside app (the voice agent) may touch: one business, the branches its approver chose, and its scopes. Built only from a verified key or token. */
export interface Reach { tenantId: string; connectionId: string; approverId: string; propertyIds: string[]; scopes: string[] }
export type Scope = 'guest_info.read' | 'callback.write';

/** A problem worded for the guest on the phone (a wrong date, a branch we don't have). Anything else is reported as a general error, never with internal detail. */
export class GuestFacingError extends Error {}
