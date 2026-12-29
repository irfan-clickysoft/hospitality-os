import { useState } from 'react';
import { Link } from '../shell/router.js';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/** Phase 2, work package D1, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): counting what rooms use of their packages and extras (09.13). */
interface Item { key: string; lineId: string; reservationId: string; confirmationNo: string | null; guest: string | null; room: string | null; stay: string | null; name: string; group: string | null; due: number; used: number; markedBy: string | null }
interface Day { on: boolean; date: string; businessDate: string; items: Item[] }
interface Row { name: string; due: number; used: number; unused: number }
interface Report { on: boolean; from: string; to: string; days: Array<{ date: string; items: Row[] }>; totals: Row[] }

/** For the kitchen and the desk: what each room is due on a day (breakfast, a transfer, a cake), marked as it is served or done. Shown once counting is switched on. */
export function PackageUseDay() {
  const { t } = useT(); const { property, can } = useAuth();
  const base = property && can('fnb.order') ? `/v1/properties/${property.id}` : null;
  const [date, setDate] = useState('');
  const d = useLive<Day>(base ? `${base}/package-use${date ? `?date=${date}` : ''}` : null, 60_000);
  const a = useAction();
  if (!d.data?.on) return null;
  const day = d.data, future = day.date > day.businessDate;
  const names = [...new Set(day.items.map((x) => x.name))];
  const mark = (x: Item, used: number) => api('POST', `${base}/package-use`, { lineId: x.lineId, key: x.key, date: day.date, used });
  const set = async (x: Item, used: number) => { if (await a.run(() => mark(x, used))) d.reload(); };
  const all = async (items: Item[]) => { if (await a.run(async () => { for (const x of items) if (x.used < x.due) await mark(x, x.due); return true; })) d.reload(); };
  return (
    <section className="card stack" aria-labelledby="h-pu">
      <div className="row between wrap"><h2 id="h-pu">{t('pu.title')}</h2>
        <label className="row">{t('pu.day')}<input type="date" dir="ltr" value={day.date} max={addDays(day.businessDate, 1)} onChange={(e) => setDate(e.target.value)} /></label></div>
      <p className="muted small">{t('pu.help')}</p>
      {!day.items.length && <p className="muted">{t('pu.none')}</p>}
      {names.map((name) => {
        const items = day.items.filter((x) => x.name === name);
        const due = items.reduce((s, x) => s + x.due, 0), used = items.reduce((s, x) => s + x.used, 0);
        return (
          <div key={name} className="stack" role="group" aria-label={name}>
            <div className="row between wrap"><h3>{name} <span className="muted small">{t('pu.of', { used, due })}</span></h3>
              {!future && used < due && <button className="small" disabled={a.busy} onClick={() => all(items)}>{t('pu.allUsed')}</button>}</div>
            <ul className="plain stack">{items.map((x) => (
              <li key={`${x.lineId}|${x.key}`} className="row between wrap" aria-label={`${x.room ?? t('pu.noRoom')} ${x.guest ?? ''}`}>
                <span><strong>{x.room ?? t('pu.noRoom')}</strong> · <Link to={`/reservations/${x.reservationId}`}>{x.guest}</Link>
                  <span className="muted small"> · {x.group ?? t('pu.extra')}{x.markedBy ? ` · ${t('pu.by', { name: x.markedBy })}` : ''}</span></span>
                <label className="row">{t('pu.used')}
                  <select value={x.used} disabled={future || a.busy} onChange={(e) => set(x, Number(e.target.value))}>
                    {Array.from({ length: x.due + 1 }, (_, n) => <option key={n} value={n}>{t('pu.of', { used: n, due: x.due })}</option>)}
                  </select></label>
              </li>))}</ul>
          </div>);
      })}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}

/** For managers: day by day, what rooms were due from their packages and extras, what was used and what was not. */
export function PackageUseReport() {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const end = property?.businessDate ?? '';
  const [from, setFrom] = useState(end ? addDays(end, -6) : ''); const [to, setTo] = useState(end);
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && from <= to && to <= addDays(from, 30);
  const r = useLive<Report>(property && can('report.view') && ok ? `/v1/properties/${property.id}/package-use/report?from=${from}&to=${to}` : null, 300_000);
  if (!property || !can('report.view')) return null;
  const table = (rows: Row[], label: string) => (
    <table className="ins-table" aria-label={label}><thead><tr><th>{t('pu.item')}</th><th className="num">{t('pu.due')}</th><th className="num">{t('pu.used')}</th><th className="num">{t('pu.unused')}</th></tr></thead>
      <tbody>{rows.map((x) => <tr key={x.name}><td data-label={t('pu.item')}>{x.name}</td><td className="num" data-label={t('pu.due')}>{x.due}</td><td className="num" data-label={t('pu.used')}>{x.used}</td>
        <td className="num" data-label={t('pu.unused')}>{x.unused}</td></tr>)}</tbody></table>);
  return (
    <section className="card stack" aria-labelledby="h-pur">
      <h3 id="h-pur">{t('pu.report')}</h3>
      <p className="muted small">{t('pu.reportHelp')}</p>
      <div className="grid2"><label>{t('pu.from')}<input type="date" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label>{t('pu.to')}<input type="date" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
      {!ok && <p className="error">{t('rp.badPeriod')}</p>}
      {ok && !r.data && <Waiting on={r} rows={2} />}
      {r.data && !r.data.on && <p className="muted small">{t('pu.offNote')}</p>}
      {r.data && !r.data.totals.length && <p className="muted">{t('pu.none')}</p>}
      {r.data?.days.map((x) => <div key={x.date} className="stack"><h4>{shortDate(x.date, locale)}</h4>{table(x.items, shortDate(x.date, locale))}</div>)}
      {r.data && r.data.days.length > 1 && <div className="stack"><h4>{t('pu.total')}</h4>{table(r.data.totals, t('pu.total'))}</div>}
    </section>
  );
}

/** Administration: whether this branch counts package use. Off until the owner switches it on. */
export function PackageUseSetting({ propertyId }: { propertyId: string }) {
  const { t } = useT();
  const d = useLive<{ on: boolean }>(`/v1/properties/${propertyId}/package-use/setting`, 300_000);
  const { busy, problem, run } = useAction();
  const [saved, setSaved] = useState(false);
  if (!d.data) return <Waiting on={d} rows={1} />;
  return (
    <section className="card stack" aria-labelledby="pu-setting">
      <h3 id="pu-setting">{t('pu.setting')}</h3>
      <p className="muted small">{t('pu.settingHelp')}</p>
      <label className="check"><input type="checkbox" checked={d.data.on} disabled={busy}
        onChange={async (e) => { setSaved(false); if (await run(() => api('PUT', `/v1/properties/${propertyId}/package-use/setting`, { on: e.target.checked }))) { setSaved(true); d.reload(); } }} /> {t('pu.settingOn')}</label>
      {saved && <p className="muted small" role="status">{t('pu.saved')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </section>
  );
}
