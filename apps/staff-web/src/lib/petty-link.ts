/** Where a petty cash item in the inbox or the bell leads: a summary opens itself, anything else opens the branch's petty cash. */
export const pettyTarget = (i: { kind: string; id: string }): string =>
  ['PETTY_TO_APPROVE', 'PETTY_RETURNED', 'PETTY_APPROVED'].includes(i.kind) ? `/finance?tab=petty&claim=${i.id.split(':')[1]}` : '/finance?tab=petty';
/** Where leave waiting to be approved leads: the branch's Leave screen. */
export const LEAVE_TARGET = '/admin?tab=leave';
export const LINEN_TARGET = '/housekeeping?tab=linen';
/** Guest laundry: a bag that is late, or whose guest leaves today, is handed back or cancelled on the laundry tab. */
export const LAUNDRY_TARGET = '/housekeeping?tab=laundry';
/** Utilities inbox items (a reading that is late, a reading that jumped) open the Utilities tab. */
export const UTILITY_TARGET = '/tasks?tab=utilities';
/** Where a pay run in the inbox or the bell leads: the run itself. */
export const payrollTarget = (i: { id: string }): string => `/payroll?tab=runs&run=${i.id.split(':')[1]}`;
/** A purchase order that waits, is late, or whose bill differs opens itself. */
export const purchaseTarget = (i: { id: string }): string => `/finance?tab=purchases&order=${i.id.split(':')[1]}`;
/** A month's incentives in the inbox or the bell open that month at that branch. */
export const incentiveTarget = (i: { id: string }): string => { const [, month, branch] = i.id.split(':'); return `/payroll?tab=incentives&month=${month}&branch=${branch}`; };
