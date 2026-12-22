/** A hotel's own colour, made safe to use on a page: buttons need text that can be read on it, and links need a shade of it that can be read on white and on a dark screen. */
type Rgb = [number, number, number];
const parse = (hex: string): Rgb | null => { const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim()); if (!m) return null; const n = parseInt(m[1]!, 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
const hex = (c: Rgb) => `#${c.map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;
const lum = (c: Rgb) => { const [r, g, b] = c.map((x) => { const v = x / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }) as Rgb; return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const contrast = (a: string, b: string): number => { const [x, y] = [lum(parse(a)!), lum(parse(b)!)]; return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
const mix = (a: string, b: string, part: number) => { const y = parse(b)!; return hex(parse(a)!.map((x, k) => x * part + y[k]! * (1 - part)) as Rgb); };
/** The tint of the hotel's colour behind icons and chips, as guest.css mixes it (--bk-soft): on a light page, and on a dark one. */
export const tints = (solid: string) => ({ light: mix(solid, '#ffffff', 0.11), dark: mix(solid, '#1a222b', 0.26) });
/** Moves `c` towards black or white until it can be read on `on` (4.5 to 1). */
function readable(c: string, on: string, towards: Rgb): string {
  const from = parse(c)!; for (let i = 0; i <= 20; i++) { const s = hex(from.map((x, k) => x + (towards[k]! - x) * (i / 20)) as Rgb); if (contrast(s, on) >= 4.5) return s; }
  return hex(towards);
}
/** `solid` with `onSolid` text on it, for buttons and bands; `text` for words and icons on a light page, `textDark` on a dark one. */
export function brandShades(color: string | null | undefined, fallback = '#0b63c9'): { solid: string; onSolid: string; text: string; textDark: string } {
  const c = color && parse(color) ? hex(parse(color)!) : fallback;
  const solid = contrast(c, '#ffffff') >= 4.5 || contrast(c, '#ffffff') < 2.2 ? c : readable(c, '#ffffff', [0, 0, 0]);        // a middling colour is deepened for white text; a pale one keeps its look and takes dark text
  return { solid, onSolid: contrast(solid, '#ffffff') >= 4.5 ? '#ffffff' : '#11161d', text: readable(readable(c, '#eef2f7', [0, 0, 0]), tints(solid).light, [0, 0, 0]), textDark: readable(readable(c, '#1a222b', [255, 255, 255]), tints(solid).dark, [255, 255, 255]) };
}
