import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, ApiError } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { addDays, isNegative, isZero, money, nightsBetween } from '../../lib/format.js';
import { GIcon, type GuestIcon } from './icons.js';
import { comma, dayMonth, Dialog, errText, Section, Stepper, Tag, useOwn } from './kit.js';
import { srcSet } from './Media.js';
import { M } from './Payments.js';
import { useRoomName } from './Rooms.js';
import type { Amt, Ask, ChangeKind, Figures, Page, Req } from './types.js';

const REASONS = ['PLANS_CHANGED', 'TRAVEL_DISRUPTION', 'ILLNESS_EMERGENCY', 'FOUND_ELSEWHERE', 'DUPLICATE', 'OTHER'] as const;
const TITLE: Record<ChangeKind | 'LONGER', Key> = { CHANGE_DATES: 'gk.c.dates', LONGER: 'gk.c.longer', ADD_ROOM: 'gk.c.add', REMOVE_ROOM: 'gk.c.remove', CANCEL_BOOKING: 'gk.c.cancel' };
const positive = (a: Amt): Amt => ({ ...a, amount: a.amount.replace('-', '') });
export const openChange = (page: Page): Req | undefined => page.requests.find((q) => q.change && (q.status === 'NEW' || q.status === 'ACKNOWLEDGED'));

/** What a change asks for, in one line: "18 Jan – 21 Jan, Room 2". */
export function useAskText(page: Page) {
  const { t, locale } = useT(); const room = useRoomName(page.rooms);
  return (ask: Ask): string => ask.kind === 'CHANGE_DATES' ? `${dayMonth(ask.arrival, locale)} – ${dayMonth(ask.departure, locale)}${ask.roomIds && ask.roomIds.length < page.rooms.length ? `${comma(locale)}${ask.roomIds.map(room).join(comma(locale))}` : ''}`
    : ask.kind === 'REMOVE_ROOM' ? room(ask.roomId) : ask.kind === 'ADD_ROOM' ? [t(ask.adults === 1 ? 'gk.adult1' : 'gk.adults', { n: ask.adults }), ask.children ? t(ask.children === 1 ? 'gk.child1' : 'gk.children', { n: ask.children }) : null].filter(Boolean).join(comma(locale)) : t(`gk.cr.${ask.reason}` as Key);
}

/** "Change my booking": other dates, one more room, one fewer, or cancelling. Each shows its price before anything is sent; the front desk then confirms it. */
export function ChangeSection({ page, token, reload }: { page: Page; token: string; reload: () => void }) {
  const { t } = useT(); const [open, setOpen] = useState<ChangeKind | null>(null); const [sent, setSent] = useState(false); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const can = page.change; const waiting = openChange(page); const past = page.requests.filter((q) => q.change && q !== waiting); const askText = useAskText(page);
  const actions = ([['CHANGE_DATES', 'calendar', can.stayLonger ? 'gk.c.longer' : 'gk.c.dates', can.dates || can.stayLonger], ['ADD_ROOM', 'doorPlus', 'gk.c.add', can.addRoom], ['REMOVE_ROOM', 'doorMinus', 'gk.c.remove', can.removeRoom], ['CANCEL_BOOKING', 'calendarX', 'gk.c.cancel', can.cancel]] as Array<[ChangeKind, GuestIcon, Key, boolean]>).filter(([, , , ok]) => ok);
  if (!actions.length && !waiting && !past.length && (can.blocked === 'CLOSED' || !can.blocked)) return null;
  const takeBack = async () => { setBusy(true); setErr(null); try { await api('POST', `/v1/guest/booking/${token}/changes/${waiting!.id}/withdraw`); setSent(false); reload(); } catch (e) { setErr(errText(t, e)); reload(); } finally { setBusy(false); } };
  return (
    <Section id="bk-change" icon="calendar" title={t('gk.change')} lead={actions.length && !waiting ? t('gk.changeLead') : undefined} className="bk-changes" noprint={!waiting && !past.length}>
      {waiting && (
        <div className="bk-waiting" role="status">
          <div className="bk-payhead"><strong>{t(`gk.k.${waiting.kind}` as Key)}</strong><Tag tone="warn">{t(waiting.status === 'ACKNOWLEDGED' ? 'gp.s.ACKNOWLEDGED' : 'gk.waiting')}</Tag></div>
          <p>{askText(waiting.change!.ask)}</p>
          <FiguresTable f={waiting.change!.shown} kind={waiting.kind as ChangeKind} checking={page.payments?.checking} />
          <p className="muted small">{t(sent ? 'gk.sentNote' : 'gk.waitingNote')}</p>
          {err && <p className="warnbox" role="alert">{err}</p>}
          <button type="button" className="noprint" disabled={busy} onClick={() => void takeBack()}><GIcon name="back" size={20} />{t('gk.takeBack')}</button>
        </div>)}
      {!waiting && actions.length > 0 && <div className="bk-actions noprint">{actions.map(([k, icon, label]) => <button key={k} type="button" data-change={k} className={k === 'CANCEL_BOOKING' ? 'cancel' : ''} onClick={() => setOpen(k)}><span className="bk-ic"><GIcon name={icon} /></span><span><strong>{t(label)}</strong><small>{t(`${label}.h` as Key)}</small></span></button>)}</div>}
      {can.blocked && can.blocked !== 'CLOSED' && <p className="bk-hint"><GIcon name="ask" size={20} /><span>{t(`gk.blocked.${can.blocked}` as Key)}</span></p>}
      {past.length > 0 && <ul className="bk-past">{past.map((q) => <li key={q.id} className="gb-reqrow"><div className="bk-payhead"><strong>{t(`gk.k.${q.kind}` as Key)}</strong><Tag tone={q.status === 'DONE' ? 'ok' : q.status === 'DECLINED' ? 'bad' : 'plain'}>{t(q.status === 'DONE' ? 'gk.changed' : `gp.s.${q.status}` as Key)}</Tag></div><small className="muted">{askText(q.change!.ask)}</small>{q.staffNote && <p>{q.staffNote}</p>}</li>)}</ul>}
      {open && <ChangeDialog kind={open} page={page} token={token} onClose={() => setOpen(null)} onSent={() => { setOpen(null); setSent(true); reload(); }} />}
    </Section>
  );
}

