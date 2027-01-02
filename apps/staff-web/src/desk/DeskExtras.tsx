import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { CANCEL_REASONS, REASON_NOTE, type ReasonCode } from '../lib/cancelReasons.js';
import { dateTime, fromWallInput, money, shortDate, wallInput, weekday } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { ResStatus, StatusBadge } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount, ReservationDetail } from './types.js';

// Phase 3, track J: calls on a booking, a booking repeated every so many weeks, and check-out by itself at a set time.

const usePid = () => useAuth().property!.id;
/** A reason the server gives by its code, in the reader's language where we have words for it. */
function useWhy(prefix: 'rep.w' | 'aco.w') { const { t } = useT(); return (code?: string | null, message?: string | null) => { const k = `${prefix}.${code}`; const said = t(k as Key); return said === k ? message ?? code ?? '' : said; }; }

// ───────────── calls ─────────────
interface PhoneCall { id: string; direction: 'IN' | 'OUT'; withName: string; phone: string | null; at: string; answered: boolean; note: string; fromCallback: boolean; by: string | null }

export function CallsBlock({ r }: { r: ReservationDetail }) {
  const { t, locale } = useT(); const pid = usePid(); const { can, property } = useAuth(); const a = useAction(); const base = `/v1/properties/${pid}/reservations/${r.id}/calls`;
  const list = useLive<{ items: PhoneCall[] }>(base, 60_000);
  const fresh = { direction: 'IN' as 'IN' | 'OUT', withName: r.guest.fullName, phone: r.guest.phone ?? '', at: '', noAnswer: false, note: '' };
  const [f, setF] = useState(fresh); const [open, setOpen] = useState(false); const tz = property!.timezone;
  const may = can('reservation.modify'); const items = list.data?.items ?? [];
  if (items.length === 0 && !may) return null;
  const save = async () => {
    const note = f.note.trim() || (f.noAnswer ? t('bcl.noAnswer') : '');
    if (await a.run(() => api('POST', base, { direction: f.direction, withName: f.withName.trim(), ...(f.phone.trim() ? { phone: f.phone.trim() } : {}), ...(f.at ? { at: fromWallInput(f.at, tz) } : {}), answered: !f.noAnswer, note }))) { setF(fresh); setOpen(false); list.reload(); }
  };
  return (<section className="block" aria-labelledby="h-calls"><h2 id="h-calls">{t('bcl.title')}</h2>
    {items.length === 0 ? <p className="muted small">{t('bcl.none')}</p> : <ul className="plain stack">{items.map((c) => (
      <li key={c.id} className="card inner stack">
        <div className="row between wrap"><span><strong>{t(`bcl.${c.direction}` as Key)}</strong> · {c.withName}{c.phone && <> · <a href={`tel:${c.phone}`} dir="ltr">{c.phone}</a></>}</span><span className="muted small">{dateTime(c.at, locale, tz)}</span></div>
        {(!c.answered || c.fromCallback) && <p>{!c.answered && <StatusBadge tone="warn" icon="alert">{t('bcl.noAnswer')}</StatusBadge>} {c.fromCallback && <StatusBadge tone="info" icon="info">{t('bcl.callback')}</StatusBadge>}</p>}
        <p style={{ whiteSpace: 'pre-line' }}>{c.note}</p>
        <div className="row between wrap"><span className="muted small">{t('bcl.by', { name: c.by ?? '—' })}</span>{may && <button className="small" disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `${base}/${c.id}/remove`, {}))) list.reload(); }}>{t('bcl.remove')}</button>}</div>
      </li>))}</ul>}
    {may && <details open={open} onToggle={(e) => setOpen(e.currentTarget.open)}><summary>{t('bcl.add')}</summary><div className="stack">
      <div className="seg" role="group" aria-label={t('bcl.dir')}>{(['IN', 'OUT'] as const).map((d) => <button key={d} type="button" className={f.direction === d ? 'on' : ''} aria-pressed={f.direction === d} onClick={() => setF({ ...f, direction: d })}>{t(`bcl.${d}` as Key)}</button>)}</div>
      <div className="grid2"><label>{t('bcl.with')}<input value={f.withName} onChange={(e) => setF({ ...f, withName: e.target.value })} maxLength={120} /></label>
        <label>{t('bcl.phone')} ({t('common.optional')})<input type="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} dir="ltr" maxLength={30} /></label></div>
      <label>{t('bcl.note')}<textarea rows={2} value={f.note} maxLength={1000} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      <label className="check"><input type="checkbox" checked={f.noAnswer} onChange={(e) => setF({ ...f, noAnswer: e.target.checked })} /> {t('bcl.noAnswerTick')}</label>
      <div className="row wrap"><label>{t('bcl.when')}<select value={f.at ? 'earlier' : 'now'} onChange={(e) => setF({ ...f, at: e.target.value === 'now' ? '' : wallInput(Date.now(), tz) })}><option value="now">{t('bcl.now')}</option><option value="earlier">{t('bcl.earlier')}</option></select></label>
        {f.at && <label>{t('bcl.earlier')}<input type="datetime-local" value={f.at} max={wallInput(Date.now(), tz)} onChange={(e) => setF({ ...f, at: e.target.value })} dir="ltr" /></label>}</div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !f.withName.trim() || (f.note.trim().length < 2 && !f.noAnswer)} onClick={() => void save()}>{t('bcl.save')}</button></div>
    </div></details>}
  </section>);
}

