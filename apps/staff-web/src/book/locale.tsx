import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { en, ur, type Key } from './words.js';

export type Locale = 'en' | 'ur';
const WORDS: Record<Locale, Record<Key, string>> = { en, ur };
const STORE = 'hos.locale';                                  // the same choice as the guest's own booking page, so it carries over

/** {name} placeholders. A missing value stays visible rather than disappearing. */
export function say(locale: Locale, key: Key, vars: Record<string, string | number> = {}): string {
  return (WORDS[locale][key] ?? en[key]).replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
}
/** ?lang= in the link first (a hotel can share an Urdu link), then the guest's last choice, then the phone's own language. */
export function firstLocale(search: string, saved: string | null, languages: readonly string[]): Locale {
  const asked = new URLSearchParams(search).get('lang');
  if (asked === 'ur' || asked === 'en') return asked;
  if (saved === 'ur' || saved === 'en') return saved;
  return languages.some((l) => l.toLowerCase().startsWith('ur')) ? 'ur' : 'en';
}

interface Ctx { locale: Locale; setLocale: (l: Locale) => void; t: (k: Key, v?: Record<string, string | number>) => string; num: string }
const C = createContext<Ctx | null>(null);

export function Words({ children }: { children: ReactNode }) {
  const [locale, set] = useState<Locale>(() => { let saved: string | null = null; try { saved = localStorage.getItem(STORE); } catch { /* private mode */ } return firstLocale(window.location.search, saved, navigator.languages ?? [navigator.language]); });
  useEffect(() => { const h = document.documentElement; h.lang = locale; h.dir = locale === 'ur' ? 'rtl' : 'ltr'; document.title = say(locale, 'title'); }, [locale]);
  const setLocale = useCallback((l: Locale) => { set(l); try { localStorage.setItem(STORE, l); } catch { /* private mode */ } }, []);
  // Western digits in both languages: prices, dates and phone numbers read the same as on a receipt or a bank's app
  const value = useMemo<Ctx>(() => ({ locale, setLocale, t: (k, v) => say(locale, k, v), num: locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB' }), [locale, setLocale]);
  return <C.Provider value={value}>{children}</C.Provider>;
}
export function useWords(): Ctx { const c = useContext(C); if (!c) throw new Error('Words missing'); return c; }
