import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import type { Key } from '../i18n/en.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { intlTag, money } from '../lib/format.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Spinner } from '../ui/kit.js';

type Status = 'OK' | 'MISSING' | 'ATTENTION' | 'LATER';
interface Item { key: string; status: Status; say: string; v?: Record<string, string | number>; names?: string[]; fix?: string }
interface Place { id: string; name: string; items: Item[] }
interface Check { start: string; companyWide: boolean; counts: { ok: number; missing: number; attention: number; later: number }; company: Item[] | null; banks: Place[]; branches: Place[]; cash: Place[]; notLive: string[] }
const TONE: Record<Status, 'clean' | 'urgent' | 'warn' | 'neutral'> = { OK: 'clean', MISSING: 'urgent', ATTENTION: 'warn', LATER: 'neutral' };
const DATES = ['d', 'start', 'from', 'to']; const SUMS = ['a', 'book', 'ledger', 'diff'];

/** Is the accounting ready to start from a chosen day? What is set up, what is missing, and the page where each is put right. It changes nothing. */
export function SetupCheck() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { problem, run, busy } = useAction(); const route = useRoute(); const setQuery = useSetQuery();
  const start = route.query.get('start') ?? `${property!.businessDate.slice(0, 7)}-01`; const only = route.query.get('only') === '1'; const [d, setD] = useState<Check | null>(null); const asked = useRef('');
  const load = async () => { asked.current = start; const r = await run(() => api<Check>('GET', `/v1/finance/setup-check?start=${start}`)); if (r && asked.current === start) setD(r); };      // the answer for a day chosen earlier never replaces the one on the screen
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [start]);
  const day = (s: string) => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${s}T00:00:00Z`));
  const monthName = (m: string | number) => (typeof m === 'number' ? new Intl.DateTimeFormat(intlTag(locale), { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2027, m - 1, 1))) : new Intl.DateTimeFormat(intlTag(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${m}-01T00:00:00Z`)));
  const words = (i: Item) => { const v: Record<string, string | number> = {}; for (const [k, x] of Object.entries(i.v ?? {})) v[k] = DATES.includes(k) ? day(String(x)) : SUMS.includes(k) && typeof x === 'string' ? `\u2068${money({ amount: x, currency: String(i.v!.c) })}\u2069` : k === 'm' ? monthName(x) : x; return t(`su.${i.key}.${i.say}` as Key, v); };
  const opens = (fix: string) => !fix.startsWith('/payroll') || can('payroll.view');
  const list = (items: Item[], where: string) => { const shown = only ? items.filter((i) => i.status !== 'OK') : items; if (!shown.length) return <p className="muted small">{t('su.placeOk')}</p>;
    return <ul className="setup-list">{shown.map((i) => (
      <li key={i.key}><Badge tone={TONE[i.status]}>{t(`su.s.${i.status}` as Key)}</Badge>
        <div><strong>{t(`su.t.${i.key}` as Key)}</strong><p>{words(i)}</p>{i.names && <ul className="small">{i.names.map((n) => <li key={n}><bdi>{i.key === 'details' ? t(`su.gap.${n}` as Key) : n}</bdi></li>)}</ul>}</div>
        {i.fix && i.status !== 'OK' && opens(i.fix) && <Link className="button" to={i.fix} aria-label={t('su.fixOf', { what: t(`su.t.${i.key}` as Key), where })}>{t('su.fix')}</Link>}
      </li>))}</ul>; };
  const places = (title: string, rows: Place[], none?: string) => (rows.length > 0 || none) && <><h3>{title}</h3>{rows.length === 0 && <p className="muted">{none}</p>}
    {rows.map((p) => { const name = p.name || t('su.headOffice'); return <div key={p.id} className="card inner stack"><h4><bdi>{name}</bdi></h4>{list(p.items, name)}</div>; })}</>;
  const work = d ? d.counts.missing + d.counts.attention : 0;
  return (
    <section className="stack">
      <h2>{t('su.title')}</h2><p className="muted">{t('su.help')}</p>
      <div className="row wrap"><label>{t('su.start')}<input type="date" dir="ltr" value={start} onChange={(e) => e.target.value && setQuery({ start: e.target.value })} aria-describedby="su-start-help" /></label><button type="button" disabled={busy} onClick={() => void load()}>{t('su.again')}</button></div>
      <p id="su-start-help" className="muted small">{t('su.startHelp')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!d || d.start !== start ? !problem && <Spinner /> : <>
        <p className={work ? 'warnbox' : 'okbox'} role="status">{work ? t('su.sum', { m: d.counts.missing, a: d.counts.attention, o: d.counts.ok }) : t('su.allReady', { d: day(d.start) })}</p>
        <label className="check"><input type="checkbox" checked={only} onChange={(e) => setQuery({ only: e.target.checked ? '1' : null })} />{t('su.only')}</label>
        {d.company ? <><h3>{t('su.company')}</h3><div className="card inner stack">{list(d.company, t('su.company'))}</div></> : <p className="muted">{t('su.branchOnly')}</p>}
        {places(t('su.banks'), d.banks, d.companyWide ? t('su.noBanks') : undefined)}
        {places(t('su.branches'), d.branches, t('su.noBranches'))}
        {d.notLive.length > 0 && <p className="muted small">{t('su.notLive', { names: d.notLive.join(', ') })}</p>}
        {places(t('su.cash'), d.cash)}
      </>}
    </section>
  );
}
