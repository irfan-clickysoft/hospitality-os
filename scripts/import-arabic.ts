// Applies a translator's Arabic from the spreadsheet scripts/export-arabic.ts wrote (D7, 03.16):
//     pnpm exec tsx scripts/import-arabic.ts path/to/translated.csv
// Reads the "Arabic (your translation)" column; empty cells are ignored. A translation is refused if it drops or invents a {placeholder}, if it is the
// English unchanged, or if the key is unknown. A text that already has Arabic is changed where it stands (apps/staff-web/src/i18n/ar-*.ts); a new one
// is added to ar-more.ts. Check with `git diff`, then run the tests.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { en } from '../apps/staff-web/src/i18n/en.js';
import { ar } from '../apps/staff-web/src/i18n/ar.js';

const file = process.argv[2]; if (!file) { console.error('usage: tsx scripts/import-arabic.ts translated.csv'); process.exit(1); }
const parse = (text: string): string[][] => {            // minimal CSV: quoted fields, "" escapes, CRLF or LF
  const rows: string[][] = []; let row: string[] = []; let cur = ''; let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inQ) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c; }
    else if (c === '"') inQ = true; else if (c === ',') { row.push(cur); cur = ''; } else if (c === '\n') { row.push(cur.replace(/\r$/, '')); rows.push(row); row = []; cur = ''; } else cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
};
const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
const lit = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const dir = new URL('../apps/staff-web/src/i18n/', import.meta.url);
const names = readdirSync(dir).filter((n) => /^ar-[a-z0-9]+\.ts$/.test(n));
const src = new Map(names.map((n) => [n, readFileSync(new URL(n, dir), 'utf8')]));
const before = new Map(src);
const E = en as Record<string, string>; const A = ar as Record<string, string | undefined>;
const added: string[] = []; let changed = 0; const refused: string[] = [];
for (const r of parse(readFileSync(file, 'utf8').replace(/^\ufeff/, '')).slice(1)) {
  const [key, , , , , text] = r; const next = (text ?? '').trim();
  if (!key || !next || next === A[key]) continue;
  if (!(key in E)) { refused.push(`${key}: unknown key`); continue; }
  if (next === E[key]) { refused.push(`${key}: still the English`); continue; }
  if (ph(next) !== ph(E[key]!)) { refused.push(`${key}: the {placeholders} must match the English (${ph(E[key]!) || 'none'})`); continue; }
  if (A[key] !== undefined) {
    const old = `'${key}': ${lit(A[key]!)}`; const at = [...src.entries()].find(([, s]) => s.includes(old));
    if (!at) { refused.push(`${key}: could not find the current Arabic in the source files`); continue; }
    src.set(at[0], at[1].replace(old, `'${key}': ${lit(next)}`)); changed++;
  } else added.push(`  '${key}': ${lit(next)},`);
}
if (added.length) { const more = src.get('ar-more.ts')!; src.set('ar-more.ts', more.replace(/\n\};\s*$/, `\n${added.join('\n')}\n};\n`)); }
for (const [n, s] of src) if (s !== before.get(n)) writeFileSync(new URL(n, dir), s);   // only the files that changed
console.log(`changed ${changed}, added ${added.length}${refused.length ? `; refused ${refused.length}:\n  - ${refused.join('\n  - ')}` : ''}`);
