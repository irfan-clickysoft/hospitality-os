/** Digits as they come from an Urdu or Arabic keyboard, in the form the server reads. */
const latin = (s: string) => s.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

/** An amount as people type it ("5,000", " 2500.50 ") in the form the server takes; null when it is not an amount above zero. */
export function readAmount(typed: string): string | null {
  const s = latin(typed).replace(/[,،٬\s]/g, '');
  return /^\d{1,9}(\.\d{1,2})?$/.test(s) && Number(s) > 0 ? s : null;
}
/** A quantity ("2", "1.5"): null when it cannot be read, so that a slip is never taken for one. */
export function readQuantity(typed: string): number | null {
  const s = latin(typed).trim();
  return /^\d{1,4}(\.\d{1,3})?$/.test(s) && Number(s) > 0 ? Number(s) : null;
}
/** Price × quantity to the paisa, rounded as the server rounds it. */
export const lineTotal = (price: string, quantity: number): string => (Math.floor((Math.round(Number(price) * 100) * Math.round(quantity * 1000) + 500) / 1000) / 100).toFixed(2);
