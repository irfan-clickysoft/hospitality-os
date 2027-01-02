import { RegSign } from '../desk/RegExtras.js';
import { GuestKnown } from '../desk/GuestExtras.js';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BookingCurrency } from '../desk/Currencies.js';
import { api, ApiError, NetworkError } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { GuestMessagePicker } from '../desk/GuestMessage.js';
import { isNegative, isZero, money, shortDate, whatsappNumber } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive, useWork } from '../state.js';
import { ChargeSheet } from '../desk/ChargeSheet.js';
import { ComplianceNotes, type Hit } from '../desk/ComplianceBits.js';
import { InvoicePanel } from '../desk/Invoices.js';
import { AskOnlinePanel, DepositButtons, useOnline, type OnlineRequest } from '../desk/OnlineDeposit.js';
import { PaymentSheet } from '../desk/PaymentSheet.js';
import { CameAfterAllSheet, CancelSheet, FolioPanel, PaymentFixSheet, DiscountPostingSheet, WaiveFeeSheet, mayWaive } from '../desk/ReservationParts.js';
import { StayDiscountSheet } from '../desk/StayDiscount.js';
import { ExtendStaySheet } from '../desk/ExtendStay.js';
import { ChangeoverSheet, StayOnSheet } from '../desk/StayOn.js';
import { EditBookingSheet } from '../desk/EditBooking.js';
import { OtaReference } from '../desk/OtaReference.js';
import { AlertsBlock } from '../desk/Alerts.js';
import { FilesBlock, MessagesBlock, TracesBlock, WakeUpBlock } from '../desk/DeskServices.js';
import { CallsBlock, KeepFromAuto, RepeatButton, SeriesBlock } from '../desk/DeskExtras.js';
import { PreCheckinBlock } from '../desk/PreCheckinDesk.js';
import { AgentLine } from '../desk/AgentPicker.js';
import { CompanyLine } from '../desk/CompanyPicker.js';
import { segName, useSegments } from '../desk/Segments.js';
import { NewBooking } from '../desk/NewBooking.js';
import { UndoCheckOut } from '../desk/StayBatch.js';
import { TaxExemptions } from '../desk/TaxExemptions.js';
import { BillWindows, CreditBadge } from '../desk/BillWindows.js';
import { StayExtras } from '../desk/Extras.js';
import { StayOffers } from '../desk/Offers.js';
import { StayRoomChoice } from '../desk/RoomChoice.js';
import { StaySharing } from '../desk/Sharing.js';
import { MoveBranchSheet, mayMove, useOpenAt } from '../desk/Branches.js';
import type { Line, ReservationDetail } from '../desk/types.js';
import { Banner, ConfirmCard, InlineConfirm, ResStatus, RoomState, SaveState, Skeleton, StatusBadge, Tabs, type SaveStatus } from '../ui/ds.js';
import { MemberBadge } from '../desk/Loyalty.js';
import { Icon } from '../ui/icons.js';
import { ErrorLine } from '../ui/kit.js';
import { useInbox, useRegisterCommands } from '../shell/context.js';
import { Link, navigate, useRoute, useSetQuery } from '../shell/router.js';
import { CheckIn } from './CheckIn.js';
import { CheckOut } from './CheckOut.js';
import { MovePanel } from './MovePanel.js';
import type { Blocker } from './Today.js';
import { useStay, type Changed, type Stay } from './useStay.js';
import { bookingLink } from '../lib/booking-link.js';
import { arrivesNow, type HotelDay } from '../lib/hotel-day.js';

const minorOf = (a: { amount: string }) => Math.round(parseFloat(a.amount) * 100);
type Dialog = null | { kind: 'pay' | 'deposit' | 'charge' | 'void' | 'refund' | 'cancel' | 'noshow' | 'staydiscount' | 'extend' | 'stayon' | 'changeover' | 'edit' | 'pdiscount' | 'waive' | 'askonline' | 'cameback'; request?: OnlineRequest; paymentId?: string; postingId?: string; lineId?: string };

/** "Hira checked this guest in at 23:41" in words, for the conflict banner. */
export function ConflictBanner({ stay }: { stay: Stay }) {
  const { t, locale } = useT();
  if (!stay.changes.length) return null;
  const c: Changed = stay.changes[0]!;
  if (c.kind === 'money') return <Banner level="INFO" title={t('conflict.money')} action={<button onClick={stay.acknowledge}>{t('conflict.moneyOk')}</button>}>{t('conflict.moneyText', { amount: money(stay.r!.guarantee.depositPaid) })}</Banner>;
  const last = stay.r?.history[stay.r.history.length - 1];
  const when = last ? new Date(last.at).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit' }) : '';
  const what = c.kind === 'status' ? t('conflict.status', { status: t(`rs.${c.status}` as Key) }) : c.kind === 'room' ? t('conflict.room', { room: c.room ?? t('d.noRoom') }) : t('conflict.other');
  return <Banner level="BLOCKER" title={t('conflict.title')} action={<button className="primary" onClick={stay.acknowledge}>{t('conflict.review')}</button>}>{what}{when ? ` · ${t('conflict.at', { time: when })}` : ''}</Banner>;
}

/** A payment finance refused (a wrong screenshot, money not seen) stays in view on the booking until nothing more is needed, so it cannot be missed. The server decides when, for this and for the bell alike. */
function RejectedPayments({ stay, onPay }: { stay: Stay; onPay: () => void }) {
  const { t } = useT(); const { can, me, property } = useAuth(); const { busy, problem, run } = useAction(); const inbox = useInbox();
  const clear = async (id: string) => { if (await run(() => api('POST', `/v1/properties/${property!.id}/payments/${id}/rejection/clear`))) { stay.refresh(); inbox.reload(); } };
  const rej = (stay.folio.data?.payments ?? []).filter((p) => p.needsAction);
  if (rej.length === 0) return null;
  return <>{rej.map((p) => (
    <Banner key={p.id} level="BLOCKER" title={t('rj.title', { amount: money(p.amount) })} action={<div className="actions">
      {can('payment.take') && <button className="primary" onClick={onPay}>{t('rj.record')}</button>}
      {(can('payment.verify') || p.createdBy === me?.user.id) && <button disabled={busy} onClick={() => void clear(p.id)}>{t('rj.clear')}</button>}
    </div>}>{t('rj.text', { reason: p.note ?? '—' })}</Banner>))}<ErrorLine code={problem?.code} detail={problem?.detail} /></>;
}

