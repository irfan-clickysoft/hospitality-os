/** What the hotel typed in its settings (its rules, its terms, a room's description) is stored in one language, mostly English. Its Urdu is kept line by line beside it.
    The server lists the same lines (apps/api/src/guest-portal/hotel-texts.ts); both sides must cut a text the same way. */
export type OwnWords = Record<string, string>;
const MARK = /^\s*(?:(?:[-–—•*·▪●]|(?:\d{1,2}|[۰-۹٠-٩]{1,2})(?:\.\d{1,2})*[.)۔]|[a-zA-Z][.)])\s+)?/;

/** A line without its number or dash, and with single spaces: "2.  Quiet hours" and "- Quiet hours" are the same line to translate. */
export const lineOf = (row: string): string => row.replace(MARK, '').trim().replace(/\s+/g, ' ');
export const isUrdu = (x: string): boolean => /[\u0600-\u06ff]/.test(x);
/** Which way a line runs. An Urdu sentence may begin with the hotel's English name, so its first letter does not decide. */
export const dirOf = (x: string): 'rtl' | 'ltr' => (isUrdu(x) ? 'rtl' : 'ltr');
/** The text with every line that has an Urdu version put into Urdu. Numbers and dashes stay, and a line without one stays as the hotel wrote it. */
export function inUrdu(text: string, words: OwnWords): string {
  return text.split(/\r?\n/).map((row) => { const line = lineOf(row); const ur = line && Object.hasOwn(words, line) ? words[line] : undefined; return ur ? `${MARK.exec(row)?.[0] ?? ''}${ur}` : row; }).join('\n');
}
