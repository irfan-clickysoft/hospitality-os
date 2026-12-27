import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from './en.js';
import { ur } from './ur.js';
import { errorText, isRtl, translate } from './index.js';

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('translations', () => {
  it('no text is defined twice: the later one would silently replace the text of another screen', () => {
    // every file here adds its own texts to one list. "Promotion codes" and "Petty Cash" once shared a key, and the Petty Cash screen was headed "Promotion codes"
    const dir = new URL('./', import.meta.url); const where = new Map<string, string>(); const twice: string[] = [];
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts') && x !== 'ur.ts')) {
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
    // the drawer lists payments by their kind, plus the security-deposit rows the API adds in cashier.service.ts
    const api = readFileSync(new URL('../../../api/src/folio/cashier.service.ts', import.meta.url), 'utf8');
    const extra = [...api.matchAll(/SELECT method, '([A-Z_]+)'/g)].map((m) => m[1]!);
    expect(extra.sort()).toEqual(['DEPOSIT_HELD', 'DEPOSIT_RETURNED']);
    for (const k of ['PAYMENT', 'DEPOSIT', 'REFUND', ...extra]) expect(`pay.k.${k}` in en, k).toBe(true);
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