/** Now and after, side by side: dates, nights, rooms, the total and what is left to pay. */
export function FiguresTable({ f, kind, checking }: { f: Figures; kind: ChangeKind; checking?: Amt | null }) {
  const { t, locale } = useT(); const { before: a, after: b } = f; const soon = checking && !isZero(checking) ? checking : null;
  // a slip the hotel is still checking counts here too, so this agrees with the balance on the page
  const left: Amt = soon && !isNegative(b.balance) ? { ...b.balance, amount: Math.max(0, Number(b.balance.amount) - Number(soon.amount)).toFixed(2) } : b.balance; const dates = (s: Figures['before']) => (s.arrival && s.departure ? `${dayMonth(s.arrival, locale)} – ${dayMonth(s.departure, locale)}` : '–');
  if (kind === 'CANCEL_BOOKING') return (
    <dl className="bk-dl bk-figures"><div><dt>{t('gk.cancelFee')}</dt><dd>{f.fee ? <M a={f.fee} /> : t('gk.free')}</dd></div><div><dt>{t('gp.paid')}</dt><dd><M a={a.paid} /></dd></div>
      <div className="total"><dt>{f.refund ? t('gk.toRefund') : t('gp.balance')}</dt><dd><M a={f.refund ?? b.balance} /></dd></div>{soon && <p className="small">{t('gk.checkingCancel', { amount: money(soon) })}</p>}</dl>);
  const rows: Array<[string, ReactNode, ReactNode, boolean]> = [
    [t('gk.dates'), dates(a), dates(b), a.arrival !== b.arrival || a.departure !== b.departure], [t('gk.nights'), a.nights, b.nights, a.nights !== b.nights], [t('gk.rooms'), a.rooms, b.rooms, a.rooms !== b.rooms],
    [t('gp.total'), <M key="a" a={a.total} />, <M key="b" a={b.total} />, a.total.amount !== b.total.amount]];
  return (
    <div className="bk-figures">
      <table className="bk-compare"><thead><tr><td /><th scope="col">{t('gk.now')}</th><th scope="col">{t('gk.after')}</th></tr></thead>
        <tbody>{rows.filter((r) => r[3] || r[0] === t('gp.total')).map(([k, x, y, moved]) => <tr key={k} className={moved ? 'moved' : ''}><th scope="row">{k}</th><td>{x}</td><td>{y}</td></tr>)}</tbody></table>
      <p className="bk-diff"><span>{isZero(f.difference) ? t('gk.samePrice') : isNegative(f.difference) ? t('gk.less') : t('gk.moreToPay')}</span>{!isZero(f.difference) && <strong><M a={positive(f.difference)} /></strong>}</p>
      <p className="bk-diff total"><span>{f.refund ? t('gk.toRefund') : t('gk.leftAfter')}</span><strong><M a={f.refund ?? left} /></strong></p>
      {soon && !f.refund && <p className="small muted">{t('gk.countsChecking', { amount: money(soon) })}</p>}
      {f.fee && <p className="small">{t('gk.withFee', { amount: money(f.fee) })}</p>}
      {f.anotherRoom && <p className="bk-note warn"><GIcon name="swap" /><span>{t('gk.anotherRoom')}</span></p>}
    </div>
  );
}

