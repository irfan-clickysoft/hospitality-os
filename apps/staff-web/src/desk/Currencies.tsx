import { useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Spinner } from '../ui/kit.js';

interface Today { id: string; rate: string; date: string; source: string; reason: string | null; setBy: { id: string; name: string | null }; setAt: string; times: number }
interface Cur { currency: string; rateSource: string; status: 'ACTIVE' | 'OFF'; version: number; today: Today | null }
interface List { base: string; businessDate: string; canAdd: string[]; items: Cur[] }
interface Hist { items: Array<{ id: string; date: string; rate: string; reason: string | null; setBy: { name: string | null }; setAt: string }> }
const RATE = /^\d{1,9}(\.\d{1,6})?$/;
const curName = (c: string, locale: string) => { try { return new Intl.DisplayNames([locale === 'ur' ? 'ur' : 'en'], { type: 'currency' }).of(c) ?? c; } catch { return c; } };

/** The currencies a branch accepts and each day's exchange rate (D6). Guests are charged in the branch's own currency; others are shown at the day's rate. */
export function Currencies() {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const list = useLive<List>(`${base}/currencies`, 60_000);
  const [adding, setAdding] = useState<{ currency: string; rateSource: string } | null>(null);
  const [rate, setRate] = useState<{ currency: string; rate: string; reason: string } | null>(null);
  const [source, setSource] = useState<{ currency: string; value: string } | null>(null);
  const [hist, setHist] = useState<string | null>(null);
  const history = useLive<Hist>(hist ? `${base}/currencies/${hist}/rates?days=30` : null, 60_000);
  const a = useAction();
  if (!list.data) return <Spinner />;
  const L = list.data;
  const done = async (fn: () => Promise<unknown>) => { if (await a.run(fn)) { setAdding(null); setRate(null); setSource(null); list.reload(); history.reload(); } };
  const missing = L.items.filter((c) => c.status === 'ACTIVE' && !c.today).map((c) => c.currency);
  return (
    <section className="stack">
      <h2>{t('fx.title')}</h2>
      <p className="muted">{t('fx.intro', { base: L.base })}</p>
      {missing.length > 0 && <p className="warnbox">{t('fx.missing', { list: missing.join(', ') })}</p>}
      {can('rate.manage') && !adding && L.canAdd.length > 0 && <div><button className="primary" onClick={() => setAdding({ currency: L.canAdd[0]!, rateSource: '' })}>{t('fx.add')}</button></div>}
      {adding && (
        <section className="card stack" aria-label={t('fx.add')}>
          <h3>{t('fx.add')}</h3>
          <div className="grid2">
            <label>{t('fx.code')}<select value={adding.currency} onChange={(e) => setAdding({ ...adding, currency: e.target.value })}>
              {L.canAdd.map((c) => <option key={c} value={c}>{c} · {curName(c, locale)}</option>)}</select></label>
            <label>{t('fx.source')}<input value={adding.rateSource} maxLength={120} placeholder={t('fx.sourceHelp')} onChange={(e) => setAdding({ ...adding, rateSource: e.target.value })} /></label>
          </div>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || adding.rateSource.trim().length < 2} onClick={() => done(() => api('POST', `${base}/currencies`, { currency: adding.currency, rateSource: adding.rateSource.trim() }))}>{t('fx.save')}</button>
            <button onClick={() => { setAdding(null); a.clear(); }}>{t('common.cancel')}</button></div>
        </section>
      )}
      {!adding && <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />}
      {L.items.length === 0 ? <p className="muted">{t('fx.empty', { base: L.base })}</p> : (
        <table className="table">
          <thead><tr><th>{t('fx.code')}</th><th>{t('fx.today')}</th><th>{t('fx.source')}</th><th>{t('fin.status')}</th><th /></tr></thead>
          <tbody>{L.items.map((c) => (
            <tr key={c.currency}>
              <th scope="row"><span dir="ltr">{c.currency}</span><div className="muted small">{curName(c.currency, locale)}</div></th>
              <td>{c.today ? <><strong dir="ltr">{c.today.rate}</strong> <span className="muted small">{t('fx.perUnit', { base: L.base, cur: c.currency })}</span>
                <div className="muted small">{t('fx.setBy', { name: c.today.setBy.name ?? '?' })}{c.today.times > 1 ? ` · ${t('fx.times', { n: String(c.today.times) })}` : ''}{c.today.reason ? ` · ${c.today.reason}` : ''}</div></>
                : <span className="muted">{t('fx.notSet')}</span>}
                {rate?.currency === c.currency && (
                  <div className="stack" aria-label={c.today ? t('fx.change') : t('fx.set')}>
                    <label>{t('fx.rate')} ({t('fx.perUnit', { base: L.base, cur: c.currency })})<input inputMode="decimal" dir="ltr" value={rate.rate} onChange={(e) => setRate({ ...rate, rate: e.target.value.replace(/[^\d.]/g, '') })} /></label>
                    {c.today && <label>{t('fx.reason')}<input value={rate.reason} maxLength={300} onChange={(e) => setRate({ ...rate, reason: e.target.value })} /></label>}
                    <div className="actions"><button className="primary" disabled={a.busy || !RATE.test(rate.rate) || Number(rate.rate) <= 0 || (!!c.today && rate.reason.trim().length < 3)}
                      onClick={() => done(() => api('POST', `${base}/currencies/${c.currency}/rates`, { rate: rate.rate, ...(c.today ? { reason: rate.reason.trim() } : {}) }))}>{c.today ? t('fx.change') : t('fx.set')}</button>
                      <button onClick={() => { setRate(null); a.clear(); }}>{t('common.cancel')}</button></div>
                  </div>)}
              </td>
              <td>{source?.currency === c.currency
                ? <div className="stack"><label className="sr-only" htmlFor={`src-${c.currency}`}>{t('fx.source')}</label><input id={`src-${c.currency}`} value={source.value} maxLength={120} onChange={(e) => setSource({ ...source, value: e.target.value })} />
                  <div className="actions"><button className="primary" disabled={a.busy || source.value.trim().length < 2} onClick={() => done(() => api('PATCH', `${base}/currencies/${c.currency}`, { rateSource: source.value.trim(), version: c.version }))}>{t('common.save')}</button><button onClick={() => setSource(null)}>{t('common.cancel')}</button></div></div>
                : c.rateSource}</td>
              <td><Badge tone={c.status === 'ACTIVE' ? 'clean' : 'neutral'}>{t(`fx.st.${c.status}` as Key)}</Badge></td>
              <td><div className="actions">
                {c.status === 'ACTIVE' && can('fx.rate_set') && rate?.currency !== c.currency && <button className={c.today ? '' : 'primary'} onClick={() => setRate({ currency: c.currency, rate: c.today?.rate ?? '', reason: '' })}>{c.today ? t('fx.change') : t('fx.set')}</button>}
                {can('rate.manage') && source?.currency !== c.currency && <button onClick={() => setSource({ currency: c.currency, value: c.rateSource })}>{t('fx.editSource')}</button>}
                {can('rate.manage') && <button disabled={a.busy} onClick={() => done(() => api('PATCH', `${base}/currencies/${c.currency}`, { status: c.status === 'ACTIVE' ? 'OFF' : 'ACTIVE', version: c.version }))}>{c.status === 'ACTIVE' ? t('fx.off') : t('fx.on')}</button>}
                <button onClick={() => setHist(hist === c.currency ? null : c.currency)} aria-expanded={hist === c.currency}>{t('fx.history')}</button>
              </div></td>
            </tr>))}</tbody>
        </table>
      )}
      {!can('fx.rate_set') && missing.length > 0 && <p className="muted small">{t('fx.noRight')}</p>}
      {hist && history.data && (
        <section className="card stack" aria-label={`${t('fx.history')} ${hist}`}>
          <h3>{t('fx.history')} · <span dir="ltr">{hist}</span></h3>
          <table className="table small"><tbody>{history.data.items.map((h) => (
            <tr key={h.id}><th scope="row">{shortDate(h.date, locale)}</th><td dir="ltr">{h.rate}</td><td>{h.setBy.name ?? '?'}</td><td className="muted">{h.reason ?? ''}</td></tr>))}</tbody></table>
        </section>
      )}
    </section>
  );
}

