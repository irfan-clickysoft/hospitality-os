import { z } from 'zod';
import { businessDate, uuid } from '../property-setup/schemas.js';

export const EXCEPTION_KINDS = ['OPEN_CASHIER_SESSION', 'DEPARTURE_OVERDUE', 'LEDGER_INVARIANT', 'INVENTORY_INVARIANT', 'EARLY_AUDIT', 'ARRIVAL_PENDING', 'LATE_ARRIVAL_HELD', 'HOLD_WITH_MONEY', 'PENDING_BANK_TRANSFER', 'VOID_WAITING', 'DAY_USE_IN_HOUSE'] as const;
export const StartRun = z.object({
  /** Proceed past these blocking exceptions. Needs the override permission, a fresh second factor and a reason for each. */
  overrides: z.array(z.object({ kind: z.enum(EXCEPTION_KINDS), reason: z.string().trim().min(3).max(300) })).max(10).default([]),
});
export const RunsQuery = z.object({ limit: z.coerce.number().int().min(1).max(60).default(15) });
export const ReportsQuery = z.object({ from: businessDate.optional(), to: businessDate.optional(), limit: z.coerce.number().int().min(1).max(366).default(31) });
export const RunParam = z.object({ id: uuid });
/** Reopening the last closed day: the run being reopened (as the person saw it) and why. */
export const ReopenDay = z.object({ runId: uuid, reason: z.string().trim().min(5).max(500) }).strict();
/** The night audit that runs by itself at this branch: on or off, the hour (on the branch's clock, the morning after), and whether guests who have not come are marked as no-shows or left for a person to look at. */
export const Automatic = z.object({ active: z.boolean(), hour: z.number().int().min(0).max(8).default(5), missingGuests: z.enum(['NO_SHOW', 'WAIT']).default('NO_SHOW') }).strict();
