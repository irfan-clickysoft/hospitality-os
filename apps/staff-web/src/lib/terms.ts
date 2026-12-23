/** A hotel's terms as typed, one thought a line, read into headings, points and paragraphs. Only the layout is ours: every word and number stays as the hotel wrote it. */
export type TermsBlock = { kind: 'heading'; text: string; mark?: string } | { kind: 'text'; text: string } | { kind: 'points'; items: { mark: string | null; text: string }[] };

const DASH = /^[-–—•*·▪●]\s+(.+)$/;
const NUMBER = /^((?:\d{1,2}|[۰-۹٠-٩]{1,2})(?:\.\d{1,2})*[.)۔]?|[a-zA-Z][.)])\s+(.+)$/;
const isNumbered = (x: string) => { const m = NUMBER.exec(x); return m && /[.)۔]/.test(m[1]!) ? { mark: m[1]!, text: m[2]! } : null; };       // "2 guests may…" is a sentence, not point 2
const ends = (x: string) => /[.!?؟۔;,]$/.test(x);

export function readTerms(raw: string): TermsBlock[] {
  const rows = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean); const out: TermsBlock[] = [];
  const point = (mark: string | null, text: string) => { const last = out[out.length - 1]; if (last?.kind === 'points' && (last.items[0]!.mark === null) === (mark === null)) last.items.push({ mark, text }); else out.push({ kind: 'points', items: [{ mark, text }] }); };
  rows.forEach((row, i) => {
    const next = rows[i + 1]; const dash = DASH.exec(row); if (dash) return point(null, dash[1]!);
    const n = isNumbered(row);
    // a short numbered line with its text on the line below is a title: "2. Identity"
    if (n) { if (next && !isNumbered(next) && !ends(n.text) && n.text.length <= 70) return void out.push({ kind: 'heading', mark: n.mark, text: n.text }); return point(n.mark, n.text); }
    if (next && row.length <= 70 && row.endsWith(':')) return void out.push({ kind: 'heading', text: row });
    out.push({ kind: 'text', text: row });
  });
  return out;
}
