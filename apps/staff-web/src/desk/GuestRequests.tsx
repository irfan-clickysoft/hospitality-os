import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { clock12 } from '../lib/confirmation.js';
import { isNegative, isZero, money, shortDate } from '../lib/format.js';
import type { Amt, Ask, ChangeKind, Figures } from '../pages/guest/types.js';
import { useAuth, useLive } from '../state.js';
import { Banner, InlineConfirm, StatusBadge } from '../ui/ds.js';
import { Empty, ErrorLine } from '../ui/kit.js';
import { Link, useRoute } from '../shell/router.js';
import { PaymentSlips } from './Documents.js';

interface Item { id: string; reservationId: string; confirmationNo: string; guestName: string; kind: string; neededOn: string | null; neededTime: string | null; flightNo: string | null; passengers: number | null; note: string | null; status: string; staffNote: string | null; createdAt: string; bookingStatus?: string; /** false once it can no longer matter: the booking was cancelled, or its moment has passed */ needed?: boolean; change?: Change | null }
/** What a guest asked to change on their booking, with the price their page showed them. */
interface Change { ask: Ask; shown: Figures; applied?: Figures; askedAt: string; roomType: string | null; rooms: Array<{ no: number; type: string; number: string | null }> }
interface Applied { reservationId: string; confirmationNo: string; kind: string; refund: Amt | null }

/** What guests have asked for from their booking page: airport transfers, ground floor, wheelchair access and so on. Each one is answered here and the guest sees the answer. */
export function GuestRequests() {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const [all, setAll] = useState(false); const [applied, setApplied] = useState<Applied | null>(null); const want = useRoute().query.get('id');
  const list = useLive<{ items: Item[] }>(`${base}/guest-requests?status=${all ? 'ALL' : 'OPEN'}`, 20_000);
  const items = [...(list.data?.items ?? [])].sort((x, y) => Number(y.id === want) - Number(x.id === want));       // the one an alert led to comes first
  return (
    <div className="stack">
      <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t('gr.showAll')}</label>
      {applied && <Banner level="INFO" title={t(`gr.did.${applied.kind}` as Key, { no: applied.confirmationNo })} action={<Link to={`/reservations/${applied.reservationId}${applied.refund ? '?tab=bill' : ''}`}>{t(applied.refund ? 'gr.openBill' : 'gr.openBooking')}</Link>}>{applied.refund ? t('gr.refundNext', { amount: money(applied.refund) }) : t('gr.told')}</Banner>}
      {list.data && items.length === 0 && <Empty text={t('gr.none')} />}
      <ul className="plain">{items.map((q) => <Row key={q.id} q={q} base={base} canAnswer={can('reservation.modify') && (!q.change || (q.kind !== 'CANCEL_BOOKING' && q.kind !== 'REMOVE_ROOM') || can('reservation.cancel'))} onDone={list.reload} onApplied={(x) => { setApplied(x); list.reload(); }} here={q.id === want} locale={locale} />)}</ul>
      <PaymentSlips />
    </div>
  );

}