interface AddItem { id: string; name: string; description: string | null; bedConfig: string | null; maxOccupancy: number; photo: string | null; total: Amt }
/** Picks what to change, shows what it does to the price, and sends it. If the price moved in between, the new one is shown before anything goes. */
function ChangeDialog({ kind, page, token, onClose, onSent }: { kind: ChangeKind; page: Page; token: string; onClose: () => void; onSent: () => void }) {
  const { t, locale } = useT(); const own = useOwn(); const base = `/v1/guest/booking/${token}/changes`; const longer = page.change.stayLonger; const live = page.rooms.filter((r) => ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(r.status)); const room = useRoomName(page.rooms);
  const [arrival, setArrival] = useState(page.booking.arrival ?? ''); const [departure, setDeparture] = useState(page.booking.departure ?? ''); const [ids, setIds] = useState<string[]>(live.map((r) => r.id));
  const [adults, setAdults] = useState(2); const [children, setChildren] = useState(0); const [choices, setChoices] = useState<AddItem[] | null>(null); const [typeId, setTypeId] = useState<string | null>(null);
  const [roomId, setRoomId] = useState<string | null>(null); const [reason, setReason] = useState<string>('');
  const [f, setF] = useState<Figures | null>(null); const [moved, setMoved] = useState(false); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);

  const ask = useMemo<Ask | null>(() => {
    if (kind === 'CHANGE_DATES') return arrival && departure && departure > arrival && ids.length && (arrival !== page.booking.arrival || departure !== page.booking.departure || ids.length < live.length) ? { kind, arrival, departure, ...(ids.length < live.length ? { roomIds: ids } : {}) } : null;
    if (kind === 'ADD_ROOM') return typeId ? { kind, roomTypeId: typeId, adults, children } : null;
    if (kind === 'REMOVE_ROOM') return roomId ? { kind, roomId } : null;
    return { kind, reason: reason || 'PLANS_CHANGED' };
  }, [kind, arrival, departure, ids, typeId, adults, children, roomId, reason, page.booking.arrival, page.booking.departure, live.length]);
  const look = useCallback(async (a: Ask) => { setBusy(true); setErr(null); setMoved(false); setF(null); try { setF(await api<Figures>('POST', `${base}/preview`, { change: a })); } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); } }, [base, t]);
  // cancelling has nothing to pick first: say what it costs straight away. The reason does not change the price.
  useEffect(() => { if (kind === 'CANCEL_BOOKING') void look({ kind, reason: 'PLANS_CHANGED' }); }, [kind, look]);
  const find = async () => { setBusy(true); setErr(null); setChoices(null); setTypeId(null); setF(null); try { setChoices((await api<{ items: AddItem[] }>('GET', `${base}/rooms?adults=${adults}&children=${children}`)).items); } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); } };
  const send = async () => {
    if (!ask || !f) return; setBusy(true); setErr(null);
    try { await api('POST', base, { change: ask, ...(note.trim() ? { note: note.trim() } : {}), seen: { total: f.after.total.amount, fee: f.fee?.amount ?? null } }); onSent(); }
    catch (e) { if (e instanceof ApiError && e.code === 'PRICE_CHANGED' && e.body.figures) { setF(e.body.figures as Figures); setMoved(true); } else setErr(errText(t, e)); }
    finally { setBusy(false); }
  };
  const reset = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A) => { fn(...a); setF(null); setErr(null); };       // a different choice needs its own price
  const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 10); const cancel = kind === 'CANCEL_BOOKING';
  const nights = arrival && departure && departure > arrival ? nightsBetween(arrival, departure) : 0;
  return (
    <Dialog title={t(TITLE[kind === 'CHANGE_DATES' && longer ? 'LONGER' : kind])} onClose={onClose} wide={kind === 'ADD_ROOM'}>
      <div className="bk-form">
        {kind === 'CHANGE_DATES' && <>
          <div className="grid2">
            {!longer && <label>{t('gp.checkIn')}<input type="date" dir="ltr" value={arrival} min={today} onChange={(e) => { const v = e.target.value; reset(setArrival)(v); if (v && departure <= v) setDeparture(addDays(v, 1)); }} /></label>}
            <label>{t(longer ? 'gk.newCheckOut' : 'gp.checkOut')}<input type="date" dir="ltr" value={departure} min={addDays(longer ? page.booking.departure! : arrival || today, 1)} onChange={(e) => reset(setDeparture)(e.target.value)} /></label>
          </div>
          {nights > 0 && <p className="bk-hint"><GIcon name="moon" size={18} />{t(nights === 1 ? 'gk.night1' : 'gk.nightsN', { n: nights })}</p>}
          {live.length > 1 && <fieldset className="bk-choose"><legend>{t('gk.whichRooms')}</legend>{live.map((r) => <label key={r.id} className="check"><input type="checkbox" checked={ids.includes(r.id)} onChange={(e) => reset(setIds)(e.target.checked ? live.map((x) => x.id).filter((x) => x === r.id || ids.includes(x)) : ids.filter((x) => x !== r.id))} /> {room(r.id)}</label>)}</fieldset>}
        </>}
        {kind === 'ADD_ROOM' && <>
          <p className="muted">{t('gk.addFor', { from: dayMonth(page.booking.arrival!, locale), to: dayMonth(page.booking.departure!, locale) })}</p>
          <div className="bk-steppers"><Stepper label={t('gk.adultsL')} value={adults} min={1} max={10} onChange={(n) => { setAdults(n); setChoices(null); setTypeId(null); setF(null); }} /><Stepper label={t('gk.childrenL')} value={children} min={0} max={10} onChange={(n) => { setChildren(n); setChoices(null); setTypeId(null); setF(null); }} /></div>
          {!choices && <button type="button" className="primary" disabled={busy} onClick={() => void find()}>{busy ? t('common.loading') : t('gk.findRooms')}</button>}
          {choices?.length === 0 && <p className="bk-note warn"><GIcon name="ask" /><span>{t('gk.noRooms')}</span></p>}
          {!!choices?.length && <ul className="bk-offers">{choices.map((c) => (
            <li key={c.id}><button type="button" aria-pressed={typeId === c.id} onClick={() => { setTypeId(c.id); void look({ kind: 'ADD_ROOM', roomTypeId: c.id, adults, children }); }}>
              {c.photo ? <img src={`${c.photo}?w=480`} srcSet={srcSet(c.photo)} sizes="140px" alt="" loading="lazy" /> : <span className="bk-ic"><GIcon name="bed" /></span>}
              <span><strong><bdi>{own(c.name)}</bdi></strong><small>{c.bedConfig && <><bdi>{own(c.bedConfig)}</bdi>{comma(locale)}</>}{t('gp.sleeps', { n: c.maxOccupancy })}</small><b><M a={c.total} /></b></span></button></li>))}</ul>}
        </>}
        {kind === 'REMOVE_ROOM' && <fieldset className="bk-choose"><legend>{t('gk.whichRemove')}</legend>{live.map((r) => <label key={r.id} className="check"><input type="radio" name="bk-remove" checked={roomId === r.id} onChange={() => { setRoomId(r.id); void look({ kind: 'REMOVE_ROOM', roomId: r.id }); }} /> {room(r.id)}</label>)}</fieldset>}
        {cancel && <label>{t('gk.whyCancel')}<select value={reason} onChange={(e) => setReason(e.target.value)}><option value="">{t('gp.pre.choose')}</option>{REASONS.map((r) => <option key={r} value={r}>{t(`gk.cr.${r}` as Key)}</option>)}</select></label>}

        {kind === 'CHANGE_DATES' && !f && <button type="button" className="primary" disabled={!ask || busy} onClick={() => ask && void look(ask)}>{busy ? t('common.loading') : t('gk.seePrice')}</button>}
        {busy && !f && kind !== 'CHANGE_DATES' && <p className="muted" role="status">{t('gk.working')}</p>}
        {moved && <p className="bk-note warn" role="alert"><GIcon name="ask" /><span>{t('gk.err.PRICE_CHANGED')}</span></p>}
        {err && <p className="warnbox" role="alert">{err}</p>}
        {f && <>
          <FiguresTable f={f} kind={kind} checking={page.payments?.checking} />
          <label>{t('gk.noteToHotel')}<textarea rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></label>
          <p className="muted small">{t(cancel ? 'gk.confirmCancelNote' : 'gk.confirmNote')}</p>
          <div className="actions"><button type="button" className={cancel ? 'danger' : 'primary'} disabled={busy || !ask || (cancel && !reason)} onClick={() => void send()}>{busy ? t('common.loading') : t(cancel ? 'gk.sendCancel' : 'gk.sendChange')}</button><button type="button" onClick={onClose}>{t(cancel ? 'gk.keep' : 'common.cancel')}</button></div>
        </>}
      </div>
    </Dialog>
  );
}
