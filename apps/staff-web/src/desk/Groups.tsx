import { useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import { dateExample } from '../lib/home.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { GroupRate, GroupRooms } from './StayBatch.js';
import { Badge, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { NewBooking } from './NewBooking.js';
import { PaymentSheet } from './PaymentSheet.js';
import { newKey } from '../lib/format.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { CANCEL_REASONS, INITIATORS, REASON_INITIATOR, REASON_NOTE, type Initiator, type ReasonCode } from '../lib/cancelReasons.js';
import type { Key } from '../i18n/en.js';
import { FIELDS, parseTable, tableToRows, templateCsv } from '../lib/table.js';
import { shortDate, weekday } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { NightsProblem, PlanRange, RoomPlan, planDates, planOk, useFree, useNightsAction } from './GroupPlan.js';
import { Waiting } from '../ui/Waiting.js';
import { GroupLetters, GroupStatusBadge, GroupStatusPanel, WashPlan, stName, useGroupStatuses, type GroupLetterRow, type GroupStatus, type WashStep } from './GroupSales.js';

interface GroupRow { id: string; code: string; name: string; contactName: string; cutoffDate: string; status: 'OPEN' | 'CANCELLED'; arrival: string | null; departure: string | null; roomNightsHeld: number; roomNightsPickedUp: number; roomNightsWaiting: number; roomNightsReleased: number; pickupPct: number; blockStatus: GroupStatus | null; holdsRooms: boolean }
interface Block { id: string; roomTypeId: string; roomType: string; arrival: string; departure: string; rooms: number; nights: number; roomNights: number; pickedNights: number; waitingNights: number; releasedAt: string | null; rate: { amount: string; currency: string } | null; plan: Array<{ date: string; rooms: number; booked: number }> }
/** Where a new booking for the block starts: the first night from today on that still has a room the group holds. */
const firstOpenNight = (b: Block, bd: string) => b.plan.find((n) => n.date >= bd && n.rooms > n.booked)?.date ?? (b.arrival < bd ? bd : b.arrival);
interface Detail { id: string; code: string; name: string; contactName: string; contactPhone: string | null; contactEmail: string | null; cutoffDate: string; status: 'OPEN' | 'CANCELLED'; notes: string | null; blocks: Block[]; summary: Omit<GroupRow, 'id' | 'code' | 'name' | 'contactName' | 'cutoffDate' | 'status' | 'arrival' | 'departure' | 'blockStatus' | 'holdsRooms'>;
  blockStatus: GroupStatus | null; holdsRooms: boolean; lostReason: string | null; wash: WashStep[]; letters: GroupLetterRow[]; reservations: Array<{ id: string; confirmationNo: string; status: string; guest: string; rooms: number }> }
interface RoomType { id: string; code: string; name: string; status: string }

/** Group bookings: a party holds a block of rooms until a cutoff date; each booking for the group takes a room out of the block. */
export function Groups() {
  const { t } = useT(); const { property, can } = useAuth(); const base = `/v1/properties/${property!.id}`; const bd = property!.businessDate;
  const list = useLive<{ items: GroupRow[] }>(`${base}/groups`, 30_000);
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  if (!list.data) return <Waiting on={list} />;
  const make = can('reservation.create');
  return (
    <section className="stack">
      <div className="row between"><h2>{t('grp.title')}</h2>{make && <button className="primary" onClick={() => setAdding(true)}>{t('grp.new')}</button>}</div>
      <p className="muted">{t('grp.help')}</p>
      {list.data.items.length === 0 ? <Empty text={t('grp.none')} /> : (
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('grp.code')}</th><th scope="col">{t('grp.name')}</th><th scope="col">{t('grp.dates')}</th><th scope="col">{t('grp.cutoff')}</th><th scope="col">{t('gst.status')}</th><th scope="col">{t('grp.pickup')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
          <tbody>{list.data.items.map((g) => <tr key={g.id}><th scope="row" dir="ltr">{g.code}</th><td>{g.name}<br /><span className="muted small">{g.contactName}</span></td><td dir="ltr">{g.arrival} → {g.departure}</td><td dir="ltr">{g.cutoffDate}</td>
            <td>{g.status === 'CANCELLED' ? <Badge tone="neutral">{t('grp.cancelled')}</Badge> : <GroupStatusBadge s={g.blockStatus} />}</td>
            <td>{g.status === 'CANCELLED' ? '' : <>{g.roomNightsPickedUp} / {g.roomNightsHeld} ({g.pickupPct}%){!g.holdsRooms && <><br /><span className="muted small">{t('gst.notHolding')}</span></>}</>}</td><td><button className="link" onClick={() => setOpen(g.id)}>{t('grp.open')}</button></td></tr>)}</tbody></table></div>)}
      {adding && <NewGroupSheet base={base} bd={bd} onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
      {open && <GroupSheet id={open} base={base} bd={bd} onClose={() => { setOpen(null); list.reload(); }} />}
    </section>
  );
}

type PlanRow = { roomTypeId: string; nights: Record<string, string> };
const nightsBody = (dates: string[], v: Record<string, string>) => dates.map((d) => ({ date: d, rooms: Math.min(100, Number(v[d]) || 0) }));
const hasRooms = (dates: string[], v: Record<string, string>) => dates.some((d) => (Number(v[d]) || 0) > 0);

/** A new group: who it is, then the rooms it needs night by night, room type by room type (guests come and go on different days). An event starts
 *  one for its guests with its own name, contact and dates filled in. */
export function NewGroupSheet({ base, bd, onClose, onDone, prefill }: { base: string; bd: string; onClose: () => void; onDone: (id: string) => void; prefill?: { name?: string; contactName?: string; contactPhone?: string; from?: string; to?: string } }) {
  const { t, locale } = useT(); const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 300_000); const a = useNightsAction(); const statuses = useGroupStatuses();
  const [f, setF] = useState({ name: prefill?.name ?? '', contactName: prefill?.contactName ?? '', contactPhone: prefill?.contactPhone ?? '', cutoffDate: '' }); const [statusId, setStatusId] = useState('');
  const startable = (statuses.data?.items ?? []).filter((x) => !x.lost); const start = startable.find((x) => x.id === statusId) ?? startable.find((x) => x.isDefault);
  const [from, setFrom] = useState(prefill?.from ?? ''); const [to, setTo] = useState(prefill?.to ?? ''); const [rows, setRows] = useState<PlanRow[]>([]);
  const freeOf = useFree(base, from, to); const dates = planDates(from, to);
  const active = (types.data?.items ?? []).filter((x) => x.status === 'ACTIVE');
  const nameOf = (id: string) => { const x = active.find((y) => y.id === id); return x ? `${x.code} ${x.name}` : ''; };
  const chosen = rows.filter((r) => hasRooms(dates, r.nights));
  const ok = f.name.trim().length >= 2 && f.contactName.trim().length >= 2 && !!f.cutoffDate && dates.length > 0 && chosen.length > 0 && rows.every((r) => planOk(dates, r.nights, freeOf(r.roomTypeId)));
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const r = await a.run(() => api<{ id: string }>('POST', `${base}/groups`, { name: f.name, contactName: f.contactName, ...(f.contactPhone ? { contactPhone: f.contactPhone } : {}), cutoffDate: f.cutoffDate, ...(statusId ? { statusId } : {}), blocks: chosen.map((x) => ({ roomTypeId: x.roomTypeId, nights: nightsBody(dates, x.nights) })) }));
    if (r) onDone(r.id);
  };
  return (
    <Sheet title={t('grp.new')} onClose={onClose} wide>
      <form className="stack" onSubmit={submit}>
        <div className="grid2"><label>{t('grp.name')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={120} /></label><label>{t('grp.contact')}<input value={f.contactName} onChange={(e) => setF({ ...f, contactName: e.target.value })} maxLength={120} /></label></div>
        <div className="grid2"><label>{t('grp.phone')}<input value={f.contactPhone} onChange={(e) => setF({ ...f, contactPhone: e.target.value })} maxLength={30} dir="ltr" inputMode="tel" /></label><label>{t('grp.cutoff')}<input type="date" min={bd} max={from || undefined} value={f.cutoffDate} onChange={(e) => setF({ ...f, cutoffDate: e.target.value })} dir="ltr" /></label></div>
        <p className="muted small">{t('grp.cutoffHelp')}</p>
        {startable.length > 0 && <label>{t('gst.startIn')}<select value={start?.id ?? ''} onChange={(e) => setStatusId(e.target.value)}>{startable.map((x) => <option key={x.id} value={x.id}>{stName(x, locale)} · {x.holdsRooms ? t('gst.holds') : t('gst.notHolding')}</option>)}</select></label>}
        {start && !start.holdsRooms && <p className="muted small">{t('gst.askedOnlyHelp')}</p>}
        <h3>{t('gpl.roomsTitle')}</h3>
        <p className="muted small">{t('gpl.roomsHelp')}</p>
        <PlanRange from={from} to={to} min={bd} onChange={(a1, b1) => { setFrom(a1); setTo(b1); }} />
        {dates.length > 0 && <>
          {rows.map((r, i) => <RoomPlan key={r.roomTypeId} label={nameOf(r.roomTypeId)} dates={dates} value={r.nights} free={freeOf(r.roomTypeId)} firstOpen={bd}
            onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, nights: v } : x)))} onRemove={() => setRows(rows.filter((_, j) => j !== i))} />)}
          {active.some((x) => !rows.some((r) => r.roomTypeId === x.id)) && <label>{t('gpl.addType')}<select value="" onChange={(e) => { if (e.target.value) setRows([...rows, { roomTypeId: e.target.value, nights: {} }]); }}><option value="">—</option>{active.filter((x) => !rows.some((r) => r.roomTypeId === x.id)).map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></label>}
          {rows.length === 0 && <p className="muted small">{t('gpl.pickType')}</p>}
        </>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} /><NightsProblem nights={a.nights} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={a.busy || !ok}>{t('grp.create')}</button></div>
      </form>
    </Sheet>
  );
}

