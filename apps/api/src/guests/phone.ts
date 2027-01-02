/** Countries where a number dialled at home starts with 0, and the country code that takes its place. */
const TRUNK_ZERO: Record<string, string> = { PK: '92', GB: '44', AE: '971', SA: '966', IN: '91', BD: '880', AU: '61' };
/** Countries that share the code +1, where a number is ten digits. */
const PLUS_ONE = new Set(['US', 'CA']);

/**
 * Normalises phone numbers to digits with the country code, so the same person is found however the number was typed. A number without a country code is read
 * as one of the hotel's own country (homeCountry()): in Pakistan 0300 1234567 is 923001234567, in the United States (312) 555-0142 is 13125550142.
 * Migration 0203 holds the same rules in SQL, for the numbers saved before.
 */
export function normalizePhone(raw: string | null | undefined, home: string): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, ''); let abroad = raw.replace(/[^\d+]/g, '').startsWith('+');
  if (PLUS_ONE.has(home) && !abroad && /^011\d{7,}$/.test(d)) { d = d.slice(3); abroad = true; }       // dialled abroad from there
  if (d.startsWith('00')) { d = d.slice(2); abroad = true; }
  const code = TRUNK_ZERO[home];
  if (code && (home === 'PK' ? /^0\d{10}$/ : /^0\d{8,10}$/).test(d)) d = `${code}${d.slice(1)}`;
  if (PLUS_ONE.has(home) && !abroad && /^[2-9]\d{9}$/.test(d)) d = `1${d}`;
  return d.length < 7 || d.length > 15 ? null : d;
}
/** Excel strips the leading zero of 0300-1234567. */
export function phoneFromSheet(raw: string, home: string): string { const d = raw.replace(/[^\d+]/g, ''); return home === 'PK' && /^3\d{9}$/.test(d) ? `0${d}` : raw; }
/** A number to show as an example of how to type one. */
export const phoneExample = (home: string): string => (home === 'PK' ? '0300 1234567 or +44 7700 900123' : PLUS_ONE.has(home) ? '(312) 555-0142 or +44 7700 900123' : '+44 7700 900123');
