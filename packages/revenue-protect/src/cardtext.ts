/**
 * Text that staff type (notes, evidence, references) must never carry a payment card number: Stay360 stores no card data (docs/revenue-protect/09-security-and-pci.md).
 * A run of 14 to 19 digits that passes the Luhn check is taken for one: written together, or in the groups cards are printed in (fours, or 4-6-5 and 4-6-4),
 * with single spaces or dashes between them. Shorter runs are left alone, so phone numbers (up to 12 digits), OTA reservation numbers and Pakistani CNICs
 * (13 digits) are never mistaken for a card; nor are lists of numbers such as room numbers or amounts.
 */
export function looksLikeCardNumber(text: string): boolean {
  for (const m of text.matchAll(/\d(?:[ -]?\d)*/g)) {
    const groups = m[0].split(/[ -]/).map((g) => g.length);
    const printed = groups.length === 1 || groups.slice(0, -1).every((n) => n === 4) || ['4,6,5', '4,6,4'].includes(groups.join(','));
    const digits = m[0].replace(/[ -]/g, '');
    if (printed && digits.length >= 14 && digits.length <= 19 && luhn(digits)) return true;
  }
  return false;
}

/** Whether any text anywhere in a request body looks like a card number. */
export function holdsCardNumber(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return looksLikeCardNumber(value);
  if (Array.isArray(value)) return value.some((v) => holdsCardNumber(v, depth + 1));
  if (value && typeof value === 'object') return Object.values(value).some((v) => holdsCardNumber(v, depth + 1));
  return false;
}

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
  }
  return sum % 10 === 0;
}