/** Change how many rooms a block holds each night, or add nights before or after it. */
function PlanSheet({ base, groupId, block, bd, onClose, onDone }: { base: string; groupId: string; block: Block; bd: string; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const a = useNightsAction();
  const [from, setFrom] = useState(block.arrival); const [to, setTo] = useState(block.departure);
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(block.plan.map((n) => [n.date, String(n.rooms)])));
  const freeOf = useFree(base, from, to); const dates = planDates(from, to); const free = freeOf(block.roomTypeId);
  const held = Object.fromEntries(block.plan.map((n) => [n.date, n.rooms])); const booked = Object.fromEntries(block.plan.map((n) => [n.date, n.booked]));
  const outside = block.plan.filter((n) => n.booked > 0 && !dates.includes(n.date));
  const open = dates.filter((d) => d >= bd);
  const ok = open.length > 0 && outside.length === 0 && planOk(dates, v, free, held, booked);
  const save = async () => { if (await a.run(() => api('PUT', `${base}/groups/${groupId}/blocks/${block.id}`, { nights: nightsBody(open, v) }))) onDone(); };
  return (
    <Sheet title={t('gpl.changeTitle', { type: block.roomType })} onClose={onClose} wide>
      <div className="stack">
        <p className="muted small">{t('gpl.changeHelp')}</p>
        <PlanRange from={from} to={to} min={block.arrival < bd ? block.arrival : bd} onChange={(a1, b1) => { setFrom(a1); setTo(b1); }} />
        <RoomPlan label={block.roomType} dates={dates} value={v} onChange={setV} free={free} held={held} booked={booked} firstOpen={bd} />
        {outside.length > 0 && <p className="error" role="alert">{t('gpl.bookedOutside', { dates: outside.map((n) => shortDate(n.date, locale)).join(', ') })}</p>}
        {ok && !hasRooms(dates, v) && <p className="warnbox">{t('gpl.allZero')}</p>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} /><NightsProblem nights={a.nights} />
        <div className="actions"><button onClick={onClose}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || !ok} onClick={() => void save()}>{t('gpl.save')}</button></div>
      </div>
    </Sheet>
  );
}

