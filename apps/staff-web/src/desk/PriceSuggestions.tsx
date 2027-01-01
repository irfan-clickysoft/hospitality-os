import { useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Reason { code: string; pct: number; v: Record<string, string | number> }
interface Item { roomTypeId: string; roomType: string; date: string; lead: number; usual: string; current: string; suggested: string; up: boolean; changePct: number; left: number; rooms: number; lowest: string; highest: string; reasons: Reason[] }
interface Decided { id: string; date: string; roomType: string; decision: 'ACCEPTED' | 'CHANGED' | 'TURNED_DOWN'; before: string; suggested: string; final: string | null; note: string | null; by: string; at: string }
interface List {
  currency: string; horizonDays: number; maxPct: number; businessDate: string; plans: Array<{ id: string; name: string }>; planId: string | null; followers: string[];
  basis: { forecast: boolean; lastYear: boolean; budget: boolean; occupancyRule: boolean }; items: Item[]; decided: Decided[];
}
const PAGE = 20; const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/;
const keyOf = (i: Item) => `${i.roomTypeId}|${i.date}`;
const iso = (s: string) => `\u2066${s}\u2069`;                                   // a figure keeps its own direction inside an Urdu sentence

/** The revenue manager (31.06): a suggested price for a room type and night, and why. Someone who may approve rate changes accepts, changes or turns down each one; nothing else here moves a price. */
export function PriceSuggestions() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const base = `/v1/properties/${property!.id}/rate-suggestions`;
  const [plan, setPlan] = useState(''); const r = useLive<List>(`${base}${plan ? `?planId=${plan}` : ''}`, 300_000); const a = useAction();
  const [type, setType] = useState(''); const [dir, setDir] = useState<'all' | 'up' | 'down'>('all'); const [shown, setShown] = useState(PAGE);
  const [picked, setPicked] = useState<string[]>([]); const [own, setOwn] = useState<{ key: string; amount: string } | null>(null); const [done, setDone] = useState(0);
  if (!r.data) return <Waiting on={[r]} />;
  const d = r.data; const m = (x: string) => iso(money({ amount: x, currency: d.currency })); const decides = can('rate.approve');
  const day = (x: string) => new Intl.DateTimeFormat(intlTag(locale), { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${x}T00:00:00Z`));
  const types = [...new Map(d.items.map((i) => [i.roomTypeId, i.roomType]))];
  const rows = d.items.filter((i) => (!type || i.roomTypeId === type) && (dir === 'all' || (dir === 'up') === i.up)); const view = rows.slice(0, shown); const chosen = view.filter((i) => picked.includes(keyOf(i)));
  const say = (x: Reason) => t(`psg.r.${x.code}` as Key, Object.fromEntries(Object.entries(x.v).map(([k, v]) => [k, k === 'p' || k === 'q' ? iso(`${v}%`) : k === 'm' ? new Intl.DateTimeFormat(intlTag(locale), { month: 'long', timeZone: 'UTC' }).format(new Date(`${v}-01T00:00:00Z`)) : String(v)])));
  const decide = async (decision: 'ACCEPT' | 'CHANGE' | 'TURN_DOWN', items: Item[], amount?: string) => {
    setDone(0);
    const went = await a.run(() => api('POST', `${base}/decisions`, { planId: d.planId, decision, items: items.map((i) => ({ roomTypeId: i.roomTypeId, date: i.date, current: i.current, suggested: i.suggested })), ...(amount ? { amount } : {}) }));
    if (went) setDone(items.length);
    setPicked([]); setOwn(null); r.reload();                                     // after a refusal too: the list had moved
  };
  const missing = ([[!d.basis.forecast, 'psg.noForecast'], [!d.basis.lastYear, 'psg.noLastYear'], [!d.basis.budget, 'psg.noBudget']] as const).filter(([x]) => x);
  const change = (i: Item) => iso(`${i.changePct > 0 ? '+' : '−'}${Math.abs(i.changePct)}%`);
  return (
    <section className="stack">
      <h2>{t('psg.nav')}</h2>
      <p className="muted">{t('psg.intro', { n: String(d.horizonDays) })}</p>
      {!d.planId ? <p className="muted">{t('psg.noPlan')}</p> : (<>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
          {d.plans.length > 1 && <label>{t('psg.plan')}<select value={d.planId} onChange={(e) => { setPlan(e.target.value); setPicked([]); setType(''); setShown(PAGE); }}>{d.plans.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
          {types.length > 1 && <label>{t('psg.type')}<select value={type} onChange={(e) => { setType(e.target.value); setShown(PAGE); }}><option value="">{t('psg.allTypes')}</option>{types.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></label>}
          {d.items.length > 0 && <label>{t('psg.dir')}<select value={dir} onChange={(e) => { setDir(e.target.value as typeof dir); setShown(PAGE); }}><option value="all">{t('psg.all')}</option><option value="up">{t('psg.ups')}</option><option value="down">{t('psg.downs')}</option></select></label>}
        </div>
        {d.followers.length > 0 && <p className="muted small">{t('psg.followers', { names: d.followers.join(', ') })}</p>}
        {d.basis.occupancyRule && <p className="muted small">{t('psg.hasRule')}</p>}
        {missing.length > 0 && <details><summary>{t('psg.basis')}</summary><ul className="small muted">{missing.map(([, k]) => <li key={k}>{t(k)}</li>)}</ul></details>}
        {!decides && d.items.length > 0 && <p className="muted small">{t('psg.cantDecide')}</p>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {done > 0 && <p role="status">{t('psg.saved', { n: String(done) })}</p>}
        {rows.length === 0 ? <p className="muted">{t(d.items.length ? 'psg.noneShown' : 'psg.none')}</p> : (<>
          {decides && <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <label className="check"><input type="checkbox" checked={chosen.length === view.length} onChange={(e) => setPicked(e.target.checked ? view.map(keyOf) : [])} /> {t('psg.selectAll')}</label>
            {chosen.length > 0 && <><button className="primary" disabled={a.busy} onClick={() => decide('ACCEPT', chosen)}>{t('psg.acceptN', { n: String(chosen.length) })}</button><button disabled={a.busy} onClick={() => decide('TURN_DOWN', chosen)}>{t('psg.downN', { n: String(chosen.length) })}</button></>}
          </div>}
          <ul className="plain stack">{view.map((i) => { const k = keyOf(i); const mine = own?.key === k ? own : null; const fine = !!mine && AMOUNT.test(mine.amount) && Number(mine.amount) >= Number(i.lowest) && Number(mine.amount) <= Number(i.highest); return (
            <li key={k} className="card inner stack" aria-label={`${i.roomType}, ${day(i.date)}`}>
              <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
                {decides && <input type="checkbox" aria-label={t('psg.select', { type: i.roomType, date: day(i.date) })} checked={picked.includes(k)} onChange={(e) => setPicked(e.target.checked ? [...picked, k] : picked.filter((x) => x !== k))} />}
                <div style={{ flex: '1 1 180px' }}><strong>{day(i.date)}</strong> · {i.roomType}<div className="muted small">{t('psg.left', { n: String(i.left), of: String(i.rooms) })}{i.usual !== i.current && ` · ${t('psg.usual', { a: m(i.usual) })}`}</div></div>
                <div><span className="muted small">{t('psg.now')}</span> {m(i.current)}</div>
                <div><span className="muted small">{t('psg.suggested')}</span> <strong>{m(i.suggested)}</strong> <Badge tone="neutral">{change(i)}</Badge></div>
              </div>
              <ul className="small">{i.reasons.map((x) => <li key={x.code}>{say(x)}{x.pct !== 0 && <span className="muted"> {iso(`${x.pct > 0 ? '+' : '−'}${Math.abs(x.pct)}%`)}</span>}</li>)}</ul>
              {decides && (mine ? (
                <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
                  <label>{t('psg.own', { lo: m(i.lowest), hi: m(i.highest) })}<input inputMode="decimal" dir="ltr" autoFocus value={mine.amount} onChange={(e) => setOwn({ key: k, amount: e.target.value.replace(/[^\d.]/g, '') })} /></label>
                  <button className="primary" disabled={a.busy || !fine} onClick={() => decide('CHANGE', [i], mine.amount)}>{t('psg.setOwn')}</button><button onClick={() => setOwn(null)}>{t('common.cancel')}</button>
                </div>
              ) : <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><button className="primary" disabled={a.busy} onClick={() => decide('ACCEPT', [i])}>{t('psg.accept')}</button><button disabled={a.busy} onClick={() => setOwn({ key: k, amount: i.suggested.replace(/\.00$/, '') })}>{t('psg.change')}</button><button disabled={a.busy} onClick={() => decide('TURN_DOWN', [i])}>{t('psg.turnDown')}</button></div>)}
            </li>); })}</ul>
          {rows.length > shown && <div><button onClick={() => setShown(shown + PAGE)}>{t('psg.more', { n: String(rows.length - shown) })}</button></div>}
        </>)}
        <section className="stack" aria-label={t('psg.decided')}>
          <h3>{t('psg.decided')}</h3>
          {can('report.center') && <p><Link to={`/reports?tab=center&r=price-suggestions&from=${addDays(d.businessDate, -30)}&to=${addDays(d.businessDate, d.horizonDays - 1)}`}>{t('psg.results')}</Link></p>}
          {d.decided.length === 0 ? <p className="muted">{t('psg.noneDecided')}</p> : <ul className="plain rows">{d.decided.map((x) => (
            <li key={x.id}><Badge tone={x.decision === 'TURNED_DOWN' ? 'neutral' : 'clean'}>{t(`psg.d.${x.decision}` as Key)}</Badge> <strong>{shortDate(x.date, locale)}</strong> · {x.roomType} · {x.final === null ? t('psg.kept', { a: m(x.before), b: m(x.suggested) }) : t('psg.fromTo', { a: m(x.before), b: m(x.final) })} <span className="muted small">{x.by}{x.note ? ` · ${x.note}` : ''}</span></li>))}</ul>}
        </section>
        <details><summary>{t('psg.howTitle')}</summary><ul className="small muted">{(['psg.how1', 'psg.how2', 'psg.how3', 'psg.how4', 'psg.how5', 'psg.how6'] as const).map((k) => <li key={k}>{t(k, { n: String(d.maxPct) })}</li>)}</ul></details>
      </>)}
    </section>
  );
}
