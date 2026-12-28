import { brandShades } from './brand-color.js';

/**
 * The button for a hotel's own website (docs/booking-page.md, step 7): the guest picks dates and guests there, and the booking page opens with
 * the prices for them. Plain HTML that works anywhere HTML can be pasted: no script, no frame, no key, nothing to install. `target="_top"`: a
 * website builder that shows pasted HTML inside a frame (Wix does) still opens the page in the whole window, as it must be (it refuses frames).
 */
export interface ButtonOptions {
  /** The page it opens: a branch's, or the page of all branches. */
  url: string;
  /** Who it books, for the note above it. */
  name: string;
  lang: 'en' | 'ur';
  /** The most adults and children one room takes. */
  adults: number; children: number;
  color: string | null;
}

/** The guest's words; the note above the button is for whoever looks after the website, in English. */
const WORDS = {
  en: { arrival: 'Check-in', departure: 'Check-out', adults: 'Adults', children: 'Children', go: 'See prices and book' },
  ur: { arrival: 'آمد', departure: 'روانگی', adults: 'بالغ', children: 'بچے', go: 'قیمتیں دیکھیں اور بُک کریں' },
} as const;

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** An HTML comment can not hold "--": a name with it is shortened there. */
const note = (s: string) => s.replace(/-{2,}/g, '-').replace(/[<>]/g, '');

export function websiteButton(o: ButtonOptions): string {
  const w = WORDS[o.lang]; const c = brandShades(o.color); const adults = Math.max(1, Math.min(o.adults, 12)); const children = Math.max(0, Math.min(o.children, 12));
  const label = 'display:grid;gap:4px;font-size:14px;margin:0';
  const field = 'font:inherit;font-size:16px;min-height:44px;padding:8px 10px;border:1px solid #8a959b;border-radius:8px;background:#fff;color:#1d2a30;box-sizing:border-box';
  const options = (from: number, to: number, chosen: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i).map((n) => `<option${n === chosen ? ' selected' : ''}>${n}</option>`).join('');
  return [
    `<!-- Booking button: ${note(o.name)}. Paste it where the button should be on your website; it needs nothing else. -->`,
    `<form action="${esc(o.url)}" method="get" target="_top" lang="${o.lang}" dir="${o.lang === 'ur' ? 'rtl' : 'ltr'}" style="display:flex;flex-wrap:wrap;gap:10px;align-items:end;margin:0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;color:inherit">`,
    `  <label style="${label}">${w.arrival}<input type="date" name="arrival" required style="${field}"></label>`,
    `  <label style="${label}">${w.departure}<input type="date" name="departure" required style="${field}"></label>`,
    `  <label style="${label}">${w.adults}<select name="adults" style="${field}">${options(1, adults, Math.min(2, adults))}</select></label>`,
    ...(children > 0 ? [`  <label style="${label}">${w.children}<select name="children" style="${field}">${options(0, children, 0)}</select></label>`] : []),
    ...(o.lang === 'ur' ? ['  <input type="hidden" name="lang" value="ur">'] : []),
    `  <button type="submit" style="font:inherit;font-size:16px;font-weight:600;min-height:44px;padding:10px 20px;border:0;border-radius:8px;background:${c.solid};color:${c.onSolid};cursor:pointer">${w.go}</button>`,
    '</form>',
  ].join('\n');
}
