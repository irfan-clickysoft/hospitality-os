/**
 * Text that staff type (notes, evidence, references) must never carry a payment card number: Stay360 stores no card data (docs/revenue-protect/09-security-and-pci.md).
 *
 * The digits are read in groups. Groups joined by a space (up to three, any kind), a dash, a dot, a slash or a line break belong together, and every run of
 * consecutive groups is tried on its own, so a card number is found whatever is written next to it: an expiry date, a security code, a number before it.
 * A run is taken for a card number when it is written together or in the groups cards are printed in (fours, or 4-6-5 and 4-6-4), starts with the digits
 * of a card network and has a length that network issues (NETWORKS: Visa 16 or 19, Mastercard 16, American Express 15, the others 14 to 19), and passes
 * the Luhn check. Shorter runs are left alone, so phone numbers (up to 12 digits), OTA reservation numbers and Pakistani CNICs (13 digits) are never
 * mistaken for a card. Printed groups are taken only from the start of a list of four-digit numbers (a card, then perhaps its expiry), so a longer list of
 * room numbers or amounts is refused no more often than a list of four; the networks' leading digits keep most such lists out (years, 20xx and 21xx,
 * and floors 31 to 33 start no card), and so does the shape of a list: three or more four-digit numbers on one floor (the same first two digits), or all
 * round (ending in 00). A printed card has that shape about once in a million numbers. Urdu and Arabic digits are read as digits.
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
        if (printed && digits.length >= 14 && issued(digits) && luhn(digits) && !aList(g.slice(i, j + 1))) return true;
      }
    }
  }
  return false;
}
/**
 * The leading digits of the card networks (ISO/IEC 7812 issuer ranges as the networks publish them) and the lengths of the numbers each issues,
 * from 14 digits up: shorter runs are never taken for a card.
 */
const ANY = [14, 15, 16, 17, 18, 19];
const NETWORKS: ReadonlyArray<readonly [from: string, to: string, lengths: readonly number[]]> = [
  ['2200', '2220', ANY],                   // Mir, Troy, and PayPak (Pakistan: 22054300 to 22064299)
  ['2221', '2720', [16]],                  // Mastercard
  ['30', '30', ANY], ['36', '36', ANY], ['38', '39', ANY],   // Diners Club
  ['34', '34', [15]], ['37', '37', [15]], // American Express
  ['35', '35', ANY],                       // JCB, RuPay
  ['4', '4', [16, 19]],                    // Visa (13-digit Visa numbers are no longer issued)
  ['50', '50', ANY], ['56', '59', ANY],   // Maestro, Verve, RuPay, Dankort
  ['51', '55', [16]],                      // Mastercard
  ['60', '65', ANY], ['67', '67', ANY],   // Discover, UnionPay, RuPay, Troy, Elo, Maestro
  ['9792', '9792', [16]],                  // Troy
];
/** Groups that read as a list, not a card: at least three four-digit numbers all on one floor, or all round. */
function aList(groups: readonly string[]): boolean {
  const fours = groups.filter((x) => x.length === 4);
  return fours.length >= 3 && (fours.every((x) => x.slice(0, 2) === fours[0]!.slice(0, 2)) || fours.every((x) => x.endsWith('00')));
}
function issued(digits: string): boolean {
  return NETWORKS.some(([from, to, lengths]) => { const head = digits.slice(0, from.length); return head >= from && head <= to && lengths.includes(digits.length); });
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
