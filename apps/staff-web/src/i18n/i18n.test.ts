import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from './en.js';
import { ur } from './ur.js';
import { ar } from './ar.js';
import { errorText, intlTag, isRtl, translate } from './index.js';
import { uxEn, uxUr } from './ux.js';
import { rvpEn, rvpUr } from './rvp.js';
import { p1En, p1Ur } from './p1.js';
import { a2En, a2Ur } from './a2.js';
import { a3En, a3Ur } from './a3.js';
import { a4En, a4Ur } from './a4.js';
import { a5En, a5Ur } from './a5.js';
import { a6En, a6Ur } from './a6.js';
import { a7En, a7Ur } from './a7.js';
import { a8En, a8Ur } from './a8.js';
import { d1En, d1Ur } from './d1.js';
import { d2En, d2Ur } from './d2.js';
import { d3En, d3Ur } from './d3.js';
import { d4En, d4Ur } from './d4.js';
import { d5En, d5Ur } from './d5.js';
import { d6En, d6Ur } from './d6.js';
import { d7En, d7Ur } from './d7.js';
import { d8En, d8Ur } from './d8.js';
import { d9En, d9Ur } from './d9.js';
import { d10En, d10Ur } from './d10.js';
import { f1En, f1Ur } from './f1.js';
import { f1cEn, f1cUr } from './f1c.js';
import { f1bEn, f1bUr } from './f1b.js';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('no text is defined twice: the later one would silently replace the text of another screen', () => {
    // every file here adds its own texts to one list. "Promotion codes" and "Petty Cash" once shared a key, and the Petty Cash screen was headed "Promotion codes"
    const dir = new URL('./', import.meta.url); const where = new Map<string, string>(); const twice: string[] = [];
    // the Arabic files (ar.ts, ar-*.ts) give the same keys again in Arabic: the Arabic test below keeps each of them in one file
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts') && x !== 'ur.ts' && !/^ar(-[\w]+)?\.ts$/.test(x))) {
      const text = readFileSync(new URL(f, dir), 'utf8'); const urdu = text.search(/^export const \w*Ur\b/m);      // the same keys follow in Urdu
      for (const m of (urdu < 0 ? text : text.slice(0, urdu)).matchAll(/(?:^\s*|[,{]\s*)'([\w.-]+)':\s/gm)) { const k = m[1]!; if (where.has(k)) twice.push(`${k} (${where.get(k)} and ${f})`); else where.set(k, f); }
    }
    expect(where.size).toBe(Object.keys(en).length);
    expect(twice).toEqual([]);
  });
  it('Urdu defines exactly the English keys', () => {
    expect(Object.keys(ur).sort()).toEqual(Object.keys(en).sort());
  });
  it('every Urdu string is filled in, differs from English, and keeps the same {placeholders}', () => {
    for (const [k, v] of Object.entries(ur)) {
      const e = (en as Record<string, string>)[k]!;
      expect(v.trim(), k).not.toBe('');
      if (!['nav.language', 'common.none', 'src.OTA_BOOKING_COM'].includes(k)) expect(v, `${k} is still English`).not.toBe(e);
      expect(placeholders(v), k).toEqual(placeholders(e));
    }
  });
  it('no key is defined in more than one of the files a language is made of: the later file would quietly replace the other screen’s text', () => {
    const mods = import.meta.glob<Record<string, Record<string, string>>>('./*.ts', { eager: true });
    for (const [file, lang] of [['en', 'En'], ['ur', 'Ur']] as const) {
      const src = readFileSync(new URL(`./${file}.ts`, import.meta.url), 'utf8');
      const parts = [...src.matchAll(new RegExp(`\\.\\.\\.(\\w+${lang}),`, 'g'))].map((m) => m[1]!);
      expect(parts.length, file).toBeGreaterThan(0);
      const own = src.slice(src.indexOf('{', src.indexOf(`export const ${file}`)), src.indexOf(`...${parts[0]},`));
      const where = new Map<string, string[]>();
      const add = (k: string, from: string) => where.set(k, [...(where.get(k) ?? []), from]);
      for (const k of new Set([...own.matchAll(/'([\w.-]+)'\s*:/g)].map((m) => m[1]!))) add(k, `${file}.ts`);
      for (const part of parts) {
        const found = Object.entries(mods).find(([, m]) => part in m);
        expect(found, part).toBeDefined();
        for (const k of Object.keys(found![1][part]!)) add(k, `${found![0].slice(2)} (${part})`);
      }
      expect([...where].filter(([, fs]) => fs.length > 1).map(([k, fs]) => `${k}: ${fs.join(', ')}`), file).toEqual([]);
    }
    expect(translate('en', 'cp.title', {})).toBe('Search and commands');
    expect(translate('en', 'pc.title', {})).toBe('Petty Cash');
  });
  it('no text key is written twice with two different meanings (the later file would silently replace the earlier screen\'s text)', () => {
    // e.g. 'pc.title' was both "Petty Cash" and "Promotion codes", so the Petty Cash page showed the wrong title
    const parts = { uxEn, rvpEn, p1En, a2En, a4En, a3En, a5En, a6En, a7En, a8En, d1En, d2En, d3En, d4En, d5En, d6En, d7En, d8En, d9En, d10En, f1En, f1cEn, f1bEn };
    const urParts = { uxUr, rvpUr, p1Ur, a2Ur, a4Ur, a3Ur, a5Ur, a6Ur, a7Ur, a8Ur, d1Ur, d2Ur, d3Ur, d4Ur, d5Ur, d6Ur, d7Ur, d8Ur, d9Ur, d10Ur, f1Ur, f1cUr, f1bUr };
    for (const set of [parts, urParts]) {
      const seen = new Map<string, [string, string]>();
      for (const [name, part] of Object.entries(set)) for (const [k, v] of Object.entries(part as Record<string, string>)) {
        const was = seen.get(k);
        if (was) expect(v, `${k} in ${name} differs from ${was[1]}`).toBe(was[0]);
        seen.set(k, [v, name]);
      }
    }
    const inline = readFileSync(new URL('./en.ts', import.meta.url), 'utf8').split('...uxEn')[0]!;
    for (const [k, v] of [...inline.matchAll(/'([\w.-]+)': '((?:[^'\\]|\\.)*)'/g)].map((m): [string, string] => [m[1]!, m[2]!.replace(/\\'/g, "'")])) expect((en as Record<string, string>)[k], k).toBe(v);
  });
  it('Arabic: only real keys, same {placeholders}, translated, and every text of the guest\'s own pages is in Arabic', () => {
    const brand = ['app.name', 'src.OTA_BOOKING_COM', 'src.OTA_AIRBNB', 'src.OTA_AGODA', 'prl.night'];
    for (const [k, v] of Object.entries(ar)) {
      const e = (en as Record<string, string>)[k];
      expect(e, `${k} is not an English key`).toBeDefined();
      expect(v!.trim(), k).not.toBe('');
      if (!brand.includes(k)) expect(v, `${k} is still English`).not.toBe(e);
      expect(placeholders(v!), k).toEqual(placeholders(e!));
    }
    // each text is in one Arabic file only, so a later file never silently replaces an earlier translation
    const dir = new URL('./', import.meta.url); const where = new Map<string, string>();
    for (const f of readdirSync(dir).filter((n) => /^ar-[a-z0-9]+\.ts$/.test(n))) for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/^ {2}'([\w.-]+)':/gm)) {
      expect(where.get(m[1]!), `${m[1]} is in ${f} and ${where.get(m[1]!)}`).toBeUndefined(); where.set(m[1]!, f);
    }
    expect(where.size).toBe(Object.keys(ar).length);
    const guest = Object.keys(en).filter((k) => /^(ga|gab|gk|gof|gp|gss)\./.test(k));
    expect(guest.length).toBeGreaterThan(400);
    expect(guest.filter((k) => !(k in ar)), 'guest-page texts without Arabic').toEqual([]);
    for (const k of ['nav.today', 'today.v.arrivals', 'ci.title', 'co.title', 'board.title', 'err.generic', 'err.PERMISSION_DENIED']) expect(k in ar, k).toBe(true);
  });
  it('Arabic is right-to-left with 0-9 digits, and a text not yet in Arabic shows in English', () => {
    expect(isRtl('ar')).toBe(true);
    expect(intlTag('ar')).toBe('ar-u-nu-latn'); expect(intlTag('ur')).toBe('ur-PK-u-nu-latn'); expect(intlTag('en')).toBe('en-GB');
    expect(new Intl.NumberFormat(intlTag('ar')).format(1234)).toMatch(/1.?234/);
    const missing = (Object.keys(en) as (keyof typeof en)[]).find((k) => !(k in ar))!;
    expect(translate('ar', missing)).toBe(translate('en', missing));
    expect(translate('ar', 'gk.nightsN', { n: 3 })).toBe('3 ليالٍ');
    expect(errorText('ar', 'NOT_YOUR_TASK')).toBe(ar['err.NOT_YOUR_TASK']);
    expect(errorText('ar', 'SOMETHING_NEW')).toBe(ar['err.generic']);
  });
  it('substitutes values and keeps unknown placeholders visible', () => {
    expect(translate('en', 'banner.pending', { n: 3 })).toBe('3 waiting to send');
    expect(translate('ur', 'banner.pending', { n: 3 })).toContain('3');
    expect(translate('en', 'task.rework', {})).toBe('Do again: {note}');
  });
  it('reopen-day blockers that carry a count have their own text for one ("1 payment", not "1 payments")', () => {
    const ones = Object.keys(en).filter((k) => k.startsWith('reo.b1.')).map((k) => k.slice('reo.b1.'.length)).sort();
    expect(ones).toEqual(['CASHIER', 'CHECK_INS', 'CHECK_OUTS', 'DEPOSITS', 'HANDOVERS', 'ORDERS', 'PAYMENTS', 'POSTINGS']);
    for (const k of ones) expect(`reo.b.${k}` in en, k).toBe(true);
    expect(translate('en', 'reo.b1.PAYMENTS', { n: 1, date: '2026-12-19' })).toBe('1 payment dated 2026-12-19');
    expect(translate('en', 'reo.b.PAYMENTS', { n: 4, date: '2026-12-19' })).toBe('4 payments dated 2026-12-19');
    expect(translate('en', 'reo.b1.CASHIER', { n: 1, date: '2026-12-19' })).toBe('1 cashier drawer opened on 2026-12-19');
  });
  it('every kind of cash a drawer reports has a label, including security deposits taken and returned', () => {
    // the drawer lists payments by their kind, plus the security-deposit rows the API adds in drawer.ts, and foreign cash at its value (D6)
    const api = readFileSync(new URL('../../../api/src/folio/drawer.ts', import.meta.url), 'utf8');
    const extra = [...api.matchAll(/SELECT method, '([A-Z_]+)'/g)].map((m) => m[1]!);
    expect(extra.sort()).toEqual(['DEPOSIT_HELD', 'DEPOSIT_RETURNED']);
    expect(api).toContain("kind: 'FOREIGN'");
    for (const k of ['PAYMENT', 'DEPOSIT', 'REFUND', 'FOREIGN', ...extra]) expect(`pay.k.${k}` in en, k).toBe(true);
    expect(translate('en', 'pay.k.DEPOSIT_HELD', {})).toBe('Security deposit taken');
  });
  it('the drawer shows what the cashier wrote on closing, labelled apart from the review note', () => {
    expect(translate('en', 'cash.closeNoteLabel', {})).toBe("Cashier's note when closing");
    expect(translate('ur', 'cash.closeNoteLabel', {})).not.toBe(translate('ur', 'cash.reviewNoteLabel', {}));
  });
  it('Urdu is right-to-left, English is not; unknown error codes fall back to a generic message', () => {
    expect(isRtl('ur')).toBe(true); expect(isRtl('en')).toBe(false);
    expect(errorText('en', 'NOT_YOUR_TASK')).toMatch(/someone else/);
    expect(errorText('ur', 'NOT_YOUR_TASK')).not.toBe(errorText('en', 'NOT_YOUR_TASK'));
    expect(errorText('en', 'SOMETHING_NEW')).toBe(translate('en', 'err.generic'));
  });
});