/** Another room type for the group: the group's dates to start with, rooms night by night. */
function AddBlockSheet({ base, groupId, bd, from0, to0, onClose, onDone }: { base: string; groupId: string; bd: string; from0: string; to0: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 300_000); const a = useNightsAction();
  const [from, setFrom] = useState(from0 < bd ? bd : from0); const [to, setTo] = useState(to0 > bd ? to0 : ''); const [typeId, setTypeId] = useState(''); const [v, setV] = useState<Record<string, string>>({});
  const freeOf = useFree(base, from, to); const dates = planDates(from, to);
  const active = (types.data?.items ?? []).filter((x) => x.status === 'ACTIVE'); const type = active.find((x) => x.id === typeId);
  const ok = !!type && hasRooms(dates, v) && planOk(dates, v, freeOf(typeId));
  const save = async () => { if (await a.run(() => api('POST', `${base}/groups/${groupId}/blocks`, { roomTypeId: typeId, nights: nightsBody(dates, v) }))) onDone(); };
  return (
    <Sheet title={t('gpl.addTitle')} onClose={onClose} wide>
      <div className="stack">
        <label>{t('grp.roomType')}<select value={typeId} onChange={(e) => setTypeId(e.target.value)}><option value="">—</option>{active.map((x) => <option key={x.id} value={x.id}>{x.code} {x.name}</option>)}</select></label>
        <PlanRange from={from} to={to} min={bd} onChange={(a1, b1) => { setFrom(a1); setTo(b1); }} />
        {type && dates.length > 0 && <RoomPlan label={`${type.code} ${type.name}`} dates={dates} value={v} onChange={setV} free={freeOf(typeId)} firstOpen={bd} />}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} /><NightsProblem nights={a.nights} />
        <div className="actions"><button onClick={onClose}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || !ok} onClick={() => void save()}>{t('gpl.add')}</button></div>
      </div>
    </Sheet>
  );
}

