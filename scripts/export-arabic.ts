// Writes every screen text in English with its Arabic, where there is one, to a spreadsheet file for a native Arabic speaker (D7, 03.16):
//     pnpm exec tsx scripts/export-arabic.ts            -> docs/arabic-translation.csv
// Open it in Excel or Google Sheets (UTF-8). The translator fills "Arabic (your translation)" where the Arabic is missing, wrong or awkward, keeping
// every {placeholder} as it is in the English, and returns the file. scripts/import-arabic.ts applies it. A text without Arabic shows in English.
import { writeFileSync } from 'node:fs';
import { en } from '../apps/staff-web/src/i18n/en.js';
import { ar } from '../apps/staff-web/src/i18n/ar.js';

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const keys = Object.keys(en) as Array<keyof typeof en>;
const has = (k: keyof typeof en) => typeof ar[k] === 'string';
const rows = keys.map((k) => [k, k.split('.')[0]!, en[k], ar[k] ?? '', has(k) ? 'translated' : 'missing', '', ''].map(q).join(','));
const head = ['Key (do not change)', 'Area', 'English', 'Arabic (current)', 'State', 'Arabic (your translation)', 'Note'].map(q).join(',');
writeFileSync(new URL('../docs/arabic-translation.csv', import.meta.url), `\ufeff${[head, ...rows].join('\r\n')}\r\n`);
const done = keys.filter(has).length;
console.log(`wrote docs/arabic-translation.csv: ${keys.length} texts, ${done} in Arabic, ${keys.length - done} to translate`);