function BlockerBanners({ stay, openPanel, deposit }: { stay: Stay; openPanel: (p: string) => void; deposit: ReactNode }) {
  const { t } = useT();
  const { can } = useAuth();
  const { line, room } = stay;
  if (!line) return null;
  const act = (b: Blocker) => {
    if (b.code === 'NO_ROOM') return can('reservation.modify') ? <button onClick={() => openPanel('move')}>{t('d.assignRoom')}</button> : null;
    if (b.code === 'ROOM_NOT_READY' || b.code === 'ROOM_OUT_OF_SERVICE') return can('reservation.modify') || can('frontdesk.check_in') ? <button onClick={() => openPanel('move')}>{t('d.moveRoom')}</button> : null;
    if (b.code === 'AT_RISK') return deposit;
    if (b.code === 'BALANCE_DUE' || b.code === 'OVERDUE_DEPARTURE') return <Link className="button" to={`/reservations/${stay.r!.id}/check-out?line=${line.id}`}>{t('co.title')}</Link>;
    return null;
  };
  return <>{[...stay.blockers].map((b) => (
    <Banner key={b.code} level={b.level} title={t(`bl.${b.code}` as Key, { amount: b.amount ? money(b.amount) : '' })} action={act(b)}>{t(`bl.d.${b.code}` as Key, { room: line.assignedRoom?.number ?? room?.number ?? '', amount: b.amount ? money(b.amount) : '' })}</Banner>))}</>;
}

/** Whether a missing room still matters: not once the guest has left, or will not come. */
const needsRoom = (l: Line) => !['CHECKED_OUT', 'CANCELLED', 'NO_SHOW', 'EXPIRED'].includes(l.status);

