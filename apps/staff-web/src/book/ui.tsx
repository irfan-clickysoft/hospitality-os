import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ApiError, NetworkError } from '../api/client.js';
import { brandShades } from '../lib/brand-color.js';
import { money } from '../lib/format.js';
import { GIcon, type GuestIcon } from '../pages/guest/icons.js';
import { troubleKey } from './words.js';
import { useWords } from './locale.js';

/** A sentence with parts of the page in its {placeholders}, such as an amount that must stay left to right inside Urdu. */
export function rich(sentence: string, parts: Record<string, ReactNode>): ReactNode {
  return sentence.split(/(\{\w+\})/g).map((x, i) => { const k = /^\{(\w+)\}$/.exec(x)?.[1]; return k && k in parts ? <Fragment key={i}>{parts[k]}</Fragment> : x; });
}

/** An amount in the branch's currency, always left to right: "PKR 12,000". */
export const Amount = ({ a, cur }: { a: string; cur: string }) => <bdi dir="ltr" className="bp-amt">{money(a, cur)}</bdi>;

/** A date in the guest's language: "Fri 5 Nov". */
export function useDates() {
  const { num } = useWords();
  const f = (d: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(num, { ...o, timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  const day = (d: string) => f(d, { weekday: 'short', day: 'numeric', month: 'short' });
  return {
    day, long: (d: string) => f(d, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
    range: (a: string, b: string) => `${day(a)} – ${day(b)}`,
    /** A moment in the hotel's own time zone is not known here: the server's deadline is shown in the phone's, which for a guest in Pakistan is the same. */
    when: (iso: string) => new Intl.DateTimeFormat(num, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso)),
  };
}

/** What went wrong, in the guest's words: a refusal the page knows by its code, no signal, too many tries, or anything else. */
export interface Trouble { code: string; body: Record<string, unknown> }
export const troubleOf = (e: unknown): Trouble => (e instanceof ApiError ? { code: e.code, body: e.body } : e instanceof NetworkError ? { code: 'OFFLINE', body: {} } : { code: 'ERROR', body: {} });
export function useTrouble() {
  const { t } = useWords();
  return useCallback((x: Trouble | string): string => t(troubleKey(typeof x === 'string' ? x : x.code)), [t]);
}

export function Note({ tone = 'info', icon, children, live }: { tone?: 'info' | 'ok' | 'warn' | 'bad'; icon?: GuestIcon; children: ReactNode; live?: 'alert' | 'status' }) {
  return <div className={`bp-note ${tone}`} role={live}>{icon && <GIcon name={icon} size={20} />}<div>{children}</div></div>;
}

/** A step's heading takes the focus when the step opens, so a screen reader starts there and a phone shows its top. */
export function StepHeading({ children, id }: { children: ReactNode; id?: string }) {
  const h = useRef<HTMLHeadingElement>(null);
  useEffect(() => { const el = h.current; if (!el) return; el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'start' }); }, []);
  return <h2 ref={h} id={id} tabIndex={-1}>{children}</h2>;
}

/** Copies a number to the clipboard; the number stays on screen to read out where copying is not allowed. */
export function Copy({ text, label }: { text: string; label: string }) {
  const { t } = useWords(); const [done, setDone] = useState(false);
  const go = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2500); } catch { /* it is on the screen */ } };
  return <button type="button" className="bp-copy" onClick={() => void go()} aria-label={`${t(done ? 'copied' : 'copy')}: ${label}`}><GIcon name={done ? 'tick' : 'copy'} size={18} /><span aria-hidden="true">{t(done ? 'copied' : 'copy')}</span></button>;
}

/** Pictures at the width a phone needs. Only two sizes: on a slow connection a phone should not fetch the computer's picture. */
export const smallSrcSet = (url: string) => `${url}?w=480 480w, ${url}?w=960 960w`;

/** The branch's colour as the page's own (the default when it has none). */
export function brandStyle(color: string | null): CSSProperties {
  const c = brandShades(color);
  return { '--bp': c.solid, '--on-bp': c.onSolid, '--bp-ink': c.text, '--bp-ink-dark': c.textDark } as CSSProperties;
}

/** The switch between English and Urdu, at the top of every screen. */
export function LangButton() {
  const { t, locale, setLocale } = useWords();
  return <button type="button" className="bp-lang" onClick={() => setLocale(locale === 'ur' ? 'en' : 'ur')} lang={locale === 'ur' ? 'en' : 'ur'} aria-label={t('langName')}><GIcon name="globe" size={20} />{t('lang')}</button>;
}

/** Before the page is there: loading, no such page, no signal (with a way to try again), or too many tries. */
export function Empty({ kind, onRetry }: { kind: string | null; onRetry?: () => void }) {
  const { t } = useWords();
  const text = kind === null ? t('loading') : kind === 'NOT_FOUND' || kind === 'NOT_ONLINE' ? t('notFound') : kind === 'OFFLINE' ? t('offline') : kind === 'RATE_LIMITED' ? t('busy') : t('generic');
  return (
    <main className="bp-empty">
      <h1 className="bp-sr">{t('title')}</h1>
      <p role={kind ? 'alert' : 'status'}>{text}</p>
      {onRetry && <button type="button" className="bp-primary" onClick={onRetry}>{t('tryAgain')}</button>}
    </main>
  );
}

/** The business's name or logo, the way back to all its branches for a guest who came from there, and the language switch. */
export function Top({ name, logoUrl, back = null }: { name: string; logoUrl: string | null; back?: string | null }) {
  const { t } = useWords();
  return (
    <header className="bp-top">
      <p className="bp-brand">{logoUrl ? <img src={logoUrl} alt={name} height={40} /> : <strong>{name}</strong>}</p>
      {back && <a className="bp-back" href={back}>{t('all.back')}</a>}
      <LangButton />
    </header>
  );
}
