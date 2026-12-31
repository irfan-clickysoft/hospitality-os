/** Where a petty cash item in the inbox or the bell leads: a summary opens itself, anything else opens the branch's petty cash. */
export const pettyTarget = (i: { kind: string; id: string }): string =>
  ['PETTY_TO_APPROVE', 'PETTY_RETURNED', 'PETTY_APPROVED'].includes(i.kind) ? `/finance?tab=petty&claim=${i.id.split(':')[1]}` : '/finance?tab=petty';
/** Where leave waiting to be approved leads: the branch's Leave screen. */
export const LEAVE_TARGET = '/admin?tab=leave';
export const LINEN_TARGET = '/housekeeping?tab=linen';
/** Where a pay run in the inbox or the bell leads: the run itself. */
export const payrollTarget = (i: { id: string }): string => `/payroll?tab=runs&run=${i.id.split(':')[1]}`;
