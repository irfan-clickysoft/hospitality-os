/** Translating many texts at once: each English line goes out with its code before it, and the Urdu that comes back is matched by that code, whatever happened to the order or to the lines in between. */
export interface SheetLine { code: string; text: string }
/** For whoever, or whatever app, translates the sheet: always in English, as the texts are. */
const INTRO = 'Translate each line below into simple, polite Urdu for hotel guests. Keep the code in brackets at the start of every line, one line for each code. Keep names, prices, phone numbers and times as they are.';
export const urduSheet = (lines: SheetLine[], intro = INTRO): string => [intro, '', ...lines.map((x) => `[${x.code}] ${x.text}`)].join('\n');

/** What was pasted back: the Urdu for each code. A line whose code is not on the page, or that has no Urdu in it (the English pasted as it was), is counted apart. */
export function readSheet(pasted: string, codes: Set<string>): { found: Map<string, string>; unknown: number; notUrdu: number } {
  const found = new Map<string, string>(); let unknown = 0, notUrdu = 0;
  for (const row of pasted.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').split(/\r?\n/)) {
    const m = /^\W*?\[?([0-9a-f]{6})\]?[\s:.)\-–—|]+(\S.*)$/i.exec(row); if (!m) continue; const code = m[1]!.toLowerCase(), said = m[2]!.replace(/\*\*/g, '').trim();
    if (!codes.has(code)) unknown++; else if (!/[\u0600-\u06ff]/.test(said)) notUrdu++; else found.set(code, said);
  }
  return { found, unknown, notUrdu };
}
