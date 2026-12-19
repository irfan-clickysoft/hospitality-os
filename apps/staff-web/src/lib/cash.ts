/** Cashier drawer helpers. */

/** An amount the cashier typed ("15,938" or "15938.00") against an amount from the API, compared to the paisa. Blank counts as zero. */
export const sameAmount = (typed: string, a: { amount: string }) => {
  const n = Number(typed.replace(/,/g, '').trim() || '0');
  return Number.isFinite(n) && Math.round(n * 100) === Math.round(Number(a.amount) * 100);
};

/** Desk (register) names match ignoring case and spaces at either end, as the API matches them. */
export const sameDesk = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