/** The part of the workspace that stays on screen whatever you are doing: who, when, where, how much. */
function ContextRail({ stay }: { stay: Stay }) {
  const { t, locale } = useT();
  const { can, property, properties } = useAuth();
  const { r, line, room, folio } = stay;
  const [srcMsg, setSrcMsg] = useState<string | null>(null); const [copying, setCopying] = useState(false); const [moving, setMoving] = useState(false);
  if (!r || !line) return <section className="rail-ctx" aria-label={t('ws.context')}><Skeleton rows={4} /></section>;
  const bal = folio.data?.folio?.balance;
  const phone = r.guest.phone; const wa = whatsappNumber(phone);
  return (
    <section className="rail-ctx" aria-label={t('ws.context')}>
      <section className="ctx-card" aria-labelledby="ctx-guest"><h2 id="ctx-guest">{t('ws.guest')}</h2>
        <p><strong>{r.guest.fullName}</strong>{r.guest.vip && <> <StatusBadge tone="info" icon="info">{t('q.vip')}</StatusBadge></>} <MemberBadge guestId={r.guest.id} /></p>
        <p className="small muted">{r.guest.nationality ?? ''}{r.guest.nationality ? ' · ' : ''}{can('reservation.modify')
          ? <select aria-label={t('ws.source')} value={r.source} onChange={async (e) => { setSrcMsg(null); try { await api('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { source: e.target.value, version: r.version }); stay.refresh(); } catch (err) { setSrcMsg(err instanceof ApiError ? t(`err.${err.code}` as Key) : t('err.network')); } }}>
            {['WALK_IN', 'PHONE', 'WHATSAPP', 'WEBSITE', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER'].map((x) => <option key={x} value={x}>{t(`src.${x}` as Key)}</option>)}</select>
          : t(`src.${r.source}` as Key)}</p>
        {srcMsg && <p className="small" role="alert">{srcMsg}</p>}
        <SegmentLine r={r} onChanged={stay.refresh} />
        <CompanyLine r={r} onChanged={() => stay.settle()} />
        <AgentLine r={r} onChanged={stay.refresh} />
        <BookingCurrency r={r} onChanged={stay.refresh} />
        {phone ? <p className="small"><a href={`tel:${phone}`} dir="ltr">{phone}</a>{wa && <> · <a href={`https://wa.me/${wa}`} target="_blank" rel="noreferrer">{t('wa.open')}</a></>}</p> : <p className="small"><StatusBadge tone="warn" icon="alert">{t('ws.noPhone')}</StatusBadge></p>}
      </section>
      <GuestKnown guestId={r.guest.id} />
      <section className="ctx-card" aria-labelledby="ctx-stay"><h2 id="ctx-stay">{t('ws.stay')}</h2>
        <p><ResStatus status={line.status} /></p>
        <p className="small">{shortDate(line.arrival, locale)} → {shortDate(line.departure, locale)} · {t('d.nights', { n: line.nights })}</p>
        <p className="small">{line.roomType.name} · {line.adults} {t('d.adults')}{line.children ? `, ${line.children} ${t('d.children')}` : ''}</p>
        <p className="small muted">{r.confirmationNo} · {line.ratePlan.name}</p>
        {r.group && <p className="small"><StatusBadge tone="info" icon="info">{t('ln.group', { code: r.group.code })}</StatusBadge> {r.group.name}</p>}
        {r.lines.length > 1 && <p className="small muted">{t('ws.lineOf', { n: line.lineNo, total: r.lines.length })}</p>}
        {can('reservation.create') && !r.group && <p><button className="small" onClick={() => setCopying(true)}><Icon name="calendar" size={14} /> {t('copy.copy')}</button></p>}
        <RepeatButton r={r} onDone={stay.refresh} />
        {mayMove(r, can, properties.length) && <p><button className="small" onClick={() => setMoving(true)}><Icon name="chevron" size={14} /> {t('mb.open')}</button></p>}
        {moving && <MoveBranchSheet r={r} onClose={() => setMoving(false)} />}
        <CreditBadge reservationId={r.id} />
        {line.status === 'CHECKED_OUT' && <UndoCheckOut base={`/v1/properties/${property!.id}`} reservationId={r.id} lineId={line.id} onDone={(x) => stay.settle(x as ReservationDetail)} />}
        {copying && <NewBooking businessDate={stay.businessDate} today={stay.arrivalDate} initial={{ arrival: line.arrival > stay.arrivalDate ? line.arrival : stay.arrivalDate }} onClose={() => setCopying(false)} onOpenReservation={(id) => { setCopying(false); navigate(`/reservations/${id}`); }}
          copyOf={{ id: r.id, confirmationNo: r.confirmationNo, guest: { ...r.guest, residency: r.residency === 'NON_RESIDENT' ? 'NON_RESIDENT' : 'RESIDENT' }, source: r.source, companyId: r.companyId, agentId: r.agent?.id ?? null, marketSegment: r.marketSegment ?? null, nights: line.nights, adults: line.adults, children: line.children, notes: r.notes.internal,
            lines: r.lines.filter((l) => l.status !== 'CANCELLED' && l.status !== 'NO_SHOW').map((l) => ({ roomTypeId: l.roomType.id, ratePlanId: l.ratePlan.id })) }} />}
      </section>
      <section className="ctx-card" aria-labelledby="ctx-room"><h2 id="ctx-room">{t('d.room')}</h2>
        {line.assignedRoom ? (<p><strong className="big">{line.assignedRoom.number}</strong> {room && <RoomState hk={room.hkStatus} />}{room && room.blocks.length > 0 && <> <StatusBadge tone="danger" icon="stop">{t('bl.ROOM_OUT_OF_SERVICE')}</StatusBadge></>}</p>)
          : <p>{needsRoom(line) ? <StatusBadge tone="warn" icon="alert">{t('d.noRoom')}</StatusBadge> : <span className="muted">—</span>}</p>}
      </section>
      {can('folio.view') && (
        <section className="ctx-card" aria-labelledby="ctx-bal"><h2 id="ctx-bal">{t('ws.balance')}</h2>
          {!bal ? (folio.loading ? <Skeleton rows={1} /> : <p className="muted small">{t('common.none')}</p>) : (<>
            <p className="big" dir="ltr">{money(bal)}</p>
            <p>{isZero(bal) ? <StatusBadge tone="ok" icon="check">{t('ws.paid')}</StatusBadge> : isNegative(bal) ? <StatusBadge tone="info" icon="info">{t('ws.credit', { amount: money({ amount: bal.amount.replace('-', ''), currency: bal.currency }) })}</StatusBadge> : <StatusBadge tone="warn" icon="alert">{t('ws.owes', { amount: money(bal) })}</StatusBadge>}</p>
            {folio.data && folio.data.projection.unpostedNights > 0 && minorOf(folio.data.projection.balanceAtEndOfStay) !== minorOf(bal) && <p className="small muted">{t('ws.afterNights', { amount: money(folio.data.projection.balanceAtEndOfStay) })}</p>}
            {r.guarantee.depositPaid.amount !== '0.00' && <p className="small muted">{t('fo.depositHeld')}: {money(r.guarantee.depositPaid)}</p>}
          </>)}
        </section>)}
    </section>
  );
}

/** The booking's market segment: changed here by whoever may change the booking, from the business's list. A switched-off segment stays shown on a booking that has it. */
function SegmentLine({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t, locale } = useT();
  const { can, property } = useAuth();
  const list = useSegments();
  const [msg, setMsg] = useState<string | null>(null);
  const current = r.segment ? segName(r.segment, locale) : t('seg.notRecorded');
  if (!can('reservation.modify') || !list.data) return <p className="small muted">{t('seg.label')}: {current}</p>;
  const items = list.data.items;
  const change = async (code: string) => {
    setMsg(null);
    try { await api('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { marketSegment: code, version: r.version }); onChanged(); }
    catch (err) { setMsg(err instanceof ApiError ? t(`err.${err.code}` as Key) : t('err.network')); }
  };
  return (<>
    <p className="small muted"><label>{t('seg.label')}: <select aria-label={t('seg.label')} value={r.marketSegment ?? ''} onChange={(e) => { if (e.target.value) void change(e.target.value); }}>
      {!r.marketSegment && <option value="" disabled>{t('seg.notRecorded')}</option>}
      {r.marketSegment && !items.some((s) => s.code === r.marketSegment) && <option value={r.marketSegment}>{current}</option>}
      {items.map((s) => <option key={s.code} value={s.code}>{segName(s, locale)}</option>)}
    </select></label></p>
    {msg && <p className="small" role="alert">{msg}</p>}
  </>);
}

/** Notes and preferences save by themselves. The state is always visible: saving, saved, could not save, offline, or someone else changed it. */
function Notes({ r, onSaved }: { r: ReservationDetail; onSaved: () => void }) {
  const { t } = useT();
  const { property, can } = useAuth();
  const work = useWork();
  const editable = can('reservation.modify');
  const [vals, setVals] = useState({ expectedArrival: r.expectedArrival ?? '', specialRequests: r.notes.specialRequests ?? '', notesGuest: r.notes.guest ?? '', notesInternal: r.notes.internal ?? '' });
  const [save, setSave] = useState<SaveStatus>({ kind: 'idle' });
  const version = useRef(r.version); const dirty = useRef(false); const timer = useRef<number>(); const latest = useRef(vals); latest.current = vals;
  useEffect(() => { if (!dirty.current) { version.current = r.version; setVals({ expectedArrival: r.expectedArrival ?? '', specialRequests: r.notes.specialRequests ?? '', notesGuest: r.notes.guest ?? '', notesInternal: r.notes.internal ?? '' }); } }, [r]);
  const flush = async () => {
    if (!work.online) { setSave({ kind: 'offline' }); return; }
    setSave({ kind: 'saving' });
    try {
      const out = await api<ReservationDetail>('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { ...latest.current, version: version.current });
      version.current = out.version; dirty.current = false; setSave({ kind: 'saved', at: new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) }); onSaved();
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'VERSION_CONFLICT' || e.status === 412)) { setSave({ kind: 'conflict' }); return; }
      setSave(e instanceof NetworkError ? { kind: 'offline' } : { kind: 'failed' });
    }
  };
  /** The person chose their text over the other change: take the current version number, then save theirs on top. */
  const keepMine = async () => {
    try { version.current = (await api<ReservationDetail>('GET', `/v1/properties/${property!.id}/reservations/${r.id}`)).version; await flush(); } catch { setSave({ kind: 'failed' }); }
  };
  const edit = (k: keyof typeof vals, v: string) => { setVals((x) => ({ ...x, [k]: v })); dirty.current = true; setSave({ kind: 'saving' }); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => void flush(), 900); };
  useEffect(() => { if (work.online && save.kind === 'offline' && dirty.current) void flush(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [work.online]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const rows: Array<[keyof typeof vals, Key]> = [['specialRequests', 'ws.requests'], ['notesGuest', 'ws.guestNotes'], ['notesInternal', 'ws.internalNotes']];
  return (
    <section className="block" aria-labelledby="h-notes">
      <div className="block-head"><h2 id="h-notes">{t('ws.notes')}</h2>{editable && <SaveState s={save} onRetry={() => void flush()} />}</div>
      {save.kind === 'conflict' && (
        <Banner level="BLOCKER" title={t('save.conflictTitle')} action={<span className="actions"><button onClick={() => { dirty.current = false; setSave({ kind: 'idle' }); onSaved(); }}>{t('save.useTheirs')}</button><button className="primary" onClick={() => void keepMine()}>{t('save.keepMine')}</button></span>}>{t('save.conflictText')}</Banner>)}
      <div className="field"><label htmlFor="n-eta">{t('eta.label')}</label>
        {editable ? <input id="n-eta" type="time" value={vals.expectedArrival} onChange={(e) => edit('expectedArrival', e.target.value)} dir="ltr" className="eta-input" /> : <p id="n-eta" className="readonly">{vals.expectedArrival || <span className="muted">{t('common.none')}</span>}</p>}
      </div>
      {rows.map(([k, label]) => (
        <div className="field" key={k}><label htmlFor={`n-${k}`}>{t(label)}</label>
          {editable ? <textarea id={`n-${k}`} value={vals[k]} maxLength={2000} onChange={(e) => edit(k, e.target.value)} /> : <p id={`n-${k}`} className="readonly">{vals[k] || <span className="muted">{t('common.none')}</span>}</p>}
        </div>))}
      {!editable && <p className="muted small"><Icon name="lock" size={14} /> {t('perm.readOnly')}</p>}
    </section>
  );
}

function Timeline({ r }: { r: ReservationDetail }) {
  const { t, locale } = useT();
  const { can } = useAuth(); const openAt = useOpenAt();
  return (
    <section className="block" aria-labelledby="h-time"><h2 id="h-time">{t('ws.timeline')}</h2>
      <ol className="timeline plain">{[...r.history].reverse().map((h, i) => (
        <li key={i}><span className="tl-dot" aria-hidden="true" />
          <div><strong>{t(`hist.${h.action}` as Key) === `hist.${h.action}` ? h.action.replace(/_/g, ' ').toLowerCase() : t(`hist.${h.action}` as Key)}{h.to ? ` → ${t(`rs.${h.to}` as Key)}` : ''}</strong>
            {(h.action === 'COPIED_FROM' || h.action === 'COPIED_TO' || h.action === 'REPEATED_FROM') && h.details?.reservationId && <> <Link to={`/reservations/${h.details.reservationId}`} dir="ltr">{h.details.confirmationNo}</Link></>}
            {(h.action === 'MOVED_TO_BRANCH' || h.action === 'MOVED_FROM_BRANCH') && h.details?.reservationId && <> {String(h.details.branch ?? '')} · <button className="link" dir="ltr" onClick={() => openAt(String(h.details!.propertyId), String(h.details!.reservationId))}>{String(h.details.confirmationNo)}</button>{h.details.deposit ? ` · ${t('mb.deposit', { amount: String(h.details.deposit) })}` : ''}</>}
            {h.reason && <p className="small">{h.reason}</p>}
            <p className="muted small">{new Date(h.at).toLocaleString(intlTag(locale), { dateStyle: 'medium', timeStyle: 'short' })}</p></div></li>))}</ol>
      {can('audit.view') && <p><Link to="/reports?tab=trail">{t('ws.fullAudit')}</Link></p>}
    </section>
  );
}

/** A room that may be checked in today: confirmed, arriving today or earlier, and not past its departure. */
const arrives = (l: Line, day: HotelDay) => l.allowedActions.includes('CHECK_IN') && arrivesNow(day, l);

function LineCard({ stay, l, openPanel, openDialog }: { stay: Stay; l: Line; openPanel: (p: string, line: string) => void; openDialog: (d: Dialog) => void }) {
  const { t, locale } = useT();
  const { can, property } = useAuth();
  const rack = stay.rack.data?.rooms.find((x) => x.id === l.assignedRoom?.id);
  const a = l.allowedActions;
  const several = stay.r!.lines.length > 1;     // each room of the booking is checked in, checked out, cancelled or marked no-show by itself, from its own card
  const grouped = !!stay.r?.group;      // a guest of a group: extra nights become a booking of their own (Stay on), the group booking stays as agreed
  return (
    <li className="linecard">
      <div className="row between"><strong>{l.roomType.name}</strong><ResStatus status={l.status} /></div>
      <p className="small">{shortDate(l.arrival, locale)} → {shortDate(l.departure, locale)} · {t('d.nights', { n: l.nights })} · {l.adults} {t('d.adults')}{l.children ? `, ${l.children} ${t('d.children')}` : ''} · {l.ratePlan.name}</p>
      <p className="small">{l.assignedRoom ? <>{t('d.room')} <strong>{l.assignedRoom.number}</strong> {rack && <RoomState hk={rack.hkStatus} />}</> : needsRoom(l) ? <StatusBadge tone="warn" icon="alert">{t('d.noRoom')}</StatusBadge> : null}{(l.assignedRoom || needsRoom(l)) && ' · '}<strong>{money(l.total)}</strong> <span className="muted">{t('d.exTax')}</span></p>
      {l.stayOn && <p className="small"><Icon name="calendar" size={14} /> {t('ln.stayOn', { from: shortDate(l.stayOn.arrival, locale), to: shortDate(l.stayOn.departure, locale) })} <Link to={`/reservations/${l.stayOn.reservationId}`} dir="ltr">{l.stayOn.confirmationNo}</Link> · {t(`rs.${l.stayOn.status}` as Key)}</p>}
      {l.packages?.length ? <p className="small">{t('pk.includes')}: {[...new Set(l.packages.flatMap((p) => p.parts.map((x) => x.name)))].join(', ')}{l.packages.some((p) => p.exclusions.length) ? <span className="muted"> · {t('pk.excludes')}: {l.packages.flatMap((p) => p.exclusions).join(', ')}</span> : null}</p> : null}
      {l.continues && <p className="small"><Icon name="swap" size={14} /> {t('ln.continues')} <Link to={`/reservations/${l.continues.reservationId}`} dir="ltr">{l.continues.confirmationNo}</Link></p>}
      <div className="actions">
        {several && arrives(l, stay) && can('frontdesk.check_in') && <Link className="button primary" to={bookingLink(stay.r!.id, l.id, '/check-in')}><Icon name="key" size={16} /> {t('ci.title')}</Link>}
        {several && a.includes('CHECK_OUT') && can('frontdesk.check_out') && <Link className="button" to={bookingLink(stay.r!.id, l.id, '/check-out')}><Icon name="card" size={16} /> {t('co.title')}</Link>}
        {l.status === 'CHECKED_IN' && can('frontdesk.check_in') && <button onClick={() => openPanel('move', l.id)}><Icon name="swap" size={16} /> {t('d.moveRoom')}</button>}
        {(l.status === 'CONFIRMED' || l.status === 'OPTION') && can('reservation.modify') && <button onClick={() => openPanel('move', l.id)}><Icon name="key" size={16} /> {l.assignedRoom ? t('d.changeRoom') : t('d.assignRoom')}</button>}
        {(l.status === 'CHECKED_IN' || l.status === 'CHECKED_OUT') && <a className="button" href={`/v1/properties/${property!.id}/reservations/${stay.r!.id}/rooms/${l.id}/registration-card`} target="_blank" rel="noreferrer"><Icon name="print" size={16} /> {t('d.regCard')}</a>}
        {l.status === 'CHECKED_IN' && can('frontdesk.check_in') && <RegSign reservationId={stay.r!.id} lineId={l.id} guestName={stay.r!.guest.fullName} />}
        {l.status === 'CHECKED_IN' && !grouped && can('frontdesk.check_in') && <button onClick={() => openDialog({ kind: 'extend', lineId: l.id })}><Icon name="calendar" size={16} /> {t('ex.title')}</button>}
        {grouped && !l.stayOn && (l.status === 'CHECKED_IN' || l.status === 'CONFIRMED') && l.departure >= stay.businessDate && can('reservation.create') && <button onClick={() => openDialog({ kind: 'stayon', lineId: l.id })}><Icon name="calendar" size={16} /> {t('so.title')}</button>}
        {grouped && l.stayOn && l.status === 'CHECKED_IN' && (l.stayOn.status === 'CONFIRMED' || l.stayOn.status === 'OPTION') && stay.arrivalDate >= l.departure && can('frontdesk.check_in') && <button className="primary" onClick={() => openDialog({ kind: 'changeover', lineId: l.id })}><Icon name="swap" size={16} /> {t('cv.title')}</button>}
        {(l.status === 'CONFIRMED' || l.status === 'OPTION') && can('reservation.modify') && <button onClick={() => openDialog({ kind: 'edit', lineId: l.id })}><Icon name="calendar" size={16} /> {t('eb.title')}</button>}
        {(l.status === 'CHECKED_IN' || l.status === 'CONFIRMED' || l.status === 'OPTION') && can('reservation.modify') && <button onClick={() => openDialog({ kind: 'staydiscount', lineId: l.id })}><Icon name="card" size={16} /> {t('snd.title')}</button>}
        {a.includes('CANCEL') && can('reservation.cancel') && <button onClick={() => openDialog({ kind: 'cancel', lineId: l.id })}>{t(several ? 'd.cancelRoom' : 'd.cancel')}</button>}
        {a.includes('NO_SHOW') && l.arrival <= stay.businessDate && can('reservation.cancel') && <button onClick={() => openDialog({ kind: 'noshow', lineId: l.id })}>{t(several ? 'd.noShowRoom' : 'd.noShow')}</button>}
        {l.status === 'NO_SHOW' && a.includes('REINSTATE') && l.departure > stay.businessDate && can('reservation.cancel') && <button onClick={() => openDialog({ kind: 'cameback', lineId: l.id })}><Icon name="key" size={16} /> {t('cb.go')}</button>}
      </div>
    </li>
  );
}

/** A finished action stays on the page as a card. Undo is offered only where the system allows it. */
/** Cuts off the guest's booking link (sent to the wrong number, or passed on) and makes a new one for the next message. */
function NewGuestLink({ reservationId }: { reservationId: string }) {
  const { t } = useT(); const { property } = useAuth(); const a = useAction(); const [done, setDone] = useState(false);
  if (done) return <p className="small" role="status">{t('ws.newLinkDone')}</p>;
  return <InlineConfirm trigger={t('ws.newLink')} consequence={t('ws.newLinkWhat')} confirmLabel={t('ws.newLink')} busy={a.busy} error={<ErrorLine code={a.problem?.code} detail={a.problem?.detail} />}
    onConfirm={() => void a.run(() => api('POST', `/v1/properties/${property!.id}/reservations/${reservationId}/guest-link/renew`)).then((x) => { if (x) setDone(true); })} />;
}
function Done({ stay, kind, dismiss }: { stay: Stay; kind: string; dismiss: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const withStepUp = useStepUp(); const a = useAction();
  const { r, line } = stay; if (!r || !line) return null;
  const waiting = kind === 'checkin' && can('frontdesk.check_in') ? r.lines.filter((l) => l.id !== line.id && arrives(l, stay)) : [];     // the booking's other rooms, still to be checked in
  const leaving = kind === 'checkout' && can('frontdesk.check_out') ? r.lines.filter((l) => l.id !== line.id && l.status === 'CHECKED_IN') : [];     // the rooms still in the house: the bill stays open for them
  const entry = [...r.history].reverse().find((h) => (kind === 'checkin' ? h.action === 'CHECK_IN' : kind === 'move' ? h.action === 'ROOM_MOVED' || h.action === 'ROOM_ASSIGNED' : kind === 'checkout' ? h.action === 'CHECK_OUT' : false));
  if (!entry) return null;
  const time = new Date(entry.at).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit' });
  const undo = (reason: string) => a.run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${line.id}/undo-check-in`, { reason }))).then((x) => { if (x) { stay.settle(x as ReservationDetail); dismiss(); } });
  return (
    <ConfirmCard title={t(`done.${kind}` as Key, { time, room: line.assignedRoom?.number ?? '' })} action={<button className="link" onClick={dismiss}>{t('common.close')}</button>}>
      {kind === 'checkout' && <><p className="small">{t('done.checkoutNote')}</p>{leaving.length > 0
        ? <p>{t('done.stillIn', { n: leaving.length })} {leaving.filter((l) => l.departure <= stay.arrivalDate).slice(0, 1).map((l) => <Link key={l.id} className="button primary" to={bookingLink(r.id, l.id, '/check-out')}>{t('done.nextOut', { room: l.assignedRoom?.number ?? l.roomType.name })}</Link>)}</p>
        : <InvoicePanel reservationId={r.id} finished />}</>}
      {kind === 'checkin' && <p><a className="button" href={`/v1/properties/${property!.id}/reservations/${r.id}/rooms/${line.id}/registration-card`} target="_blank" rel="noreferrer"><Icon name="print" size={16} /> {t('d.regCard')}</a>{can('frontdesk.check_in') && <> <RegSign reservationId={r.id} lineId={line.id} guestName={r.guest.fullName} /></>}</p>}
      {waiting.length > 0 && <p>{t('done.roomsLeft', { n: waiting.length })} <Link className="button primary" to={bookingLink(r.id, waiting[0]!.id, '/check-in')}>{t('done.nextRoom', { room: waiting[0]!.assignedRoom?.number ?? waiting[0]!.roomType.name })}</Link></p>}
      {kind === 'checkin' && line.status === 'CHECKED_IN' && can('frontdesk.check_in') && (
        <InlineConfirm trigger={t('done.undoCheckIn')} consequence={t('done.undoCheckInText')} confirmLabel={t('done.undoCheckIn')} needReason busy={a.busy} onConfirm={(reason) => void undo(reason)} error={<ErrorLine code={a.problem?.code} detail={a.problem?.detail} />} />)}
    </ConfirmCard>
  );
}

export function Workspace({ id, flow }: { id: string; flow?: string }) {
  const { t } = useT();
  const { property, can } = useAuth();
  const route = useRoute(); const setQuery = useSetQuery();
  const stay = useStay(id, route.query.get('line'), flow);
  const { r, line } = stay;
  const online = useOnline(id);
  const [dialog, setDialog] = useState<Dialog>(null);
  const tab = (['overview', 'bill', 'timeline'] as const).find((x) => x === route.query.get('tab')) ?? 'overview';
  const panel = route.query.get('panel'); const done = route.query.get('done');
  const base = `/v1/properties/${property!.id}`;
  const comp = useLive<{ hits: Array<Hit & { rule: string; message: string }>; tasks: Array<{ id: string; title: string; status: string }> }>(can('compliance.view') ? `${base}/reservations/${id}/compliance` : null, 60_000);

  // a booking of several rooms: while one room is in the house, the others still have to be checked in, so "Check in" is for this room or else the next one waiting
  const inLine = line && arrives(line, stay) ? line : r?.lines.find((l) => arrives(l, stay)) ?? null;
  const canIn = !!inLine;
  const canOut = !!line && line.allowedActions.includes('CHECK_OUT');
  const here = `/reservations/${id}`;
  const lineQ = line && r && r.lines.length > 1 ? `?line=${line.id}` : '';
  const go = (tail: string) => navigate(`${here}${tail}${lineQ}`);
  const several = !!r && r.lines.length > 1;
  const inTo = bookingLink(id, several ? inLine?.id : null, '/check-in');
  const roomOf = (l: Line | null) => (several && l ? <> · <bdi>{l.assignedRoom?.number ?? l.roomType.name}</bdi></> : null);
  const openPanel = (p: string, lineId?: string) => setQuery({ panel: p, ...(lineId ? { line: lineId } : {}) });

  useRegisterCommands('workspace', [
    ...(canIn && can('frontdesk.check_in') ? [{ id: 'ci', label: t('ci.title'), icon: 'key' as const, keys: 'c', run: () => navigate(inTo) }] : []),
    ...(canOut && can('frontdesk.check_out') ? [{ id: 'co', label: t('co.title'), icon: 'card' as const, keys: 'o', run: () => go('/check-out') }] : []),
    ...(line && ((line.status === 'CHECKED_IN' && can('frontdesk.check_in')) || ((line.status === 'CONFIRMED' || line.status === 'OPTION') && can('reservation.modify'))) ? [{ id: 'mv', label: line.status === 'CHECKED_IN' ? t('d.moveRoom') : t('d.assignRoom'), icon: 'swap' as const, keys: 'm', run: () => openPanel('move') }] : []),
    ...(can('payment.take') ? [{ id: 'pay', label: t('pay.take'), icon: 'card' as const, keys: 'p', run: () => setDialog({ kind: 'pay' }) }] : []),
  ]);

  if (!r && stay.res.error) return <section><Banner level="BLOCKER" title={t('state.errorTitle')} action={<Link className="button" to="/today">{t('ws.backToday')}</Link>}>{stay.res.error.status === 404 ? t('ws.notFound') : stay.res.error.status === 403 ? t('err.PERMISSION_DENIED') : t('err.generic')}</Banner></section>;
  const inFlow = flow === 'check-in' || flow === 'check-out';
  const deposit = can('payment.take') ? <DepositButtons online={online.data} onPay={() => setDialog({ kind: 'deposit' })} onAsk={() => setDialog({ kind: 'askonline' })} onSee={() => setQuery({ tab: 'bill' })} /> : undefined;
  const wa = r ? whatsappNumber(r.guest.phone) : null;

  return (
    <section className="ws" aria-labelledby="h-ws">
      <p className="crumbs"><Link to="/today">{t('nav.today')}</Link> <Icon name="chevron" size={14} /> <Link to="/reservations">{t('nav.reservations')}</Link> <Icon name="chevron" size={14} /> <span>{r?.confirmationNo ?? '…'}</span></p>
      <div className="page-head">
        <div><h1 id="h-ws">{r ? r.guest.fullName : t('common.loading')}{r?.guest.vip && <span className="vip" aria-label={t('q.vip')}> ★</span>}</h1>{r && <p className="muted">{r.confirmationNo} <ResStatus status={r.status} /></p>}</div>
        {r && line && !inFlow && (
          <div className="head-actions">
            {canIn && (can('frontdesk.check_in') ? <Link className="button primary" to={inTo}><span>{t('ci.title')}{roomOf(inLine)}</span> <kbd>C</kbd></Link> : <button className="primary" disabled title={t('perm.needFrontDesk')}>{t('ci.title')}</button>)}
            {canOut && (can('frontdesk.check_out') ? <Link className={`button${canIn ? '' : ' primary'}`} to={`${here}/check-out${lineQ}`}><span>{t('co.title')}{roomOf(line)}</span> <kbd>O</kbd></Link> : <button disabled title={t('perm.needFrontDesk')}>{t('co.title')}</button>)}
          </div>)}
      </div>
      {stay.offline && <Banner level="ACTION" title={t('state.staleTitle')}>{t('state.staleText')}</Banner>}
      {!inFlow && canIn && !can('frontdesk.check_in') && <Banner level="INFO" title={t('perm.needFrontDesk')}>{t('perm.askColleague')}</Banner>}
      <ConflictBanner stay={stay} />
      {!r ? <Skeleton rows={6} /> : (
        <div className="ws-grid">
          <div className="ws-main">
            {flow === 'check-in' && line ? <CheckIn stay={stay} /> : flow === 'check-out' && line ? <CheckOut stay={stay} /> : (<>
              {done && <Done stay={stay} kind={done} dismiss={() => setQuery({ done: null })} />}
              <RejectedPayments stay={stay} onPay={() => setDialog({ kind: 'pay' })} />
              <BlockerBanners stay={stay} openPanel={(p) => openPanel(p)} deposit={deposit} />
              <Tabs label={t('ws.sections')} value={tab} onChange={(x) => setQuery({ tab: x === 'overview' ? null : x })} tabs={[{ id: 'overview', label: t('ws.overview') }, ...(can('folio.view') ? [{ id: 'bill' as const, label: t('rs.tab.folio') }] : []), { id: 'timeline', label: t('ws.timeline') }]} />
              <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
                {tab === 'overview' && (<>
                  <section className="block" aria-labelledby="h-stay"><h2 id="h-stay">{t('ws.stayRooms')}</h2>
                    <ul className="plain">{r.lines.map((l) => <LineCard key={l.id} stay={stay} l={l} openPanel={openPanel} openDialog={setDialog} />)}</ul></section>
                  {r.guarantee.atRisk && !stay.blockers.some((b) => b.code === 'AT_RISK') && <Banner level="ACTION" title={t('rs.atRisk')} action={deposit}>{t('rs.depositNeeded')}: {money(r.guarantee.depositRequired)}</Banner>}
                  {r.penalty.amount.amount !== '0.00' && <Banner level="INFO" title={`${t(r.penalty.reason === 'NO_SHOW' ? 'rs.feeNoShow' : 'rs.feeCancel')}: ${money(r.penalty.amount)}${r.penalty.waived ? ` (${t('rs.waived')})` : r.penalty.waivedAmount && r.penalty.waivedAmount.amount !== '0.00' ? ` (${t('rs.partlyWaived', { amount: money(r.penalty.waivedAmount) })})` : ''}`}
                    action={mayWaive(r, can) ? <button onClick={() => setDialog({ kind: 'waive' })}>{t('wf.go')}</button> : undefined} />}
                  <PreCheckinBlock r={r} />
                  <StayRoomChoice r={r} onChanged={stay.refresh} />
                  <StaySharing r={r} onChanged={stay.refresh} />
                  <StayOffers r={r} onChanged={stay.refresh} />
                  <StayExtras r={r} onChanged={stay.refresh} />
                  <AlertsBlock r={r} onChanged={stay.refresh} />
                  <KeepFromAuto r={r} onChanged={stay.refresh} />
                  <SeriesBlock r={r} onChanged={stay.refresh} />
                  <MessagesBlock r={r} />
                  <CallsBlock r={r} />
                  <WakeUpBlock r={r} businessDate={stay.businessDate} />
                  <TracesBlock r={r} businessDate={stay.businessDate} />
                  <FilesBlock r={r} />
                  <OtaReference r={r} onSaved={stay.refresh} />
                  <Notes r={r} onSaved={stay.refresh} />
                  <section className="block" aria-labelledby="h-msg"><h2 id="h-msg">{t('ws.messages')}</h2>
                    {r.guest.phone ? <p><a className="button" href={`tel:${r.guest.phone}`}><Icon name="user" size={16} /> {t('ws.call')}</a></p> : <Banner level="ACTION" title={t('ws.noPhone')}>{t('ws.noPhoneText')}</Banner>}
                    <details className="block"><summary>{t('wa.title')}</summary><GuestMessagePicker reservationId={r.id} /></details>
                    {can('reservation.modify') && <NewGuestLink reservationId={r.id} />}
                    <p className="muted small">{t('ws.messagesNote')}</p></section>
                  <section className="block" aria-labelledby="h-tasks"><h2 id="h-tasks">{t('ws.tasks')}</h2>
                    {comp.data && <ComplianceNotes hits={comp.data.hits.map((h) => ({ name: h.rule, action: h.action, message: h.message, approved: h.approved }))} />}
                    {comp.data && comp.data.tasks.filter((x) => x.status === 'OPEN').map((x) => <p key={x.id} className="warnbox"><Icon name="clock" size={14} /> {x.title}</p>)}
                    {(!comp.data || (comp.data.hits.length === 0 && comp.data.tasks.every((x) => x.status !== 'OPEN'))) && <p className="muted small">{t('ws.noTasks')}</p>}
                  </section>
                </>)}
                {tab === 'bill' && <FolioPanel f={stay.folio.data} r={r} online={online.data} onAskAgain={(request) => setDialog({ kind: 'askonline', request })} open={(kind, paymentId, postingId) => setDialog({ kind, paymentId, postingId })} onChanged={() => { stay.refresh(); online.reload(); }} />}
                {tab === 'bill' && <BillWindows r={r} onChanged={() => stay.refresh()} />}
                {tab === 'bill' && <TaxExemptions r={r} onChanged={() => stay.refresh()} />}
                {tab === 'timeline' && <Timeline r={r} />}
              </div>
            </>)}
          </div>
          <ContextRail stay={stay} />
        </div>)}

      {panel === 'move' && r && line && <MovePanel stay={stay} onClose={() => setQuery({ panel: null })} onDone={(kind) => { stay.settle(); setQuery({ panel: null, done: flow ? null : kind }); }} />}
      {r && (dialog?.kind === 'pay' || dialog?.kind === 'deposit') && <PaymentSheet asPanel offerReceipt reservationId={r.id} balance={stay.folio.data?.folio?.balance ?? null} defaultKind={dialog.kind === 'deposit' ? 'DEPOSIT' : 'PAYMENT'} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'askonline' && online.data && <AskOnlinePanel reservationId={r.id} online={online.data} request={dialog.request} onDone={() => { online.reload(); stay.refresh(); }} onClose={() => setDialog(null)} />}
      {dialog?.kind === 'charge' && stay.folio.data?.folio && <ChargeSheet folioId={stay.folio.data.folio.id} currency={stay.folio.data.folio.balance.currency} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {r && (dialog?.kind === 'cancel' || dialog?.kind === 'noshow') && <CancelSheet r={r} line={r.lines.find((l) => l.id === dialog.lineId) ?? line ?? undefined} noShow={dialog.kind === 'noshow'} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'cameback' && r.lines.find((l) => l.id === dialog.lineId) && <CameAfterAllSheet r={r} line={r.lines.find((l) => l.id === dialog.lineId)!} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'waive' && <WaiveFeeSheet r={r} balance={stay.folio.data?.folio?.balance ?? null} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'edit' && r.lines.find((l) => l.id === dialog.lineId) && <EditBookingSheet r={r} line={r.lines.find((l) => l.id === dialog.lineId)!} businessDate={stay.businessDate} onDone={() => stay.settle()} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'extend' && r.lines.find((l) => l.id === dialog.lineId) && <ExtendStaySheet reservationId={r.id} line={r.lines.find((l) => l.id === dialog.lineId)!} onDone={() => stay.settle()} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'stayon' && r.lines.find((l) => l.id === dialog.lineId) && <StayOnSheet r={r} line={r.lines.find((l) => l.id === dialog.lineId)!} onDone={() => stay.settle()} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'changeover' && r.lines.find((l) => l.id === dialog.lineId)?.stayOn && <ChangeoverSheet r={r} line={r.lines.find((l) => l.id === dialog.lineId)!} today={stay.arrivalDate} onDone={() => stay.settle()} onChanged={stay.refresh} onClose={() => setDialog(null)} />}
      {r && dialog?.kind === 'staydiscount' && r.lines.find((l) => l.id === dialog.lineId) && <StayDiscountSheet reservationId={r.id} line={r.lines.find((l) => l.id === dialog.lineId)!} businessDate={stay.businessDate} onDone={() => stay.settle()} onClose={() => setDialog(null)} />}
      {dialog && dialog.kind === 'pdiscount' && dialog.postingId && stay.folio.data?.folio && stay.folio.data.postings.find((p) => p.id === dialog.postingId) && <DiscountPostingSheet folioId={stay.folio.data.folio.id} posting={stay.folio.data.postings.find((p) => p.id === dialog.postingId)!} onDone={stay.refresh} onClose={() => setDialog(null)} />}
      {dialog && (dialog.kind === 'void' || dialog.kind === 'refund') && dialog.paymentId && stay.folio.data && <PaymentFixSheet kind={dialog.kind} payment={stay.folio.data.payments.find((p) => p.id === dialog.paymentId)!} onDone={stay.refresh} onClose={() => setDialog(null)} />}
    </section>
  );
}
