import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { addDays, money } from '../lib/format.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Spinner } from '../ui/kit.js';
import { PrintButton, Printable } from '../ui/Printable.js';

interface Part { code: string; v: Record<string, string | number> }
interface Line { parts: Part[]; link: string; tone: 'PLAIN' | 'BAD' | 'GOOD' }
interface Branch { id: string; name: string; currency: string; state: 'CLOSED' | 'OPEN' | 'BEHIND' | 'NONE'; alerts: Line[]; lines: Line[] }
interface Brief { date: string; latest: string; all: Line | null; branches: Branch[] }

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const utc = (x: string) => new Date(`${x}T00:00:00Z`);

/** Puts the figures of the account into its sentences. What a placeholder holds goes by its name, as in the API's briefing-text.ts: money in {a} and {b}, a percentage in {p} and {q}, a day in {d}, a weekday in {w}, a month in {m}. */
function useSay() {
  const { t, locale } = useT(); const fmt = (d: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(intlTag(locale), { ...o, timeZone: 'UTC' }).format(utc(d));
  const iso = (s: string) => `\u2066${s}\u2069`;                     // a figure keeps its own direction inside an Urdu sentence
  return (l: Line, currency: string) => l.parts.map((p) => t(`bi.${p.code}` as Key, Object.fromEntries(Object.entries(p.v).map(([k, v]) => [k,
    k === 'a' || k === 'b' ? iso(money({ amount: String(v), currency })) : k === 'p' || k === 'q' ? iso(`${v}%`) : k === 'w' ? fmt(String(v), { weekday: 'long' }) : k === 'd' ? fmt(String(v), { weekday: 'long', day: 'numeric', month: 'long' })
      : k === 'm' ? fmt(`${v}-01`, { month: 'long' }) : k === 'x' ? `\u2068${v}\u2069` : v])))).join(' ');
}

function Alerts({ b }: { b: Branch }) {
  const { t } = useT(); const say = useSay();
  return <ul className="plain stack">{b.alerts.map((l, i) => <li key={i}><Badge tone={l.tone === 'GOOD' ? 'clean' : 'urgent'}>{t(l.tone === 'GOOD' ? 'bi.good' : 'bi.look')}</Badge> <Link to={l.link}>{say(l, b.currency)}</Link></li>)}</ul>;
}

/** Each morning's account (31.25): what changed on a day at every branch this person manages, and what stands out. Each sentence opens the screen its figures are on, at that branch. */
export function WhatChanged() {
  const { t, locale } = useT(); const { properties } = useAuth(); const say = useSay(); const route = useRoute(); const setQuery = useSetQuery();
  const asked = route.query.get('date'); const q = asked && DAY.test(asked) ? asked : null;
  const r = useLive<Brief>(`/v1/what-changed${q ? `?date=${q}` : ''}`, 300_000); const d = r.data && (!q || r.data.date === q) ? r.data : null;
  const date = q ?? d?.date ?? ''; const go = (x: string) => setQuery({ date: x });
  return (
    <Printable title={`${t('bi.nav')} · ${date}`} scope={properties.length > 1 ? t('prn.allBranches') : undefined}>
      <section className="stack">
        <h2>{t('bi.nav')}</h2>
        <p className="muted no-print">{t('bi.intro')}</p>
        {date && <div className="row no-print" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
          <button onClick={() => go(addDays(date, -1))} aria-label={t('bi.prev')}>‹</button>
          <label>{t('dy.date')}<input type="date" max={r.data?.latest} value={date} onChange={(e) => e.target.value && go(e.target.value)} dir="ltr" /></label>
          <button disabled={!d || date >= d.latest} onClick={() => go(addDays(date, 1))} aria-label={t('bi.next')}>›</button>
          {d && d.branches.length > 0 && <PrintButton />}
        </div>}
        {date && <p className="muted">{new Intl.DateTimeFormat(intlTag(locale), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(utc(date))}</p>}
        {r.error ? <ErrorLine code={r.error.code} detail={r.error.message} /> : !d ? <Spinner /> : d.branches.length === 0 ? <p className="muted">{t('bi.none')}</p> : (<>
          {d.all && <p><strong>{say(d.all, d.branches[0]!.currency)}</strong></p>}
          {d.branches.map((b) => (
            <section key={b.id} className="card inner stack" aria-label={b.name}>
              <h3>{b.name}</h3>
              {b.state === 'NONE' ? <p className="muted">{t('bi.before')}</p> : (<>
                {b.alerts.length > 0 ? <div className="warnbox stack"><strong>{t('bi.alerts')}</strong><Alerts b={b} /></div> : b.state === 'CLOSED' && <p className="muted small">{t('bi.calm')}</p>}
                <ul className="plain stack">{b.lines.map((l, i) => <li key={i}><Link to={l.link} className="bi-line">{say(l, b.currency)}</Link></li>)}</ul>
              </>)}
            </section>))}
          <details className="no-print"><summary>{t('bi.howTitle')}</summary><ul className="small muted">{(['bi.how1', 'bi.how2', 'bi.how3', 'bi.how4', 'bi.how5'] as const).map((k) => <li key={k}>{t(k)}</li>)}</ul></details>
        </>)}
      </section>
    </Printable>
  );
}

/** What stood out on the last finished day at this branch, on the manager's home page; nothing when nothing did. */
export function StandsOut() {
  const { t, locale } = useT(); const { property } = useAuth();
  const d = useLive<Brief>(`/v1/what-changed?branchId=${property!.id}`, 300_000, 'what-changed').data; const b = d?.branches.find((x) => x.id === property!.id);
  if (!d || !b?.alerts.length) return null;
  return (
    <section className="card inner stack" aria-label={t('bi.alerts')}>
      <div className="row between wrap"><h2>{t('bi.alerts')}</h2><span className="muted small">{new Intl.DateTimeFormat(intlTag(locale), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(utc(d.date))}</span></div>
      <Alerts b={b} />
      <p><Link to={`/reports?tab=changed&date=${d.date}`}>{t('bi.more')}</Link></p>
    </section>
  );
}
