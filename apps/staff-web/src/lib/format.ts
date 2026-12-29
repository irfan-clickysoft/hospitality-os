/** The staff app's languages. Defined here, not in i18n/, because the public booking page uses this file and must not reach the staff app's texts. */
export type Locale = 'en' | 'ur' | 'ar';
/** The tag for dates and numbers in a language. Digits stay 0–9 in every language, as on bills and receipts. */
export const intlTag = (l: Locale): string => (l === 'ur' ? 'ur-PK-u-nu-latn' : l === 'ar' ? 'ar-u-nu-latn' : 'en-GB');
/** Display helpers. Business dates are plain YYYY-MM-DD strings (the property's calendar day) and are never run through time zones. */
export const addDays = (d: string, n: number): string => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
export const nightsBetween = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export const dayRange = (from: string, n: number): string[] => Array.from({ length: n }, (_, i) => addDays(from, i));
export const weekday = (d: string, locale: Locale): string => new Intl.DateTimeFormat(intlTag(locale), { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
export const shortDate = (d: string, locale: Locale): string => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
/** Keeps a date or time together, in its own order, inside a sentence written the other way. */
const together = (s: string): string => `\u2068${s}\u2069`;
/** A moment on the hotel's own clock, wherever the person looking is: "22 Dec, 14:05". */
export const dateTime = (iso: string, locale: Locale, timeZone: string): string => together(new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone }).format(new Date(iso)));
/** The same for a guest, in words nobody can take for the other half of the day: "24 December, 4:54 am". */
export const deadlineText = (iso: string, locale: Locale, timeZone: string): string => { const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlTag(locale), { ...o, timeZone }).format(new Date(iso)); return `${together(f({ day: 'numeric', month: 'long' }))}، ${together(f({ hour: 'numeric', minute: '2-digit', hour12: true }))}`.replace('،', locale === 'ur' ? '،' : ','); };
/** The value for an <input type="datetime-local"> that shows this moment on the hotel's clock ("2026-12-28T06:00"), wherever the person typing is. */
export const wallInput = (ms: number, timeZone: string): string => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
/** The moment a datetime-local value means on the hotel's clock, as an ISO instant: what a guest said ("by 6 tomorrow morning") is the hotel's 6, not the browser's. */
export const fromWallInput = (value: string, timeZone: string): string => {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value);
  if (!m) throw new RangeError('expected YYYY-MM-DDTHH:MM');
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const offsetAt = (utc: number) => { const p = Object.fromEntries(fmt.formatToParts(new Date(utc)).map((x) => [x.type, x.value])); return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - utc; };
  let utc = wall - offsetAt(wall);
  utc = wall - offsetAt(utc);                                                                           // a second pass settles daylight-saving changes
  return new Date(utc).toISOString();
};
export const isWeekend = (d: string): boolean => { const w = new Date(`${d}T00:00:00Z`).getUTCDay(); return w === 5 || w === 6; };

/** The currency of the branch on screen, for an amount that does not say its own. The signed-in app sets it (state.tsx). */
let house = 'PKR';
export const setHouseCurrency = (c: string | null | undefined): void => { house = c || 'PKR'; };
export const houseCurrency = (): string => house;

/** "12000.00" → "PKR 12,000" (no decimals when they are zero). */
export function money(amount: string | { amount: string; currency?: string }, currency = house): string {
  const a = typeof amount === 'string' ? amount : amount.amount;
  const cur = typeof amount === 'string' ? currency : amount.currency ?? currency;
  const neg = a.startsWith('-');
  const [whole = '0', frac = '00'] = a.replace('-', '').split('.');
  const w = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '−' : ''}${cur} ${w}${/^0+$/.test(frac) ? '' : '.' + frac}`;
}
export const isZero = (a: { amount: string }): boolean => /^-?0+(\.0+)?$/.test(a.amount);
export const isNegative = (a: { amount: string }): boolean => a.amount.startsWith('-') && !isZero(a);

/** Pakistani numbers to the international form wa.me expects: 0300 1234567 → 923001234567. */
export function whatsappNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const d = phone.replace(/\D/g, '');
  if (d.startsWith('92') && d.length >= 12) return d;
  if (d.startsWith('0') && d.length === 11) return `92${d.slice(1)}`;
  if (d.length >= 10 && d.length <= 15 && !d.startsWith('0')) return d;
  return null;
}
export const newKey = (): string => `ui-${crypto.randomUUID()}`;

/** Branch names without the words they all share: ["Sunset BnB Boulevard", "Sunset BnB Creek"] → ["Boulevard", "Creek"]. Unchanged when that would leave nothing. */
export function branchNames(names: string[]): string[] {
  if (names.length < 2) return names;
  const words = names.map((n) => n.trim().split(/\s+/));
  let k = 0; while (words.every((w) => k < w.length - 1 && w[k] === words[0]![k])) k++;
  return k ? words.map((w) => w.slice(k).join(' ')) : names;
}