// ───────────── repeat stays ─────────────
interface Item { arrival: string; departure: string; booked: { reservationId: string; confirmationNo: string } | null; total: Amount | null; deposit: Amount | null; problem: { code: string; message: string } | null }
interface Preview { from: { arrival: string; departure: string; rooms: number; total: Amount }; items: Item[] }
interface Made { done: number; failed: number; results: Array<{ arrival: string; ok: boolean; reservationId?: string; confirmationNo?: string; already?: boolean; code?: string; message?: string }> }
const add = (xs: Amount[]): Amount => ({ amount: (xs.reduce((n, x) => n + Math.round(Number(x.amount) * 100), 0) / 100).toFixed(2), currency: xs[0]?.currency ?? 'PKR' });

/** "Repeat booking": a pattern, then each date with its price and whether rooms are free, and only then the button that books the ones left ticked. */
export function RepeatSheet({ r, onClose, onDone }: { r: ReservationDetail; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const pid = usePid(); const a = useAction(); const why = useWhy('rep.w'); const base = `/v1/properties/${pid}/reservations/${r.id}/repeat`;
  const [every, setEvery] = useState(1); const [times, setTimes] = useState(4); const [p, setP] = useState<Preview | null>(null); const [off, setOff] = useState<Record<string, boolean>>({}); const [made, setMade] = useState<Made | null>(null);
  const dates = (x: { arrival: string; departure: string }) => `${weekday(x.arrival, locale)} ${shortDate(x.arrival, locale)} → ${shortDate(x.departure, locale)}`;
  const show = async () => { setOff({}); setP(null); const x = await a.run(() => api<Preview>('POST', `${base}/preview`, { everyWeeks: every, times })); if (x) setP(x); };
  const picked = (p?.items ?? []).filter((x) => x.total && !off[x.arrival]);
  const go = async () => { const x = await a.run(() => api<Made>('POST', base, { stays: picked.map((i) => ({ arrival: i.arrival, total: i.total!.amount })) })); if (x) { setMade(x); onDone(); } };
  return (<Sheet title={t('rep.title', { no: r.confirmationNo })} onClose={onClose}><div className="stack">
    {made ? (<>
      <p role="status"><strong>{t('rep.done', { done: made.done, failed: made.failed })}</strong></p>
      <ul className="plain stack">{made.results.map((x) => <li key={x.arrival} className="row between wrap"><span>{weekday(x.arrival, locale)} {shortDate(x.arrival, locale)}</span>{x.ok ? <Link to={`/reservations/${x.reservationId}`} dir="ltr">{x.confirmationNo}</Link> : <span><StatusBadge tone="warn" icon="alert">{t('rep.cannot')}</StatusBadge> <span className="small">{why(x.code, x.message)}</span></span>}</li>)}</ul>
      <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
    </>) : (<>
      <p className="muted small">{t('rep.intro')}</p>
      <div className="grid2"><label>{t('rep.every')}<select value={every} onChange={(e) => { setEvery(Number(e.target.value)); setP(null); }}>{[1, 2, 3, 4, 6, 8, 12].map((n) => <option key={n} value={n}>{n === 1 ? t('rep.everyWeek') : t('rep.everyN', { n })}</option>)}</select></label>
        <label>{t('rep.times')}<select value={times} onChange={(e) => { setTimes(Number(e.target.value)); setP(null); }}>{Array.from({ length: 26 }, (_, k) => k + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {!p ? <div className="actions"><button className="primary" disabled={a.busy} onClick={() => void show()}>{t('rep.show')}</button><button onClick={onClose}>{t('common.cancel')}</button></div> : (<>
        <p className="muted small">{t('rep.was', { amount: money(p.from.total) })}. {t('rep.nothingYet')}</p>
        <ul className="plain stack">{p.items.map((x) => (<li key={x.arrival} className="row between wrap">
          {x.total ? <label className="check"><input type="checkbox" checked={!off[x.arrival]} aria-label={t('rep.pick', { date: shortDate(x.arrival, locale) })} onChange={(e) => setOff({ ...off, [x.arrival]: !e.target.checked })} /> <span>{dates(x)}</span></label> : <span>{dates(x)}</span>}
          {x.booked ? <span><StatusBadge tone="ok" icon="check">{t('rep.booked')}</StatusBadge> <Link to={`/reservations/${x.booked.reservationId}`} dir="ltr">{x.booked.confirmationNo}</Link></span>
            : x.total ? <span><strong>{money(x.total)}</strong>{x.deposit && Number(x.deposit.amount) > 0 && <span className="muted small"> · {t('rep.deposit', { amount: money(x.deposit) })}</span>}</span>
            : <span><StatusBadge tone="warn" icon="alert">{t('rep.cannot')}</StatusBadge> <span className="small">{why(x.problem?.code, x.problem?.message)}</span></span>}
        </li>))}</ul>
        {picked.length > 0 && <p className="small">{t('rep.sum', { amount: money(add(picked.map((x) => x.total!))) })}</p>}
        <div className="actions"><button className="primary" disabled={a.busy || picked.length === 0} onClick={() => void go()}>{picked.length === 1 ? t('rep.goOne') : t('rep.go', { n: picked.length })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </>)}
    </>)}
  </div></Sheet>);
}

interface SeriesItem { id: string; confirmationNo: string; status: string; arrival: string; departure: string; total: Amount; current: boolean }
/** On a booking that was repeated, or is a repeat: all the stays of the series, and a way to cancel the ones still to come. */
export function SeriesBlock({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t, locale } = useT(); const pid = usePid(); const { can } = useAuth(); const [cancelling, setCancelling] = useState(false);
  const list = useLive<{ items: SeriesItem[] }>(r.seriesId ? `/v1/properties/${pid}/reservations/${r.id}/series?v=${r.version}` : null, 60_000);
  const items = list.data?.items ?? []; if (items.length < 2) return null;
  const coming = items.filter((x) => x.status === 'CONFIRMED' || x.status === 'OPTION');
  return (<section className="block" aria-labelledby="h-series"><h2 id="h-series">{t('rep.series')}</h2><p className="muted small">{t('rep.seriesText')}</p>
    <ul className="plain stack">{items.map((x) => <li key={x.id} className="row between wrap"><span>{x.current ? <strong dir="ltr">{x.confirmationNo}</strong> : <Link to={`/reservations/${x.id}`} dir="ltr">{x.confirmationNo}</Link>}{x.current && ` (${t('rep.this')})`} · {weekday(x.arrival, locale)} {shortDate(x.arrival, locale)} → {shortDate(x.departure, locale)}</span><span>{money(x.total)} <ResStatus status={x.status as never} /></span></li>)}</ul>
    {can('reservation.cancel') && coming.length > 0 && <div className="actions"><button onClick={() => setCancelling(true)}>{t('rep.cancelOpen')}</button></div>}
    {cancelling && <CancelSeries r={r} coming={coming} onClose={() => setCancelling(false)} onDone={() => { list.reload(); onChanged(); }} />}
  </section>);
}
function CancelSeries({ r, coming, onClose, onDone }: { r: ReservationDetail; coming: SeriesItem[]; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const pid = usePid(); const a = useAction(); const why = useWhy('rep.w'); const [all] = useState(coming); const [off, setOff] = useState<Record<string, boolean>>({}); const [code, setCode] = useState<ReasonCode | ''>(''); const [note, setNote] = useState('');
  const [res, setRes] = useState<{ done: number; failed: number; results: Array<{ reservationId: string; confirmationNo: string | null; ok: boolean; code?: string; message?: string }> } | null>(null);
  const ids = all.filter((x) => !off[x.id]).map((x) => x.id);
  const go = async () => { const x = await a.run(() => api<NonNullable<typeof res>>('POST', `/v1/properties/${pid}/reservations/${r.id}/series/cancel`, { reservationIds: ids, code, reason: note.trim() || REASON_NOTE[code as ReasonCode] })); if (x) { setRes(x); onDone(); } };
  return (<Sheet title={t('rep.cancelTitle')} onClose={onClose}><div className="stack">{res ? (<>
    <p role="status"><strong>{t('rep.cancelDone', { done: res.done, failed: res.failed })}</strong></p>
    {res.failed > 0 && <ul className="plain small">{res.results.filter((x) => !x.ok).map((x) => <li key={x.reservationId}><span dir="ltr">{x.confirmationNo}</span>: {why(x.code, x.message)}</li>)}</ul>}
    <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
  </>) : (<>
    <ul className="plain stack">{all.map((x) => <li key={x.id}><label className="check"><input type="checkbox" checked={!off[x.id]} onChange={(e) => setOff({ ...off, [x.id]: !e.target.checked })} /> <span><span dir="ltr">{x.confirmationNo}</span> · {weekday(x.arrival, locale)} {shortDate(x.arrival, locale)}{x.current && ` (${t('rep.this')})`}</span></label></li>)}</ul>
    <label>{t('cr.reason')}<select value={code} onChange={(e) => setCode(e.target.value as ReasonCode | '')}><option value="">—</option>{CANCEL_REASONS.map((c) => <option key={c} value={c}>{t(`cr.${c}` as Key)}</option>)}</select></label>
    <label>{t('common.note')}{code !== 'OTHER' && ` (${t('common.optional')})`}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
    <p className="muted small">{t('rep.cancelText')}</p>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="danger" disabled={a.busy || !ids.length || !code || (code === 'OTHER' && note.trim().length < 3)} onClick={() => void go()}>{t('rep.cancelGo', { n: ids.length })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
  </>)}</div></Sheet>);
}

// ───────────── check-out by itself ─────────────
interface Out { reservationId: string; confirmationNo: string; guest: string; rooms: string | null }
interface Auto { active: boolean; time: string; checkOutTime: string; setBy: string | null; setAt: string | null; today: null | { phase: 'BEFORE' | 'AFTER' | 'TOMORROW'; out: Out[]; toDesk: Array<Out & { reason: string; message: string | null }>; waiting: Array<Out & { kept: boolean }> } }

/** Above today's departures: whether guests are checked out by themselves, what it did today and what it left to the desk. Shown while it is off only to whoever may switch it on. */
export function AutoCheckOutCard() {
  const { t } = useT(); const { property, can } = useAuth(); const why = useWhy('aco.w'); const [open, setOpen] = useState(false); const url = `/v1/properties/${property!.id}/auto-check-out`;
  const s = useLive<Auto>(url, 60_000); const v = s.data; const mine = can('property.guest_info'); if (!v || (!v.active && !mine)) return null;
  const who = (x: Out) => <><strong>{t('aco.room', { n: x.rooms ?? '—' })}</strong> · <Link to={`/reservations/${x.reservationId}`}>{x.guest}</Link></>;
  const d = v.today; const kept = d?.waiting.filter((x) => x.kept) ?? [];
  return (<div className="card stack" role="group" aria-label={t('aco.title')}>
    <div className="row between wrap"><span><strong>{t('aco.title')}</strong> <Badge tone={v.active ? 'clean' : 'neutral'}>{t(v.active ? 'nra.isOn' : 'nra.isOff')}</Badge></span>{mine && <button className="small" onClick={() => setOpen(true)}>{t(v.active ? 'aco.change' : 'aco.setup')}</button>}</div>
    <p className="small">{v.active ? t(d?.phase === 'TOMORROW' ? 'aco.tomorrow' : 'aco.on', { time: v.time }) : t('aco.off')}</p>
    {!!d?.toDesk.length && <div><p className="small"><StatusBadge tone="warn" icon="alert">{t('aco.toDesk')}</StatusBadge></p><ul className="plain small">{d.toDesk.map((x) => <li key={x.reservationId}>{who(x)}: {why(x.reason, x.message)}</li>)}</ul></div>}
    {!!d?.out.length && <div><p className="small">{t('aco.out')}</p><ul className="plain small">{d.out.map((x) => <li key={x.reservationId}>{who(x)}</li>)}</ul></div>}
    {kept.length > 0 && <ul className="plain small">{kept.map((x) => <li key={x.reservationId}>{who(x)}: {t('aco.kept')}</li>)}</ul>}
    {open && <AutoSheet v={v} url={url} onClose={() => setOpen(false)} onDone={() => s.reload()} />}
  </div>);
}
function AutoSheet({ v, url, onClose, onDone }: { v: Auto; url: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const a = useAction(); const [active, setActive] = useState(true); const [time, setTime] = useState(v.time);
  const go = async () => { if (await a.run(() => api('PUT', url, { active, time }))) { onDone(); onClose(); } };
  return (<Sheet title={t('aco.title')} onClose={onClose}>
    <p>{t('aco.intro')}</p>
    <label className="check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> {t('aco.active')}</label>
    {active && <><label>{t('aco.time')}<input type="time" value={time} min={v.checkOutTime} onChange={(e) => setTime(e.target.value)} dir="ltr" /></label><p className="muted small">{t('aco.timeHelp', { time: v.checkOutTime })}</p></>}
    {v.setBy && <p className="muted small">{t('aco.setBy', { name: v.setBy })}</p>}
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="primary" disabled={a.busy || !time} onClick={() => void go()}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
  </Sheet>);
}

/** On a booking in the house, where the branch checks guests out by itself: the desk keeps this one (a guest who agreed to leave later). */
export function KeepFromAuto({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const a = useAction(); const here = r.lines.some((l) => l.status === 'CHECKED_IN');
  const s = useLive<Auto>(here ? `/v1/properties/${property!.id}/auto-check-out` : null, 300_000);
  if (!here || !s.data?.active) return null;
  return (<section className="block" aria-labelledby="h-auto"><h2 id="h-auto">{t('aco.title')}</h2>
    <label className="check"><input type="checkbox" checked={!!r.noAutoCheckOut} disabled={a.busy || !can('frontdesk.check_out')} onChange={async (e) => { const keep = e.target.checked; if (await a.run(() => api('PUT', `/v1/properties/${property!.id}/reservations/${r.id}/auto-check-out`, { keep }))) onChanged(); }} /> {t('aco.keep')}</label>
    {!r.noAutoCheckOut && <p className="muted small">{t('aco.keepHint', { time: s.data.time })}</p>}<ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
  </section>);
}

/** The button under the stay in the booking's side column. */
export function RepeatButton({ r, onDone }: { r: ReservationDetail; onDone: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const [open, setOpen] = useState(false);
  if (!can('reservation.create') || r.group || r.lines.some((l) => l.dayUse) || !r.lines.some((l) => !['CANCELLED', 'NO_SHOW', 'EXPIRED'].includes(l.status))) return null;
  return (<><p><button className="small" onClick={() => setOpen(true)}><Icon name="calendar" size={14} /> {t('rep.open')}</button></p>{open && <RepeatSheet r={r} onClose={() => setOpen(false)} onDone={onDone} />}</>);
}
