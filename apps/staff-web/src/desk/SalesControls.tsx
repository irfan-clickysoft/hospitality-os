import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';

/** Phase 1, work package A7 (docs/opera-gap-analysis/01-phase-1-plan.md): sell limits per rate plan, plans only a promotion code opens, and promotion codes. */
interface Limit { id: string; from: string; to: string; channel: string | null; maxRooms: number; mostSold?: number }
interface Promo { id: string; code: string; name: string; discountPct: number; plans: Array<{ id: string; name: string }>; stayFrom: string; stayTo: string; bookUntil: string | null; maxUses: number | null; used: number; status: 'ACTIVE' | 'PAUSED' }
export interface SalesPlan { id: string; name: string; version: number; promoOnly?: boolean; status: string }
const CHANNELS = ['DIRECT', 'PHONE', 'WALKIN', 'OTA', 'CORPORATE', 'AGENT'] as const;

/** How many rooms this plan may sell a night, and whether only a promotion code opens it. */
export function SellLimits({ base, plan, onSaved }: { base: string; plan: SalesPlan; onSaved: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const edit = can('rate.manage');
  const list = useLive<{ items: Limit[] }>(`${base}/rate-plans/${plan.id}/sell-limits`, 120_000);
  const [f, setF] = useState({ from: '', to: '', maxRooms: '5', channel: '' });
  const a = useAction();
  const add = async () => {
    const x = await a.run(() => api('POST', `${base}/rate-plans/${plan.id}/sell-limits`, { from: f.from, to: f.to || f.from, maxRooms: Number(f.maxRooms), ...(f.channel ? { channel: f.channel } : {}) }));
    if (x) { setF({ ...f, from: '', to: '' }); list.reload(); }
  };
  return (
    <section className="card stack" aria-labelledby={`h-sl-${plan.id}`}>
      <h3 id={`h-sl-${plan.id}`}>{t('sl.title', { plan: plan.name })}</h3>
      <p className="muted small">{t('sl.help')}</p>
      {edit && <label className="check"><input type="checkbox" checked={!!plan.promoOnly} disabled={a.busy} onChange={async (e) => {
        if (await a.run(() => api('PATCH', `${base}/rate-plans/${plan.id}`, { promoOnly: e.target.checked, version: plan.version }))) onSaved();
      }} /> {t('sl.promoOnly')}</label>}
      {!edit && plan.promoOnly && <p className="small">{t('sl.promoOnly')}</p>}
      {list.data && list.data.items.length > 0 ? (
        <table className="tbl compact"><thead><tr><th>{t('sl.nights')}</th><th>{t('sl.channel')}</th><th className="num">{t('sl.max')}</th><th className="num">{t('sl.sold')}</th>{edit && <th />}</tr></thead>
          <tbody>{list.data.items.map((l) => (
            <tr key={l.id}><td>{shortDate(l.from, locale)}{l.to !== l.from ? ` – ${shortDate(l.to, locale)}` : ''}</td><td>{l.channel ? t(`sl.ch.${l.channel}` as Key) : t('sl.allChannels')}</td>
              <td className="num" dir="ltr">{l.maxRooms}</td><td className="num" dir="ltr">{l.mostSold ?? 0}{(l.mostSold ?? 0) >= l.maxRooms ? <> <StatusBadge tone="warn" icon="alert">{t('sl.full')}</StatusBadge></> : null}</td>
              {edit && <td><button className="small" aria-label={t('sl.removeOf', { from: shortDate(l.from, locale) })} onClick={async () => { if (await a.run(() => api('DELETE', `${base}/rate-plans/${plan.id}/sell-limits/${l.id}`))) list.reload(); }}>{t('sl.remove')}</button></td>}</tr>))}</tbody></table>
      ) : <p className="muted small">{t('sl.none')}</p>}
      {edit && (
        <fieldset className="stack"><legend>{t('sl.add')}</legend>
          <div className="grid4">
            <label>{t('sl.from')}<input type="date" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} dir="ltr" /></label>
            <label>{t('sl.to')}<input type="date" value={f.to} min={f.from} onChange={(e) => setF({ ...f, to: e.target.value })} dir="ltr" /></label>
            <label>{t('sl.max')}<input type="number" min={0} max={1000} value={f.maxRooms} onChange={(e) => setF({ ...f, maxRooms: e.target.value })} dir="ltr" /></label>
            <label>{t('sl.channel')}<select value={f.channel} onChange={(e) => setF({ ...f, channel: e.target.value })}><option value="">{t('sl.allChannels')}</option>{CHANNELS.map((c) => <option key={c} value={c}>{t(`sl.ch.${c}` as Key)}</option>)}</select></label>
          </div>
          <div className="actions"><button className="primary" disabled={!f.from || f.maxRooms === '' || a.busy} onClick={add}>{t('sl.save')}</button></div>
        </fieldset>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}

/** Promotion codes: a code with dates, a limit on use, a percentage off and the plans it opens. The quote checks it; each booking uses it once. */
export function PromoCodes({ base, plans }: { base: string; plans: SalesPlan[] }) {
  const { t, locale } = useT();
  const list = useLive<{ items: Promo[] }>(`${base}/promo-codes`, 120_000);
  const [f, setF] = useState({ code: '', name: '', discountPct: '10', stayFrom: '', stayTo: '', bookUntil: '', maxUses: '' });
  const [pick, setPick] = useState<string[]>([]);
  const a = useAction();
  const ready = /^[A-Za-z0-9_-]{3,24}$/.test(f.code.trim()) && f.name.trim().length >= 2 && pick.length > 0 && !!f.stayFrom && !!f.stayTo;
  const add = async () => {
    const x = await a.run(() => api('POST', `${base}/promo-codes`, { code: f.code.trim(), name: f.name.trim(), discountPct: Number(f.discountPct) || 0, planIds: pick, stayFrom: f.stayFrom, stayTo: f.stayTo,
      ...(f.bookUntil ? { bookUntil: f.bookUntil } : {}), ...(f.maxUses ? { maxUses: Number(f.maxUses) } : {}) }));
    if (x) { setF({ code: '', name: '', discountPct: '10', stayFrom: '', stayTo: '', bookUntil: '', maxUses: '' }); setPick([]); list.reload(); }
  };
  return (
    <section className="card stack" aria-labelledby="h-promo">
      <h3 id="h-promo">{t('promo.title')}</h3>
      <p className="muted small">{t('promo.help')}</p>
      {list.data && list.data.items.length > 0 ? (
        <table className="tbl compact"><thead><tr><th>{t('promo.code')}</th><th>{t('promo.off')}</th><th>{t('promo.plans')}</th><th>{t('promo.nights')}</th><th>{t('promo.used')}</th><th /></tr></thead>
          <tbody>{list.data.items.map((p) => (
            <tr key={p.id}><td><strong dir="ltr">{p.code}</strong><br /><span className="muted small">{p.name}</span></td><td dir="ltr">{p.discountPct > 0 ? `${p.discountPct}%` : '—'}</td><td className="small">{p.plans.map((x) => x.name).join(', ')}</td>
              <td className="small">{shortDate(p.stayFrom, locale)} – {shortDate(p.stayTo, locale)}{p.bookUntil ? <><br />{t('promo.bookBy', { date: shortDate(p.bookUntil, locale) })}</> : null}</td>
              <td dir="ltr">{p.used}{p.maxUses ? ` / ${p.maxUses}` : ''}</td>
              <td>{p.status === 'PAUSED' ? <StatusBadge tone="neutral" icon="clock">{t('promo.paused')}</StatusBadge> : p.maxUses !== null && p.used >= p.maxUses ? <StatusBadge tone="warn" icon="alert">{t('promo.usedUp')}</StatusBadge> : <StatusBadge tone="ok" icon="check">{t('promo.running')}</StatusBadge>}{' '}
                <button className="small" onClick={async () => { if (await a.run(() => api('PATCH', `${base}/promo-codes/${p.id}`, { status: p.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE' }))) list.reload(); }}>{p.status === 'ACTIVE' ? t('promo.pause') : t('promo.resume')}</button></td></tr>))}</tbody></table>
      ) : <p className="muted small">{t('promo.none')}</p>}
      <fieldset className="stack"><legend>{t('promo.add')}</legend>
        <div className="grid4">
          <label>{t('promo.code')}<input value={f.code} maxLength={24} dir="ltr" onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} placeholder="EID25" /></label>
          <label>{t('promo.name')}<input value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>{t('promo.off')} (%)<input type="number" min={0} max={100} step={0.5} value={f.discountPct} dir="ltr" onChange={(e) => setF({ ...f, discountPct: e.target.value })} /></label>
          <label>{t('promo.maxUses')}<input type="number" min={1} value={f.maxUses} dir="ltr" placeholder={t('promo.noLimit')} onChange={(e) => setF({ ...f, maxUses: e.target.value })} /></label>
          <label>{t('promo.stayFrom')}<input type="date" value={f.stayFrom} dir="ltr" onChange={(e) => setF({ ...f, stayFrom: e.target.value })} /></label>
          <label>{t('promo.stayTo')}<input type="date" value={f.stayTo} min={f.stayFrom} dir="ltr" onChange={(e) => setF({ ...f, stayTo: e.target.value })} /></label>
          <label>{t('promo.bookUntil')}<input type="date" value={f.bookUntil} dir="ltr" onChange={(e) => setF({ ...f, bookUntil: e.target.value })} /></label>
        </div>
        <div role="group" aria-label={t('promo.plans')} className="chips">{plans.map((p) => (
          <label key={p.id} className="check"><input type="checkbox" checked={pick.includes(p.id)} onChange={(e) => setPick(e.target.checked ? [...pick, p.id] : pick.filter((x) => x !== p.id))} /> {p.name}{p.promoOnly ? ` (${t('promo.codeOnly')})` : ''}</label>))}</div>
        <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={add}>{t('promo.save')}</button></div>
      </fieldset>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}
