import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { en, type Key } from './en.js';
import { ur } from './ur.js';
import { ar } from './ar.js';

export type Locale = 'en' | 'ur' | 'ar';
export const LOCALES: readonly Locale[] = ['en', 'ur', 'ar'];
/** Each language named in itself, as a person looking for theirs reads it. */
export const LANGUAGE_NAMES: Record<Locale, string> = { en: 'English', ur: 'اردو', ar: 'العربية' };
/** Arabic is translated area by area (D7, 03.16): a text not yet in Arabic shows in English. Urdu and English have every text. */
export const DICTIONARIES: Record<Locale, Partial<Record<Key, string>>> = { en, ur, ar };
export const isRtl = (l: Locale): boolean => l === 'ur' || l === 'ar';
const isLocale = (v: unknown): v is Locale => v === 'en' || v === 'ur' || v === 'ar';
/** The tag for dates and numbers in a language. Digits stay 0–9 in every language, as on bills and receipts. */
export const intlTag = (l: Locale): string => (l === 'ur' ? 'ur-PK-u-nu-latn' : l === 'ar' ? 'ar-u-nu-latn' : 'en-GB');

/** {name} placeholders. Missing values stay visible rather than silently disappearing. */
export function translate(locale: Locale, key: Key, vars: Record<string, string | number> = {}): string {
  const s = DICTIONARIES[locale][key] ?? en[key] ?? key;
  return s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
/** An API error code → a message in the staff member's language; unknown codes fall back to a generic one. */
export function errorText(locale: Locale, code: string | undefined): string {
  const key = `err.${code}` as Key;
  return key in en ? translate(locale, key) : translate(locale, 'err.generic');
}

interface Ctx { locale: Locale; setLocale: (l: Locale) => void; suggest: (l: Locale | null | undefined) => void; t: (k: Key, v?: Record<string, string | number>) => string; err: (code?: string) => string }
const LocaleCtx = createContext<Ctx | null>(null);
const STORE = 'hos.locale';
const read = (): Locale | null => { try { const v = localStorage.getItem(STORE); return isLocale(v) ? v : null; } catch { return null; } };

export function LocaleProvider({ initial, onChange, children }: { initial?: Locale; onChange?: (l: Locale) => void; children: ReactNode }) {
  const [locale, setLoc] = useState<Locale>(() => read() ?? initial ?? 'en');
  useEffect(() => { document.documentElement.lang = locale; document.documentElement.dir = isRtl(locale) ? 'rtl' : 'ltr'; }, [locale]);
  const setLocale = useCallback((l: Locale) => { setLoc(l); try { localStorage.setItem(STORE, l); } catch { /* private mode */ } onChange?.(l); }, [onChange]);
  // A branch's default language (D7, 03.16): used only while the person has not chosen one on this device, and not remembered as their choice.
  const suggest = useCallback((l: Locale | null | undefined) => { if (isLocale(l) && !read()) setLoc(l); }, []);
  const value = useMemo<Ctx>(() => ({ locale, setLocale, suggest, t: (k, v) => translate(locale, k, v), err: (c) => errorText(locale, c) }), [locale, setLocale, suggest]);
  return <LocaleCtx.Provider value={value}>{children}</LocaleCtx.Provider>;
}
export function useT(): Ctx { const c = useContext(LocaleCtx); if (!c) throw new Error('LocaleProvider missing'); return c; }

/** Buttons for the languages other than the one in use, each named in itself. */
export function OtherLanguages({ className, onPick }: { className?: string; onPick?: () => void }) {
  const { locale, setLocale } = useT();
  return <>{LOCALES.filter((l) => l !== locale).map((l) => <button key={l} type="button" className={className} lang={l} onClick={() => { setLocale(l); onPick?.(); }}>{LANGUAGE_NAMES[l]}</button>)}</>;
}
