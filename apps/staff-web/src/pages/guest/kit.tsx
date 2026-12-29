import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../api/client.js';
import { useT, type Locale, intlTag } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { clock12 } from '../../lib/confirmation.js';
import { dirOf, inUrdu, isUrdu, type OwnWords } from '../../lib/own-words.js';
import { GIcon, type GuestIcon } from './icons.js';

type T = (k: Key, v?: Record<string, string | number>) => string;
const tag = (l: Locale) => (intlTag(l));
export const fullDate = (d: string, l: Locale) => new Intl.DateTimeFormat(tag(l), { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
export const dayMonth = (d: string, l: Locale) => new Intl.DateTimeFormat(tag(l), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
export const datePart = (d: string, l: Locale, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(tag(l), { ...o, timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
export const moment = (iso: string, l: Locale) => new Intl.DateTimeFormat(tag(l), { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
/** What stands between the items of a list: Urdu has its own comma. */
export const comma = (l: Locale): string => (l === 'ur' || l === 'ar' ? '، ' : ', ');
/** A time of day as people say it: "2:00 PM"; in Arabic "2:00 م" (ص before noon); in Urdu with the part of the day first and "o'clock" after it. */
export function clock(hhmm: string, l: Locale): string {
  if (l === 'ar') { const [h = 0, m = 0] = hhmm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'ص' : 'م'}`; }
  if (l !== 'ur') return clock12(hhmm);
  const [h = 0, m = 0] = hhmm.split(':').map(Number); const part = h < 4 ? 'رات' : h < 12 ? 'صبح' : h < 16 ? 'دوپہر' : h < 20 ? 'شام' : 'رات';
  return `${part} ${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} بجے`;
}
/** The page's own words for what went wrong, else the app's, else a general one. The server's English message is never shown in their place. */
export const errText = (t: T, e: unknown): string => {
  if (!(e instanceof ApiError)) return t('err.generic');
  for (const k of [`gk.err.${e.code}`, `err.${e.code}`] as Key[]) if (t(k) !== k) return t(k);
  return t('err.generic');
};
export const scrollToId = (id: string) => { const el = document.getElementById(id); if (!el) return; el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }); el.focus({ preventScroll: true }); };

/** One part of the page, with its icon and heading. `id` is what the section bar jumps to. */
export function Section({ id, icon, title, lead, children, className = '', noprint }: { id: string; icon: GuestIcon; title: string; lead?: ReactNode; children: ReactNode; className?: string; noprint?: boolean }) {
  return (
    <section id={id} tabIndex={-1} className={`bk-sec ${className}${noprint ? ' noprint' : ''}`} aria-labelledby={`${id}-h`}>
      <header className="bk-sec-head"><h2 id={`${id}-h`}><GIcon name={icon} size={26} />{title}</h2>{lead && <p className="muted">{lead}</p>}</header>
      {children}
    </section>
  );
}

/** The Urdu the hotel has for its own texts, line by line. Empty until the guest asks for Urdu. */
const Words = createContext<OwnWords>({});
export const HotelWords = Words.Provider;
/** Gives a text the hotel typed (a room's name, a meal time) in the guest's language where the hotel has it, else as typed. */
export function useOwn(): (text: string) => string {
  const { locale } = useT(); const words = useContext(Words);
  return useCallback((text) => (locale === 'ur' ? inUrdu(text, words) : text), [locale, words]);
}
/** A text of the hotel's as a paragraph, one line under another. Each line runs in its own direction, so an English sentence on the Urdu page keeps its full stop at its end. */
export function Own({ text, className = '' }: { text: string; className?: string }) {
  const own = useOwn();
  return <p className={`bk-own ${className}`}>{own(text).split('\n').map((x, i) => (x.trim() ? <span key={i} dir={dirOf(x)} lang={isUrdu(x) ? 'ur' : 'en'}>{x}</span> : null))}</p>;
}

/** Long text shows its first lines, with a button for the rest. The button is there only when something is really hidden, whatever the width of the screen. */
export function Clamp({ children, lines }: { children: ReactNode; lines: number }) {
  const { t } = useT(); const ref = useRef<HTMLDivElement>(null); const [all, setAll] = useState(false); const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current; if (!el || all) return undefined;
    const look = () => setLong(el.scrollHeight > el.clientHeight + 4); look(); if (!('ResizeObserver' in window)) return undefined;
    const o = new ResizeObserver(look); o.observe(el); return () => o.disconnect();
  }, [all, children]);
  return <div className="bk-clamp"><div ref={ref} className={all ? undefined : 'cut'} style={{ WebkitLineClamp: lines }}>{children}</div>{(long || all) && <button type="button" className="link bk-readmore noprint" aria-expanded={all} onClick={() => setAll(!all)}>{t(all ? 'hr.less' : 'hr.more')}</button>}</div>;
}

/** A window over the page: from the bottom on a phone, in the middle on a larger screen. The browser keeps the keyboard inside it, and Esc closes it. */
export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const { t } = useT(); const ref = useRef<HTMLDialogElement>(null); const id = useId();
  const close = useRef(onClose); close.current = onClose;
  useEffect(() => {
    const d = ref.current!; if (!d.open) d.showModal(); document.documentElement.classList.add('bk-locked');
    return () => { document.documentElement.classList.remove('bk-locked'); if (d.open) d.close(); };
  }, []);
  return (
    <dialog ref={ref} className={`bk-dialog${wide ? ' wide' : ''}`} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); close.current(); }} onMouseDown={(e) => { if (e.target === ref.current) close.current(); }}>
      <div className="bk-dialog-body">
        <header><h2 id={id}>{title}</h2><button type="button" className="bk-round" onClick={onClose} aria-label={t('common.close')}><GIcon name="x" /></button></header>
        {children}
      </div>
    </dialog>
  );
}

/** How things stand, in a word and a colour. */
export function Tag({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'plain'; children: ReactNode }) { return <span className={`bk-tag ${tone}`}>{children}</span>; }
export function Stepper({ label, value, min, max, onChange }: { label: string; value: number; min: number; max: number; onChange: (n: number) => void }) {
  const { t } = useT();
  return (
    <div className="bk-stepper" role="group" aria-label={label}><span>{label}</span>
      <button type="button" className="bk-round" disabled={value <= min} onClick={() => onChange(value - 1)} aria-label={t('gk.fewer', { what: label })}><svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M5 12h14" /></svg></button>
      <output aria-live="polite">{value}</output>
      <button type="button" className="bk-round" disabled={value >= max} onClick={() => onChange(value + 1)} aria-label={t('gk.more', { what: label })}><GIcon name="plus" size={18} /></button>
    </div>
  );
}
