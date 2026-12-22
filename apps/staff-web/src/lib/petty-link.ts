/** Where a petty cash item in the inbox or the bell leads: a summary opens itself, anything else opens the branch's petty cash. */
export const pettyTarget = (i: { kind: string; id: string }): string =>
  ['PETTY_TO_APPROVE', 'PETTY_RETURNED', 'PETTY_APPROVED'].includes(i.kind) ? `/finance?tab=petty&claim=${i.id.split(':')[1]}` : '/finance?tab=petty';
