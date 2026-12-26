/**
 * Text that staff type (notes, evidence, references) must never carry a payment card number: Stay360 stores no card data (docs/revenue-protect/09-security-and-pci.md).
 *
 * The digits are read in groups. Groups joined by a space (up to three, any kind), a dash, a dot, a slash or a line break belong together, and every run of
 * consecutive groups is tried on its own, so a card number is found whatever is written next to it: an expiry date, a security code, a number before it.
 * A run is taken for a card number when it is written together or in the groups cards are printed in (fours, or 4-6-5 and 4-6-4), has 14 to 19 digits,
 * starts as payment cards do (2 to 6: Visa, Mastercard, American Express, UnionPay, PayPak, JCB, Discover and the rest), and passes the Luhn check.
 * Shorter runs are left alone, so phone numbers (up to 12 digits), OTA reservation numbers and Pakistani CNICs (13 digits) are never mistaken for a card.
 * Printed groups are taken only from the start of a list of four-digit numbers (a card, then perhaps its expiry), so a longer list of room numbers or
 * amounts is refused no more often than a list of four; the first digit keeps most such lists out. Urdu and Arabic digits are read as digits.
 */
export function looksLikeCardNumber(text: string): boolean {
  const s = text.replace(/[\u0660-\u0669\u06F0-\u06F9\uFF10-\uFF19]/g, (c) => String((c.charCodeAt(0) - (c >= '\uFF10' ? 0xff10 : c >= '\u06F0' ? 0x06f0 : 0x0660))));
  let run: string[] = []; let end = -1;
  const groups: string[][] = [];
  for (const m of s.matchAll(/\d+/g)) {
    const between = end < 0 ? '' : s.slice(end, m.index);
    if (end >= 0 && !SEPARATOR.test(between)) { groups.push(run); run = []; }
    run.push(m[0]); end = m.index! + m[0].length;
  }
  if (run.length) groups.push(run);
  for (const g of groups) {
    for (let i = 0; i < g.length; i++) {
      let digits = '';
      const midList = i > 0 && g[i]!.length === 4 && g[i - 1]!.length === 4;                     // in the middle of a list of four-digit numbers
      for (let j = i; j < g.length; j++) {
        digits += g[j]; if (digits.length > 19) break;
        const lens = g.slice(i, j + 1).map((x) => x.length);
        const printed = lens.length === 1 || (!midList && (lens.slice(0, -1).every((n) => n === 4) || ['4,6,5', '4,6,4'].includes(lens.join(','))));
        if (printed && digits.length >= 14 && digits[0]! >= '2' && digits[0]! <= '6' && luhn(digits)) return true;
      }
    }
  }
  return false;
}
/** What may stand between the groups of one card number: one to three spaces of any kind, or a dash, dot or slash with spaces around it, or one line break. */
const SEPARATOR = /^(?:[ \t\u00a0\u2007\u202f]{1,3}|[ \t\u00a0\u2007\u202f]{0,2}[-.\/\u2010-\u2013][ \t\u00a0\u2007\u202f]{0,2}|[ \t]*\r?\n[ \t]*)$/;

/** Whether any text anywhere in a request body looks like a card number: in its values, numbers included, and in its keys. */
export function holdsCardNumber(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === 'string') return looksLikeCardNumber(value);
  if (typeof value === 'number' || typeof value === 'bigint') return looksLikeCardNumber(String(value));
  if (Array.isArray(value)) return value.some((v) => holdsCardNumber(v, depth + 1));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => looksLikeCardNumber(k) || holdsCardNumber(v, depth + 1));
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
