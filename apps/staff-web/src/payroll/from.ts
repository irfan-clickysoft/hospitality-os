/** Where payroll money came from or went, from the choice in the list: the branch's cash, cash somebody keeps ("KEPT:" and its id), or a bank account. */
export const payFrom = (v: string) => (v === 'CASH' ? { book: 'CASH' } : v.startsWith('KEPT:') ? { book: 'CASH', cashAccountId: v.slice(5) } : { book: 'BANK', accountId: v });