/** The rooms of one block, night by night: how many the group holds and how many guests took. */
function BlockNights({ b }: { b: Block }) {
  const { t, locale } = useT();
  const nights = b.plan.filter((n) => n.rooms > 0 || n.booked > 0);
  if (!nights.length) return null;
  return (
    <div className="tablewrap"><table className="nighttable small"><caption className="sr-only">{t('gpl.perNight', { type: b.roomType })}</caption>
      <thead><tr><th scope="col"><span className="sr-only">{t('gpl.night')}</span></th>{nights.map((n) => <th scope="col" key={n.date}>{weekday(n.date, locale)}<br />{shortDate(n.date, locale)}</th>)}</tr></thead>
      <tbody><tr><th scope="row">{t('gpl.held')}</th>{nights.map((n) => <td key={n.date} dir="ltr">{n.rooms}</td>)}</tr>
        <tr><th scope="row">{t('gpl.booked')}</th>{nights.map((n) => <td key={n.date} dir="ltr">{n.booked}</td>)}</tr></tbody></table></div>
  );
}

function GroupSheet({ id, base, bd, onClose }: { id: string; base: string; bd: string; onClose: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const d = useLive<Detail>(`${base}/groups/${id}`, 30_000);
  const [cancelling, setCancelling] = useState(false); const [rooming, setRooming] = useState(false); const [booking, setBooking] = useState<Block | null>(null); const [msg, setMsg] = useState<string | null>(null);
  const [planning, setPlanning] = useState<Block | null>(null); const [addingType, setAddingType] = useState(false);
  if (!d.data) return <Sheet title="…" onClose={onClose}><Waiting on={d} /></Sheet>;
  const g = d.data; const live = g.status === 'OPEN';
  return (
    <>
      <Sheet title={`${g.code} · ${g.name}`} onClose={onClose}>
        <p className="muted small">{g.contactName}{g.contactPhone ? ` · ${g.contactPhone}` : ''} · {t('grp.cutoff')}: <span dir="ltr">{g.cutoffDate}</span></p>
        <p><strong>{t('grp.pickup')}:</strong> {g.summary.roomNightsPickedUp} / {g.summary.roomNightsHeld} {t('grp.roomNights')} ({g.summary.pickupPct}%) · {t('grp.waiting')}: {g.summary.roomNightsWaiting} · {t('grp.released')}: {g.summary.roomNightsReleased}</p>
        {msg && <p className="okbox" role="status">{msg}</p>}
        <GroupStatusPanel base={base} groupId={id} status={g.blockStatus} holds={g.holdsRooms} lostReason={g.lostReason} live={live} onDone={(m) => { setMsg(m); d.reload(); }} />
        <ul className="plain stack">{g.blocks.map((b) => <li key={b.id} className={`card inner stack${b.releasedAt ? ' muted' : ''}`}>
          <div className="row between wrap"><strong>{b.roomType}</strong><span className="small"><span dir="ltr">{b.arrival} → {b.departure}</span> · {t('gpl.peak', { n: b.rooms })} · {t('grp.pickup')}: {b.pickedNights} / {b.roomNights}{b.releasedAt ? ` · ${t('grp.released')}` : ''}</span></div>
          <BlockNights b={b} />
          {live && !b.releasedAt ? <GroupRate key={`${b.id}:${b.rate?.amount ?? ''}`} base={base} groupId={id} blockId={b.id} rate={b.rate} onDone={() => d.reload()} /> : b.rate && <p className="small">{t('sb.groupRate')}: <span dir="ltr">{b.rate.amount}</span></p>}
          {live && !b.releasedAt && <div className="actions">
            {can('reservation.create') && g.holdsRooms && b.waitingNights > 0 && <button onClick={() => setBooking(b)}>{t('grp.bookRoom')}</button>}
            {can('reservation.modify') && b.departure > bd && <button onClick={() => setPlanning(b)}>{t('gpl.change')}</button>}
          </div>}
        </li>)}</ul>
        {live && can('reservation.create') && <div className="actions"><button onClick={() => setAddingType(true)}>{t('gpl.addType')}</button></div>}
        {(live || g.wash.length > 0) && <WashPlan base={base} groupId={id} wash={g.wash} cutoff={g.cutoffDate} bd={bd} holds={g.holdsRooms} live={live} onDone={(m) => { setMsg(m); d.reload(); }} />}
        <GroupRooms base={base} groupId={id} onChange={() => d.reload()} />
        <GroupBill groupId={id} base={base} onChange={() => { d.reload(); }} />
        <GroupLetters base={base} groupId={id} letters={g.letters} live={live} lost={!!g.blockStatus?.lost} onDone={(m) => { setMsg(m); d.reload(); }} />
        <h3>{t('grp.bookings')}</h3>
        {g.reservations.length === 0 ? <p className="muted">{t('grp.noBookings')}</p> : <ul>{g.reservations.map((r) => <li key={r.id}><Link to={`/reservations/${r.id}`} dir="ltr">{r.confirmationNo}</Link> · {r.guest} · {r.rooms} · {t(`rs.${r.status}` as Key)}</li>)}</ul>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {live && <div className="actions">
          {can('reservation.create') && g.holdsRooms && <button onClick={() => setRooming(true)}>{t('rl.open')}</button>}
          {can('reservation.modify') && <button disabled={busy || g.summary.roomNightsWaiting === 0} onClick={async () => { const r = await run(() => api<{ releasedRoomNights: number }>('POST', `${base}/groups/${id}/release`)); if (r) { setMsg(t('grp.releasedMsg', { n: r.releasedRoomNights })); d.reload(); } }}>{t('grp.release')}</button>}
          {can('reservation.cancel') && <button disabled={busy} onClick={() => setCancelling(true)}>{t('grp.cancel')}</button>}
        </div>}
      </Sheet>
      {cancelling && <CancelGroupSheet base={base} id={id} live={g.reservations.filter((r) => ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(r.status))} onClose={() => setCancelling(false)} onDone={onClose} />}
      {rooming && <RoomingList groupId={id} base={base} onClose={() => setRooming(false)} onDone={() => d.reload()} />}
      {booking && <NewBooking groupId={id} initial={{ arrival: firstOpenNight(booking, bd), roomTypeId: booking.roomTypeId }} businessDate={bd} onClose={() => { setBooking(null); d.reload(); }} onOpenReservation={() => { setBooking(null); d.reload(); }} />}
      {planning && <PlanSheet base={base} groupId={id} block={planning} bd={bd} onClose={() => setPlanning(null)} onDone={() => { setPlanning(null); setMsg(t('gpl.saved')); d.reload(); }} />}
      {addingType && <AddBlockSheet base={base} groupId={id} bd={bd} from0={g.blocks.reduce((m, b) => (!b.releasedAt && (!m || b.arrival < m) ? b.arrival : m), '')} to0={g.blocks.reduce((m, b) => (!b.releasedAt && b.departure > m ? b.departure : m), '')} onClose={() => setAddingType(false)} onDone={() => { setAddingType(false); setMsg(t('gpl.saved')); d.reload(); }} />}
    </>
  );
}

interface Bill { group: { id: string; code: string; name: string; status: string }; folio: { id: string; folioNo: string; status: string; balance: string; moved: string } | null;
  members: Array<{ reservationId: string; confirmationNo: string; guest: string; status: string; owes: string }>; transfers: Array<{ id: string; confirmationNo: string; guest: string; amount: string; reversed: boolean }>; payments: Array<{ id: string; receiptNo: string | null; kind: string; method: string; status: string; amount: string }> }

/** One bill for the whole group: move each guest's bill onto it, and the group pays it once. */
function GroupBill({ groupId, base, onChange }: { groupId: string; base: string; onChange: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const b = useLive<Bill>(`${base}/groups/${groupId}/bill`, 20_000); const inv = useLive<{ items: Array<{ id: string; number: string; guest: string; confirmationNo: string; total: string; docType: string; credited: boolean }>; invoicedTotal: string }>(`${base}/groups/${groupId}/bill/invoices`, 30_000);
  const [pick, setPick] = useState<{ reservationId: string; guest: string; items: Array<{ id: string; date: string; description: string; total: string; status: 'FREE' | 'MOVED' | 'INVOICED' }>; chosen: Record<string, boolean> } | null>(null); const [paying, setPaying] = useState(false); const [msg, setMsg] = useState<string | null>(null); const [msg2, setMsg2] = useState<string | null>(null);
  if (!b.data) return <Waiting on={b} />;
  const d = b.data; const post = can('folio.post'); const open = d.folio?.status === 'OPEN'; const done = () => { b.reload(); onChange(); };
  return (
    <section className="stack" aria-label={t('gb.title')}>
      <h3>{t('gb.title')}</h3><p className="muted small">{t('gb.help')}</p>
      {msg && <p className="okbox" role="status">{msg}</p>}
      {!d.folio ? (post && d.group.status === 'OPEN' ? <div className="actions"><button disabled={busy} onClick={async () => { if (await run(() => api('POST', `${base}/groups/${groupId}/bill`))) done(); }}>{t('gb.open')}</button></div> : <p className="muted">{t('gb.none')}</p>) : (<>
        <p><strong dir="ltr">{d.folio.folioNo}</strong> · <Badge tone={open ? 'warn' : 'neutral'}>{open ? t('gb.st.OPEN') : t('gb.st.CLOSED')}</Badge> · {t('gb.balance')}: <strong dir="ltr">{d.folio.balance}</strong></p>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('sd.guest')}</th><th scope="col">{t('gb.owes')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
          <tbody>{d.members.map((m) => <tr key={m.reservationId}><th scope="row">{m.guest} <span className="muted small" dir="ltr">{m.confirmationNo}</span></th><td dir="ltr">{m.owes}</td><td>{post && open && Number(m.owes) > 0 && <button className="link" disabled={busy} onClick={async () => { setMsg(null); if (await run(() => api('POST', `${base}/groups/${groupId}/bill/transfers`, { reservationId: m.reservationId }))) done(); }}>{t('gb.move')}</button>}{post && open && <> <button className="link" disabled={busy} onClick={async () => { setMsg(null); const r = await run(() => api<{ items: NonNullable<typeof pick>['items'] }>('GET', `${base}/groups/${groupId}/bill/items?reservationId=${m.reservationId}`)); if (r) setPick({ reservationId: m.reservationId, guest: m.guest, items: r.items, chosen: {} }); }}>{t('gb.choose')}</button></>}</td></tr>)}</tbody></table></div>
        {d.transfers.length > 0 && <ul>{d.transfers.map((x) => <li key={x.id} className={x.reversed ? 'muted' : ''}>{x.guest} <span dir="ltr">({x.confirmationNo})</span> · <span dir="ltr">{x.amount}</span>{x.reversed ? ` · ${t('gb.takenBack')}` : post && open && <> <button className="link" disabled={busy} onClick={async () => { const r = window.prompt(t('gb.undoWhy')); if (r && r.trim().length >= 3 && await run(() => api('POST', `${base}/groups/${groupId}/bill/transfers/${x.id}/undo`, { reason: r.trim() }))) done(); }}>{t('gb.undo')}</button></>}</li>)}</ul>}
        {d.payments.length > 0 && <><h4>{t('gb.payments')}</h4><ul>{d.payments.map((p) => <li key={p.id}><span dir="ltr">{p.receiptNo ?? ''}</span> · {t(`pay.m.${p.method}` as never)} · <span dir="ltr">{p.amount}</span></li>)}</ul></>}
        <h4>{t('gb.invoices')}</h4>
        {inv.data && inv.data.items.length > 0 ? <><ul>{inv.data.items.map((x) => <li key={x.id} className={x.credited ? 'muted' : ''}><a href={`${base}/invoices/${x.id}/print`} target="_blank" rel="noreferrer" dir="ltr">{x.number}</a> · {x.guest} · <span dir="ltr">{x.total}</span>{x.credited ? ` · ${t('gb.credited')}` : ''}</li>)}</ul><p className="muted small">{t('gb.invoicedTotal')}: <span dir="ltr">{inv.data.invoicedTotal}</span></p></> : <p className="muted small">{t('gb.noInvoices')}</p>}
        {msg2 && <p className="okbox" role="status">{msg2}</p>}
        <div className="actions">{can('invoice.issue') && <button className="primary" disabled={busy} onClick={async () => { setMsg2(null); const r = await run(() => api<{ number: string; total: string; guests: number; waiting: string[] }>('POST', `${base}/groups/${groupId}/bill/invoice`, {})); if (r) { setMsg2(`${t('gb.oneIssued', { number: r.number, total: r.total })}${r.waiting.length ? ` ${t('gb.waiting')}: ${r.waiting.join(', ')}` : ''}`); inv.reload(); } }}>{t('gb.issueOne')}</button>}{can('invoice.issue') && <button disabled={busy} onClick={async () => { setMsg2(null); const r = await run(() => api<{ issued: unknown[]; skipped: Array<{ confirmationNo: string; reason: string }> }>('POST', `${base}/groups/${groupId}/bill/invoices`, {})); if (r) { setMsg2(`${t('gb.issued', { n: r.issued.length })}${r.skipped.length ? ` ${t('gb.skipped')}: ${r.skipped.map((x) => `${x.confirmationNo} (${t(`gb.why.${x.reason}` as never) === `gb.why.${x.reason}` ? x.reason : t(`gb.why.${x.reason}` as never)})`).join(', ')}` : ''}`); inv.reload(); } }}>{t('gb.issueAll')}</button>}<a className="button" href={`${base}/groups/${groupId}/bill/statement`} target="_blank" rel="noreferrer">{t('gb.statement')}</a></div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {open && <div className="actions">{can('payment.take') && <button className="primary" onClick={() => setPaying(true)}>{t('gb.takePayment')}</button>}{post && <button disabled={busy || Number(d.folio.balance) !== 0} title={Number(d.folio.balance) !== 0 ? t('gb.closeNeedsZero') : undefined} onClick={async () => { if (await run(() => api('POST', `${base}/folios/${d.folio!.id}/close`, {}))) done(); }}>{t('gb.close')}</button>}</div>}
        {pick && (
          <Sheet title={`${pick.guest} · ${t('gb.choose')}`} onClose={() => setPick(null)}>
            <p className="muted small">{t('gb.chooseHelp')}</p>
            {pick.items.length === 0 ? <p className="muted">{t('gb.noCharges')}</p> : <ul>{pick.items.map((x) => <li key={x.id}><label><input type="checkbox" disabled={x.status !== 'FREE'} checked={!!pick.chosen[x.id]} onChange={(e) => setPick({ ...pick, chosen: { ...pick.chosen, [x.id]: e.target.checked } })} /> <span dir="ltr">{x.date}</span> · {x.description} · <span dir="ltr">{x.total}</span>{x.status !== 'FREE' && <> <Badge tone="neutral">{t(`gb.item.${x.status}` as never)}</Badge></>}</label></li>)}</ul>}
            <p><strong>{t('gb.selected')}:</strong> <span dir="ltr">{(pick.items.filter((x) => pick.chosen[x.id]).reduce((a, x) => a + Math.round(Number(x.total) * 100), 0) / 100).toFixed(2)}</span></p>
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button onClick={() => setPick(null)}>{t('common.cancel')}</button><button className="primary" disabled={busy || !pick.items.some((x) => pick.chosen[x.id])} onClick={async () => { if (await run(() => api('POST', `${base}/groups/${groupId}/bill/transfers`, { reservationId: pick.reservationId, postingIds: pick.items.filter((x) => pick.chosen[x.id]).map((x) => x.id) }))) { setPick(null); done(); } }}>{t('gb.moveSelected')}</button></div>
          </Sheet>)}
        {paying && <PaymentSheet folioId={d.folio.id} balance={{ amount: d.folio.balance, currency: '' }} onDone={() => { done(); }} onClose={() => setPaying(false)} />}
      </>)}
    </section>
  );
}

interface RlRow { row: number; status: 'OK' | 'INVALID'; errors: string[]; guest?: 'NEW' | 'EXISTING'; existing?: { id: string; name: string }; sharedWith?: string; fullName?: string; roomType?: string; arrival?: string; departure?: string }
interface RlResult { summary: { total: number; ok: number; invalid: number; newGuests: number; existingGuests: number; roomNights: number; roomsAssigned?: number }; rows: RlRow[]; booked?: Array<{ row: number; guest: string; confirmationNo: string; room?: string | null }> }

/** Fill the group from a rooming list: paste the sheet (or open a CSV), see what each row will do against the block, then book everyone at once — or nobody. */
function RoomingList({ groupId, base, onClose, onDone }: { groupId: string; base: string; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const { busy, problem, run, clear } = useAction(); const [text, setText] = useState(''); const [preview, setPreview] = useState<RlResult | null>(null); const [done, setDone] = useState<RlResult | null>(null); const key = useState(newKey)[0];
  const parsed = tableToRows('rooming', parseTable(text)); const reset = () => { setPreview(null); setDone(null); clear(); };
  const check = async () => { const r = await run(() => api<RlResult>('POST', `${base}/groups/${groupId}/rooming-list/preview`, { rows: parsed.rows })); if (r) setPreview(r); };
  const commit = async () => { const r = await run(() => api<RlResult>('POST', `${base}/groups/${groupId}/rooming-list`, { rows: parsed.rows }, { 'idempotency-key': key })); if (r) { setDone(r); setPreview(null); onDone(); } };
  const label = (e: string) => t(`rl.e.${e}` as never) === `rl.e.${e}` ? e : t(`rl.e.${e}` as never, { eg: dateExample() });
  // the month in words, so that 12/11 read the wrong way round is seen before anyone is booked
  const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const who = (r: RlRow) => (r.sharedWith ? t('rlp.shared', { name: r.sharedWith }) : r.existing ? t('rlp.onFile', { name: r.existing.name }) : r.guest === 'EXISTING' ? t('rlp.again') : '');
  const res = done ?? preview;
  return (
    <Sheet title={t('rl.title')} onClose={onClose} wide>
      <p className="muted small">{t('rl.help')}</p><p className="muted small" dir="ltr">{FIELDS.rooming.join(' · ')}</p>
      <div className="row"><input type="file" accept=".csv,.tsv,.txt,text/csv" aria-label={t('imp.file')} onChange={(e) => { const f = e.target.files?.[0]; if (f) void f.text().then((x) => { setText(x); reset(); }); }} />
        <a className="button" href={`data:text/csv;charset=utf-8,${encodeURIComponent(templateCsv('rooming'))}`} download="rooming-list-template.csv">{t('imp.template')}</a></div>
      <textarea rows={8} value={text} dir="ltr" placeholder={t('imp.paste')} onChange={(e) => { setText(e.target.value); reset(); }} style={{ width: '100%', fontFamily: 'monospace' }} />
      {text.trim() && <p className="muted small">{t('imp.read', { n: parsed.rows.length })}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button disabled={busy || parsed.rows.length === 0} onClick={check}>{t('imp.check')}</button>{preview && !done && <button className="primary" disabled={busy || preview.summary.invalid > 0} onClick={commit}>{t('rl.book', { n: preview.summary.ok })}</button>}</div>
      {res && (<div className="card stack small">
        {done ? <strong className="ok">✓ {t('rl.done', { n: done.booked?.length ?? 0 })}</strong> : <strong>{preview!.summary.invalid > 0 ? t('rl.fix', { n: preview!.summary.invalid }) : t('rl.ready', { n: preview!.summary.ok, nights: preview!.summary.roomNights })}</strong>}
        {!done && <p className="muted">{t('rl.guests', { a: res.summary.newGuests, b: res.summary.existingGuests })}{res.summary.roomsAssigned ? ` ${t('rl.roomsAssigned', { n: res.summary.roomsAssigned })}` : ''}</p>}
        <ul className="plain">{(done ? [] : res.rows.filter((r) => r.status === 'INVALID')).slice(0, 100).map((r) => <li key={r.row} className="row between"><span>{t('imp.row', { n: r.row })}</span><span className="muted">{r.errors.map(label).join(' · ')}</span></li>)}</ul>
        {!done && <ul className="plain" aria-label={t('rl.title')}>{res.rows.filter((r) => r.status === 'OK').map((r) => <li key={r.row}><strong>{r.fullName}</strong> · {r.roomType} · {day(r.arrival!)} → {day(r.departure!)}{who(r) && <p className={r.sharedWith ? 'warnbox small' : 'muted'}>{who(r)}</p>}</li>)}</ul>}
        {done?.booked && <ul>{done.booked.map((b) => <li key={b.row}>{b.guest} <span dir="ltr" className="muted">{b.confirmationNo}</span>{b.room && <> · {t('rl.room', { n: b.room })}</>}</li>)}</ul>}
      </div>)}
    </Sheet>
  );
}

/** Cancel a whole group: every booking made for it that has not arrived is cancelled with it, under one reason, and all its rooms go back on sale. All or nothing. */
function CancelGroupSheet({ base, id, live, onClose, onDone }: { base: string; id: string; live: Array<{ id: string; confirmationNo: string; guest: string; rooms: string | number; status: string }>; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const [code, setCode] = useState<ReasonCode | ''>(''); const [initiator, setInitiator] = useState<Initiator>('GUEST'); const [note, setNote] = useState(''); const [waive, setWaive] = useState(false);
  const pick = (c: ReasonCode | '') => { setCode(c); if (c) setInitiator(REASON_INITIATOR[c]); };
  const text = note.trim() || (code ? REASON_NOTE[code] : '');
  const go = async () => { if (await run(() => withStepUp(() => api('POST', `${base}/groups/${id}/cancel`, { cancelBookings: true, reason: text, ...(code ? { code } : {}), initiator, waiveFee: waive })))) onDone(); };
  return (
    <Sheet title={t('grp.cancelTitle')} onClose={onClose}>
      <div className="stack">
        {live.length > 0 ? <><p>{t('grp.cancelAll', { n: live.length })}</p>
          <ul>{live.map((r) => <li key={r.id}><span dir="ltr">{r.confirmationNo}</span> · {r.guest} · {r.rooms} · {r.status}</li>)}</ul></> : <p>{t('grp.cancelEmpty')}</p>}
        {live.length > 0 && <>
          <label>{t('cr.reason')}<select value={code} onChange={(e) => pick(e.target.value as ReasonCode | '')}><option value="">—</option>{CANCEL_REASONS.map((c) => <option key={c} value={c}>{t(`cr.${c}` as Key)}</option>)}</select></label>
          <label>{t('cr.startedBy')}<select value={initiator} onChange={(e) => setInitiator(e.target.value as Initiator)}>{INITIATORS.map((x) => <option key={x} value={x}>{t(`cr.i.${x}` as Key)}</option>)}</select></label>
          <label>{t('common.note')}{code && code !== 'OTHER' ? ` (${t('common.optional')})` : ''}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
          {can('reservation.waive_fee') && <label className="check"><input type="checkbox" checked={waive} onChange={(e) => setWaive(e.target.checked)} /> {t('grp.waive')}</label>}</>}
        <StepUpSlot />
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || (live.length > 0 && (!code || (code === 'OTHER' && note.trim().length < 3)))} onClick={() => void go()}>{t('grp.cancelConfirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}