function Row({ q, base: b, canAnswer, onDone, onApplied, here, locale: loc }: { q: Item; base: string; canAnswer: boolean; onDone: () => void; onApplied: (x: Applied) => void; here: boolean; locale: Locale }) {
  const { t } = useT(); const [note, setNote] = useState(q.staffNote ?? ''); const { busy, problem, run } = useAction(); const el = useRef<HTMLLIElement>(null); const c = q.change ?? null;
  useEffect(() => { if (here) el.current?.scrollIntoView({ block: 'center' }); }, [here]);
  const act = async (status: 'ACKNOWLEDGED' | 'DONE' | 'DECLINED') => { if (await run(() => api('PATCH', `${b}/guest-requests/${q.id}`, { status, ...(note.trim() ? { staffNote: note.trim() } : {}) }))) onDone(); };
  const over = q.needed === false && (q.status === 'NEW' || q.status === 'ACKNOWLEDGED');
  const tone = over ? 'neutral' : q.status === 'DONE' ? 'ok' : q.status === 'DECLINED' ? 'danger' : q.status === 'NEW' ? 'warn' : 'info';
  return (
    <li className="card inner stack" ref={el}>
      <div className="row between"><strong>{t(`${c ? 'gk' : 'gp'}.k.${q.kind}` as Key)}</strong><StatusBadge tone={tone} icon={tone === 'ok' ? 'check' : 'alert'}>{over ? t('gr.over') : t(`gr.s.${q.status}` as Key)}</StatusBadge></div>
      <p className="small"><Link to={`/reservations/${q.reservationId}`}>{q.confirmationNo}</Link> · {q.guestName}{over && q.bookingStatus ? ` · ${t(`rs.${q.bookingStatus}` as Key)}` : ''}</p>
      {(q.neededOn || q.flightNo || q.passengers) && <p className="small">{[q.neededOn && shortDate(q.neededOn, loc), q.neededTime && clock12(q.neededTime), q.flightNo, q.passengers && t('gp.guests', { n: q.passengers })].filter(Boolean).join(' · ')}</p>}
      {c && <p>{changeText(t, loc, q.kind, c)}{q.note && <><br />{t('gr.guestSays')} <q>{q.note}</q></>}</p>}
      {!c && q.note && <p>{q.note}</p>}
      {c && <FiguresList f={c.applied ?? c.shown} kind={q.kind as ChangeKind} title={t(c.applied ? 'gr.made' : 'gr.shown')} />}
      {c ? (q.status === 'NEW' || q.status === 'ACKNOWLEDGED' ? <Answer q={q} c={c} base={b} canAnswer={canAnswer} note={note} setNote={setNote} onDone={onDone} onApplied={onApplied} act={act} busy={busy} problem={problem} /> : q.staffNote && <p className="small muted">{t('gr.replied', { note: q.staffNote })}</p>) : canAnswer && (<>
        <label>{t('gr.reply')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder={t('gr.replyEx')} /></label>
        <div className="actions">
          {q.status === 'NEW' && <button disabled={busy} onClick={() => void act('ACKNOWLEDGED')}>{t('gr.seen')}</button>}
          {q.status !== 'DONE' && <button className="primary" disabled={busy} onClick={() => void act('DONE')}>{t('gr.done')}</button>}
          {q.status !== 'DECLINED' && <button disabled={busy} onClick={() => void act('DECLINED')}>{t('gr.decline')}</button>}
        </div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
      </>)}
    </li>
  );
}

type T = ReturnType<typeof useT>['t'];
/** What the guest wants, in the words the front desk uses: which dates, which room. */
function changeText(t: T, loc: Locale, kind: string, c: Change): string {
  const rooms = c.rooms.map((r) => `${t('gk.roomN', { n: r.no })} (${[r.type, r.number].filter(Boolean).join(', ')})`).join(', '); const a = c.ask;
  if (a.kind === 'CHANGE_DATES') return `${t('gr.toDates', { from: shortDate(a.arrival, loc), to: shortDate(a.departure, loc) })}${rooms ? `, ${rooms}` : ''}`;
  if (a.kind === 'ADD_ROOM') return [c.roomType, t(a.adults === 1 ? 'gk.adult1' : 'gk.adults', { n: a.adults }), a.children ? t(a.children === 1 ? 'gk.child1' : 'gk.children', { n: a.children }) : null].filter(Boolean).join(', ');
  if (a.kind === 'REMOVE_ROOM') return rooms || t(`gk.k.${kind}` as Key);
  return t('gr.because', { why: t(`gk.cr.${a.reason}` as Key) });
}

/** Now and after, as the guest's page showed them: only what moves, and the money. */
function FiguresList({ f, kind, title }: { f: Figures; kind: ChangeKind; title: string }) {
  const { t, locale } = useT(); const dates = (s: Figures['before']) => (s.arrival && s.departure ? `${shortDate(s.arrival, locale)} – ${shortDate(s.departure, locale)}` : '–');
  const { before: a, after: z } = f; const gone = kind === 'CANCEL_BOOKING'; const none = { ...z.balance, amount: '0' }; const owed = (x: Amt) => money(isNegative(x) ? none : x);
  const rows: Array<[string, ReactNode, ReactNode]> = [];
  if (a.arrival !== z.arrival || a.departure !== z.departure) rows.push([t('gk.dates'), dates(a), dates(z)]);
  if (a.nights !== z.nights) rows.push([t('gk.nights'), a.nights, z.nights]);
  if (a.rooms !== z.rooms) rows.push([t('gk.rooms'), a.rooms, z.rooms]);
  rows.push([t('gp.total'), money(a.total), money(z.total)], [t('gp.paid'), money(a.paid), money(z.paid)]);
  if (f.fee) rows.push([t('gk.cancelFee'), '', money(f.fee)]);
  rows.push(f.refund ? [t('gr.back'), '', money(f.refund)] : [t('gr.left'), owed(a.balance), owed(z.balance)]);
  const one: Array<[string, string]> = [[t('gk.cancelFee'), f.fee ? money(f.fee) : t('gk.free')], [t('gp.paid'), money(a.paid)], [t(f.refund ? 'gr.back' : 'gr.left'), f.refund ? money(f.refund) : owed(z.balance)]];     // a cancelled booking has no "after" worth a column
  return (<div className="tablewrap"><table className="nighttable small"><caption style={{ textAlign: 'start' }}>{title}</caption>
    {!gone && <thead><tr><td /><th scope="col">{t('gk.now')}</th><th scope="col">{t('gk.after')}</th></tr></thead>}
    <tbody>{gone ? one.map(([k, v]) => <tr key={k}><th scope="row">{k}</th><td><strong>{v}</strong></td></tr>) : rows.map(([k, x, y]) => <tr key={k}><th scope="row">{k}</th><td>{x}</td><td><strong>{y}</strong></td></tr>)}</tbody></table>
    {f.anotherRoom && <p className="warnbox small">{t('gr.anotherRoom')}</p>}</div>);
}

/** The front desk's answer to a change: one press makes it on the booking; declining needs a word of explanation, because the guest reads it. */
function Answer({ q, c, base: b, canAnswer, note, setNote, onDone, onApplied, act, busy: b1, problem: p1 }: { q: Item; c: Change; base: string; canAnswer: boolean; note: string; setNote: (v: string) => void; onDone: () => void; onApplied: (x: Applied) => void; act: (s: 'ACKNOWLEDGED' | 'DECLINED') => Promise<void>; busy: boolean; problem: ReturnType<typeof useAction>['problem'] }) {
  const { t } = useT(); const { busy: b2, problem: p2, run, setProblem } = useAction(); const [now, setNow] = useState<Figures | null>(null); const [asked, setAsked] = useState(false); const input = useRef<HTMLInputElement>(null);
  const busy = b1 || b2; const problem = p2 ?? p1;
  const apply = async (acceptNewPrice: boolean) => {
    const out = await run(async () => {
      try { return await api<{ figures: Figures }>('POST', `${b}/guest-requests/${q.id}/apply`, { acceptNewPrice, ...(note.trim() ? { staffNote: note.trim() } : {}) }); }
      catch (e) { if (e instanceof ApiError && e.code === 'PRICE_CHANGED') { setNow(e.body.figures as Figures); return null; } throw e; }
    });
    if (out) onApplied({ reservationId: q.reservationId, confirmationNo: q.confirmationNo, kind: q.kind, refund: out.figures.refund });
    else if (out === undefined) onDone();
  };
  const decline = () => { if (!note.trim()) { setAsked(true); setProblem(null); input.current?.focus(); return; } void act('DECLINED'); };
  if (!canAnswer) return <p className="muted small">{t(q.kind === 'CANCEL_BOOKING' || q.kind === 'REMOVE_ROOM' ? 'gr.noCancel' : 'gi.readOnly')}</p>;
  const gone = q.kind === 'CANCEL_BOOKING' || q.kind === 'REMOVE_ROOM'; const label = t(`gr.do.${q.kind}` as Key);
  const was = c.shown, price = (f: Figures) => money(q.kind === 'CANCEL_BOOKING' ? f.fee ?? { ...f.after.total, amount: '0' } : f.after.total);
  return (<>
    {now && <div className="warnbox stack" role="alert"><strong>{t('gr.newPrice')}</strong><span>{t('gr.newPriceHelp', { was: price(was), now: price(now) })}</span></div>}
    {now && <FiguresList f={now} kind={q.kind as ChangeKind} title={t('gr.priceNow')} />}
    <label>{t('gr.reply')}<input ref={input} value={note} maxLength={300} aria-invalid={asked && !note.trim()} onChange={(e) => setNote(e.target.value)} /></label>
    {asked && !note.trim() && <p className="err small" role="alert">{t('gr.why')}</p>}
    <div className="actions">
      {now ? <button className="primary" disabled={busy} onClick={() => void apply(true)}>{t('gr.doNew')}</button>
        : gone ? <InlineConfirm trigger={label} consequence={t(`gr.sure.${q.kind}` as Key, { no: q.confirmationNo, room: c.rooms.map((r) => [t('gk.roomN', { n: r.no }), r.number].filter(Boolean).join(', ')).join(', ') })} confirmLabel={label} tone="danger" busy={busy} onConfirm={() => void apply(false)} />
          : <button className="primary" disabled={busy} onClick={() => void apply(false)}>{label}</button>}
      {q.status === 'NEW' && <button disabled={busy} onClick={() => void act('ACKNOWLEDGED')}>{t('gr.seen')}</button>}
      <button disabled={busy} onClick={decline}>{t('gr.decline')}</button>
    </div>
    <ErrorLine code={problem?.code} detail={problem?.detail} />
    {problem?.code === 'ROOM_WANTED' && <Link to={`/reservations/${q.reservationId}`}>{t('gr.openBooking')}</Link>}
  </>);
}