/** On a booking: its total in the guest's currency at the rate they were told, and the currency it is shown in, changed at today's rate (D6). */
export function BookingCurrency({ r, onChanged }: { r: { id: string; guestCurrency?: { currency: string; rate: string; base: string; date: string; totalExTax: string } | null }; onChanged: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const list = useLive<List>(`/v1/properties/${property!.id}/currencies`, 300_000);
  const [msg, setMsg] = useState<string | null>(null);
  const g = r.guestCurrency ?? null;
  const usable = (list.data?.items ?? []).filter((c) => c.status === 'ACTIVE');
  if (!g && (!usable.length || !can('reservation.modify'))) return null;
  const change = async (currency: string) => {
    setMsg(null);
    try { await api('POST', `/v1/properties/${property!.id}/reservations/${r.id}/guest-currency`, { currency: currency || null }); onChanged(); }
    catch (err) { setMsg(err instanceof ApiError ? t(`err.${err.code}` as Key) : t('err.network')); }
  };
  return (<>
    {g && <p className="small"><strong>{t('fx.guest')}:</strong> <span dir="ltr">{t('fx.about', { amount: money({ amount: g.totalExTax, currency: g.currency }) })}</span> <span className="muted">{t('fx.at', { rate: g.rate, base: g.base, cur: g.currency, date: shortDate(g.date, locale) })}</span></p>}
    {can('reservation.modify') && usable.length > 0 && <p className="small muted"><label>{t('fx.showBooking')}: <select aria-label={t('fx.showBooking')} value={g?.currency ?? ''} onChange={(e) => void change(e.target.value)}>
      <option value="">{list.data?.base ?? 'PKR'}</option>
      {usable.map((c) => <option key={c.currency} value={c.currency} disabled={!c.today && c.currency !== g?.currency}>{c.today || c.currency === g?.currency ? c.currency : t('fx.noRate', { cur: c.currency })}</option>)}
    </select></label></p>}
    {msg && <p className="small" role="alert">{msg}</p>}
  </>);
}
