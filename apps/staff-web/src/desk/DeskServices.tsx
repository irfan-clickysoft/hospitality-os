import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, dateTime, shortDate } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Banner, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import type { ReservationDetail } from './types.js';

// Phase 1, work package A2: messages for guests, wake-up calls, traces for departments, and files kept with a booking.

type How = 'IN_PERSON' | 'PHONE' | 'WHATSAPP' | 'NOTE';
interface Message { id: string; reservationId: string; confirmationNo: string; guest: string; lineId: string | null; room: string | null; fromName: string; fromContact: string | null; message: string; takenBy: string | null; takenAt: string; delivered: { how: How; by: string | null; at: string } | null }
interface Call { id: string; reservationId: string; lineId: string; confirmationNo: string; guest: string; room: string | null; at: string; note: string | null; bookedBy: string | null; due: boolean; closed: { outcome: 'ANSWERED' | 'NO_ANSWER' | 'CANCELLED'; note: string | null; by: string | null; at: string } | null }
export type Dept = 'FRONT_DESK' | 'HOUSEKEEPING' | 'KITCHEN' | 'MAINTENANCE' | 'CASHIER';
interface Trace { id: string; department: Dept; dueDate: string; message: string; reservationId: string | null; confirmationNo: string | null; guest: string | null; room: string | null; addedBy: string | null; addedAt: string; done: { by: string | null; at: string; note: string | null } | null }
type FileKind = 'COMPANY_LETTER' | 'VOUCHER' | 'ID_COPY' | 'OTHER';
interface BookingFile { id: string; kind: FileKind; name: string; contentType: string; sizeBytes: number; addedBy: string | null; addedAt: string }

const HOWS: How[] = ['IN_PERSON', 'PHONE', 'WHATSAPP', 'NOTE'];
export const DEPTS: Dept[] = ['FRONT_DESK', 'HOUSEKEEPING', 'KITCHEN', 'MAINTENANCE', 'CASHIER'];
/** The same permissions the server checks: who reads a department's list, and who marks its traces done or keeps reminders of its own. */
export const DEPT: Record<Dept, { slug: string; view: string; work: string }> = {
  FRONT_DESK: { slug: 'front-desk', view: 'reservation.view', work: 'frontdesk.check_in' },
  HOUSEKEEPING: { slug: 'housekeeping', view: 'housekeeping.view', work: 'housekeeping.update' },
  KITCHEN: { slug: 'kitchen', view: 'fnb.order', work: 'fnb.order' },
  MAINTENANCE: { slug: 'maintenance', view: 'maintenance.view', work: 'maintenance.work' },
  CASHIER: { slug: 'cashier', view: 'folio.view', work: 'folio.post' },
};
const KINDS: FileKind[] = ['COMPANY_LETTER', 'VOUCHER', 'ID_COPY', 'OTHER'];
const CLOSED = ['CHECKED_OUT', 'CANCELLED', 'NO_SHOW'];
const usePid = () => useAuth().property!.id;

// ───────────── messages ─────────────
function DeliverButtons({ m, onDone }: { m: Message; onDone: () => void }) {
  const { t } = useT(); const pid = usePid(); const a = useAction();
  const [how, setHow] = useState<How>('IN_PERSON');
  return (<span className="actions">
    <select aria-label={t('gm.how')} value={how} onChange={(e) => setHow(e.target.value as How)}>{HOWS.map((h) => <option key={h} value={h}>{t(`gm.h.${h}` as Key)}</option>)}</select>
    <button className="primary" disabled={a.busy} onClick={async () => { await a.run(() => api('POST', `/v1/properties/${pid}/reservations/${m.reservationId}/messages/${m.id}/deliver`, { how })); onDone(); }}>{t('gm.deliver')}</button>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
  </span>);
}
function MessageLine({ m, showGuest, onDone }: { m: Message; showGuest?: boolean; onDone: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  return (<li className="card inner stack">
    <div className="row between"><span>{showGuest && <><strong>{m.room ? t('gm.room', { room: m.room }) : m.confirmationNo}</strong> · <Link to={`/reservations/${m.reservationId}`}>{m.guest}</Link> · </>}{t('gm.from', { name: m.fromName })}{m.fromContact && <span className="muted small" dir="ltr"> {m.fromContact}</span>}</span>
      {m.delivered ? <StatusBadge tone="ok" icon="check">{t('gm.delivered')}</StatusBadge> : <StatusBadge tone="warn" icon="alert">{t('gm.waiting')}</StatusBadge>}</div>
    <p>{m.message}</p>
    <p className="muted small">{t('gm.takenBy', { name: m.takenBy ?? '—', at: dateTime(m.takenAt, locale, property!.timezone) })}{m.delivered && <> · {t('gm.deliveredBy', { name: m.delivered.by ?? '—', how: t(`gm.h.${m.delivered.how}` as Key), at: dateTime(m.delivered.at, locale, property!.timezone) })}</>}</p>
    {!m.delivered && can('frontdesk.check_in') && <DeliverButtons m={m} onDone={onDone} />}
  </li>);
}

/** On the booking's page: messages taken for the guest, and a way to take one. */
export function MessagesBlock({ r }: { r: ReservationDetail }) {
  const { t } = useT(); const pid = usePid(); const { can } = useAuth(); const a = useAction();
  const list = useLive<{ items: Message[] }>(`/v1/properties/${pid}/reservations/${r.id}/messages`, 60_000);
  const [f, setF] = useState({ fromName: '', fromContact: '', message: '', lineId: '' });
  const mayTake = can('frontdesk.check_in') && !CLOSED.includes(r.status);
  const items = list.data?.items ?? [];
  if (items.length === 0 && !mayTake) return null;
  const lines = r.lines.filter((l) => !CLOSED.includes(l.status));
  const take = async () => { if (await a.run(() => api('POST', `/v1/properties/${pid}/reservations/${r.id}/messages`, { fromName: f.fromName.trim(), message: f.message.trim(), ...(f.fromContact.trim() ? { fromContact: f.fromContact.trim() } : {}), ...(f.lineId ? { lineId: f.lineId } : {}) }))) { setF({ fromName: '', fromContact: '', message: '', lineId: '' }); list.reload(); } };
  return (<section className="block" aria-labelledby="h-msgs"><h2 id="h-msgs">{t('gm.title')}</h2>
    {items.length === 0 ? <p className="muted small">{t('gm.none')}</p> : <ul className="plain stack">{items.map((m) => <MessageLine key={m.id} m={m} onDone={list.reload} />)}</ul>}
    {mayTake && <details><summary>{t('gm.take')}</summary><div className="stack">
      <div className="grid2"><label>{t('gm.fromName')}<input value={f.fromName} onChange={(e) => setF({ ...f, fromName: e.target.value })} /></label><label>{t('gm.fromContact')} ({t('common.optional')})<input value={f.fromContact} onChange={(e) => setF({ ...f, fromContact: e.target.value })} dir="ltr" /></label></div>
      {lines.length > 1 && <label>{t('d.room')}<select value={f.lineId} onChange={(e) => setF({ ...f, lineId: e.target.value })}><option value="">{t('gm.anyRoom')}</option>{lines.map((l) => <option key={l.id} value={l.id}>{l.assignedRoom?.number ?? `${l.lineNo}. ${l.roomType.name}`}</option>)}</select></label>}
      <label>{t('gm.message')}<textarea rows={3} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || f.fromName.trim().length < 1 || f.message.trim().length < 2} onClick={take}>{t('gm.save')}</button></div>
    </div></details>}
  </section>);
}

// ───────────── wake-up calls ─────────────
function RecordCall({ c, onDone }: { c: Call; onDone: () => void }) {
  const { t } = useT(); const pid = usePid(); const a = useAction();
  const rec = async (outcome: 'ANSWERED' | 'NO_ANSWER' | 'CANCELLED') => { await a.run(() => api('POST', `/v1/properties/${pid}/wake-up-calls/${c.id}/record`, { outcome })); onDone(); };
  return (<span className="actions">
    <button className="primary" disabled={a.busy} onClick={() => void rec('ANSWERED')}>{t('wu.answered')}</button>
    <button disabled={a.busy} onClick={() => void rec('NO_ANSWER')}>{t('wu.noAnswer')}</button>
    <button disabled={a.busy} onClick={() => void rec('CANCELLED')}>{t('wu.cancel')}</button>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
  </span>);
}
function CallLine({ c, showGuest, onDone }: { c: Call; showGuest?: boolean; onDone: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  return (<li className="row between wrap">
    <span><strong dir="ltr">{dateTime(c.at, locale, property!.timezone)}</strong>{showGuest && <> · {c.room ? t('gm.room', { room: c.room }) : c.confirmationNo} · <Link to={`/reservations/${c.reservationId}`}>{c.guest}</Link></>}{c.note && <span className="muted small"> · {c.note}</span>}
      {c.closed ? <> <StatusBadge tone={c.closed.outcome === 'ANSWERED' ? 'ok' : 'info'} icon="check">{t(`wu.o.${c.closed.outcome}` as Key)}</StatusBadge> <span className="muted small">{c.closed.by}</span></> : c.due ? <> <StatusBadge tone="danger" icon="alert">{t('wu.due')}</StatusBadge></> : null}</span>
    {!c.closed && can('frontdesk.check_in') && <RecordCall c={c} onDone={onDone} />}
  </li>);
}

/** On the booking's page: the guest's wake-up calls, and a way to book one. */
export function WakeUpBlock({ r, businessDate }: { r: ReservationDetail; businessDate: string }) {
  const { t } = useT(); const pid = usePid(); const { can } = useAuth(); const a = useAction();
  const list = useLive<{ items: Call[] }>(`/v1/properties/${pid}/reservations/${r.id}/wake-up-calls`, 60_000);
  const lines = r.lines.filter((l) => l.status === 'CHECKED_IN' || l.status === 'CONFIRMED' || l.status === 'OPTION');
  const [lineId, setLineId] = useState(lines[0]?.id ?? ''); const [date, setDate] = useState(addDays(businessDate, 1)); const [time, setTime] = useState('07:00'); const [note, setNote] = useState('');
  const may = can('frontdesk.check_in') && lines.length > 0;
  const items = list.data?.items ?? [];
  if (items.length === 0 && !may) return null;
  const line = lines.find((l) => l.id === lineId) ?? lines[0];
  const save = async () => { if (line && await a.run(() => api('POST', `/v1/properties/${pid}/reservations/${r.id}/rooms/${line.id}/wake-up-calls`, { date, time, ...(note.trim() ? { note: note.trim() } : {}) }))) { setNote(''); list.reload(); } };
  return (<section className="block" aria-labelledby="h-wake"><h2 id="h-wake">{t('wu.title')}</h2>
    {items.length === 0 ? <p className="muted small">{t('wu.none')}</p> : <ul className="plain stack">{items.map((c) => <CallLine key={c.id} c={c} onDone={list.reload} />)}</ul>}
    {may && line && <details><summary>{t('wu.book')}</summary><div className="stack">
      {lines.length > 1 && <label>{t('d.room')}<select value={line.id} onChange={(e) => setLineId(e.target.value)}>{lines.map((l) => <option key={l.id} value={l.id}>{l.assignedRoom?.number ?? `${l.lineNo}. ${l.roomType.name}`}</option>)}</select></label>}
      <div className="grid2"><label>{t('wu.date')}<input type="date" value={date} min={line.arrival > businessDate ? line.arrival : businessDate} max={line.departure} onChange={(e) => setDate(e.target.value)} dir="ltr" /></label>
        <label>{t('wu.time')}<input type="time" value={time} onChange={(e) => setTime(e.target.value)} dir="ltr" /></label></div>
      <label>{t('common.note')} ({t('common.optional')})<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !date || !time} onClick={save}>{t('wu.save')}</button></div>
    </div></details>}
  </section>);
}

/** Calls whose time has come, for whoever is at the desk: on Today and on Guest services. */
export function WakeUpDue() {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const list = useLive<{ items: Call[] }>(property && can('frontdesk.check_in') ? `/v1/properties/${property.id}/wake-up-calls` : null, 60_000);
  const due = (list.data?.items ?? []).filter((c) => c.due && !c.closed);
  if (due.length === 0) return null;
  return (<Banner level="BLOCKER" title={t('wu.dueTitle', { n: due.length })}>
    <ul className="plain stack">{due.map((c) => <li key={c.id}><strong dir="ltr">{dateTime(c.at, locale, property!.timezone)}</strong> · {c.room ? t('gm.room', { room: c.room }) : c.confirmationNo} · {c.guest}{c.note ? ` · ${c.note}` : ''} <RecordCall c={c} onDone={list.reload} /></li>)}</ul>
  </Banner>);
}

// ───────────── traces ─────────────
function TraceLine({ x, dept, showBooking, onDone }: { x: Trace; dept?: Dept; showBooking?: boolean; onDone: () => void }) {
  const { t, locale } = useT(); const pid = usePid(); const { can } = useAuth(); const a = useAction(); const [note, setNote] = useState('');
  const work = dept && can(DEPT[dept].work);
  return (<li className="card inner stack">
    <div className="row between"><span><StatusBadge tone="info" icon="info">{t(`tr.d.${x.department}` as Key)}</StatusBadge> <span className="muted small">{shortDate(x.dueDate, locale)}</span>{showBooking && x.reservationId && <> · {x.room ? t('gm.room', { room: x.room }) : ''} <Link to={`/reservations/${x.reservationId}`} dir="ltr">{x.confirmationNo}</Link> {x.guest}</>}</span>
      {x.done ? <StatusBadge tone="ok" icon="check">{t('tr.done')}</StatusBadge> : null}</div>
    <p>{x.message}</p>
    <p className="muted small">{x.addedBy ? t('tr.addedBy', { name: x.addedBy }) : t('tr.addedAuto')}{x.done && <> · {t('tr.doneBy', { name: x.done.by ?? '—' })}{x.done.note ? `: ${x.done.note}` : ''}</>}</p>
    {!x.done && (work || (!dept && can('reservation.modify'))) && <div className="actions wrap">
      {work && <><input aria-label={t('tr.doneNote')} placeholder={t('tr.doneNote')} value={note} onChange={(e) => setNote(e.target.value)} /><button className="primary" disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `/v1/properties/${pid}/traces/${DEPT[dept].slug}/${x.id}/done`, note.trim() ? { note: note.trim() } : {}))) onDone(); }}>{t('tr.markDone')}</button></>}
      {!dept && can('reservation.modify') && <button disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `/v1/properties/${pid}/traces/${x.id}/remove`, {}))) onDone(); }}>{t('alert.remove')}</button>}
    </div>}
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
  </li>);
}

/** On the booking's page: instructions for departments on given days ("cot in the room on the 5th", "cake at 8 on the 6th"). */
export function TracesBlock({ r, businessDate }: { r: ReservationDetail; businessDate: string }) {
  const { t } = useT(); const pid = usePid(); const { can } = useAuth(); const a = useAction();
  const list = useLive<{ items: Trace[] }>(`/v1/properties/${pid}/reservations/${r.id}/traces`, 60_000);
  const first = r.lines.map((l) => l.arrival).sort()[0] ?? businessDate;
  const [dept, setDept] = useState<Dept>('HOUSEKEEPING'); const [due, setDue] = useState(first > businessDate ? first : businessDate); const [message, setMessage] = useState('');
  const may = can('reservation.modify') && !CLOSED.includes(r.status);
  const items = list.data?.items ?? [];
  if (items.length === 0 && !may) return null;
  const save = async () => { if (await a.run(() => api('POST', `/v1/properties/${pid}/traces`, { department: dept, dueDate: due, message: message.trim(), reservationId: r.id }))) { setMessage(''); list.reload(); } };
  return (<section className="block" aria-labelledby="h-traces"><h2 id="h-traces">{t('tr.title')}</h2>
    {items.length === 0 ? <p className="muted small">{t('tr.none')}</p> : <ul className="plain stack">{items.map((x) => <TraceLine key={x.id} x={x} onDone={list.reload} />)}</ul>}
    {may && <details><summary>{t('tr.add')}</summary><div className="stack">
      <p className="muted small">{t('tr.intro')}</p>
      <div className="grid2"><label>{t('tr.dept')}<select value={dept} onChange={(e) => setDept(e.target.value as Dept)}>{DEPTS.map((d) => <option key={d} value={d}>{t(`tr.d.${d}` as Key)}</option>)}</select></label>
        <label>{t('tr.on')}<input type="date" value={due} min={businessDate} onChange={(e) => setDue(e.target.value)} dir="ltr" /></label></div>
      <label>{t('tr.what')}<input value={message} onChange={(e) => setMessage(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || message.trim().length < 2 || !due} onClick={save}>{t('tr.save')}</button></div>
    </div></details>}
  </section>);
}

/** One department's list for a day: what the bookings ask of it, and its own reminders. */
export function DeptTraces({ dept }: { dept: Dept }) {
  const { t } = useT(); const pid = usePid(); const { can } = useAuth(); const a = useAction();
  const [date, setDate] = useState('');
  const list = useLive<{ businessDate: string; date: string; items: Trace[] }>(`/v1/properties/${pid}/traces/${DEPT[dept].slug}${date ? `?date=${date}` : ''}`, 60_000);
  const [msg, setMsg] = useState(''); const [due, setDue] = useState('');
  const bd = list.data?.businessDate ?? '';
  const items = list.data?.items ?? [];
  const open = items.filter((x) => !x.done); const done = items.filter((x) => x.done);
  const save = async () => { if (await a.run(() => api('POST', `/v1/properties/${pid}/traces/${DEPT[dept].slug}`, { dueDate: due || bd, message: msg.trim() }))) { setMsg(''); list.reload(); } };
  return (<section className="block" aria-labelledby={`h-tr-${dept}`}>
    <div className="row between wrap"><h2 id={`h-tr-${dept}`}>{t('tr.listTitle', { dept: t(`tr.d.${dept}` as Key) })}</h2>
      <label className="row">{t('tr.day')}<input type="date" value={date || bd} onChange={(e) => setDate(e.target.value)} dir="ltr" /></label></div>
    {open.length === 0 && done.length === 0 ? <p className="muted small">{t('tr.nothing')}</p> : <ul className="plain stack">{[...open, ...done].map((x) => <TraceLine key={x.id} x={x} dept={dept} showBooking onDone={list.reload} />)}</ul>}
    {can(DEPT[dept].work) && <details><summary>{t('tr.own')}</summary><div className="stack">
      <div className="grid2"><label>{t('tr.on')}<input type="date" value={due || bd} min={bd} onChange={(e) => setDue(e.target.value)} dir="ltr" /></label><label>{t('tr.what')}<input value={msg} onChange={(e) => setMsg(e.target.value)} /></label></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || msg.trim().length < 2} onClick={save}>{t('tr.save')}</button></div>
    </div></details>}
  </section>);
}

/** The departments' lists the person may read, each on its own: for the Tasks place and the kitchen's own place. */
export function TracesTab() {
  const { can } = useAuth();
  return <div className="stack">{(['KITCHEN', 'MAINTENANCE', 'CASHIER'] as Dept[]).filter((d) => can(DEPT[d].view)).map((d) => <DeptTraces key={d} dept={d} />)}</div>;
}
export function HousekeepingTraces() { return <DeptTraces dept="HOUSEKEEPING" />; }

/** Reservations › Guest services: messages waiting, tonight's wake-up calls and the front desk's traces. */
export function GuestServices() {
  const { t } = useT(); const pid = usePid();
  const msgs = useLive<{ items: Message[] }>(`/v1/properties/${pid}/guest-messages`, 30_000);
  const calls = useLive<{ items: Call[] }>(`/v1/properties/${pid}/wake-up-calls`, 30_000);
  return (<div className="stack">
    <WakeUpDue />
    <section className="block" aria-labelledby="h-gs-msgs"><h2 id="h-gs-msgs">{t('gm.waitingTitle')}</h2>
      {(msgs.data?.items ?? []).length === 0 ? <p className="muted small">{t('gm.noneWaiting')}</p> : <ul className="plain stack">{msgs.data!.items.map((m) => <MessageLine key={m.id} m={m} showGuest onDone={msgs.reload} />)}</ul>}
    </section>
    <section className="block" aria-labelledby="h-gs-wake"><h2 id="h-gs-wake">{t('wu.listTitle')}</h2>
      <p className="muted small">{t('wu.listHelp')}</p>
      {(calls.data?.items ?? []).length === 0 ? <p className="muted small">{t('wu.none')}</p> : <ul className="plain stack">{calls.data!.items.map((c) => <CallLine key={c.id} c={c} showGuest onDone={calls.reload} />)}</ul>}
    </section>
    <DeptTraces dept="FRONT_DESK" />
  </div>);
}

// ───────────── files ─────────────
/** On the booking's page: copies kept with it (a company letter, a voucher, an ID copy), with who added each and when. An ID copy opens only for staff who may see identity documents. */
export function FilesBlock({ r }: { r: ReservationDetail }) {
  const { t, locale } = useT(); const pid = usePid(); const { can, property } = useAuth(); const a = useAction();
  const list = useLive<{ items: BookingFile[]; seeIds: boolean }>(`/v1/properties/${pid}/reservations/${r.id}/files`, 120_000);
  const [kind, setKind] = useState<FileKind>('COMPANY_LETTER');
  const may = can('reservation.modify') && r.status !== 'CANCELLED' && r.status !== 'NO_SHOW';
  const items = list.data?.items ?? [];
  if (items.length === 0 && !may) return null;
  const base = `/v1/properties/${pid}/reservations/${r.id}/files`;
  return (<section className="block" aria-labelledby="h-files"><h2 id="h-files">{t('rf.title')}</h2>
    {items.length === 0 ? <p className="muted small">{t('rf.none')}</p> : <ul className="plain stack">{items.map((f) => (
      <li key={f.id} className="row between wrap">
        <span><StatusBadge tone="info" icon="info">{t(`rf.k.${f.kind}` as Key)}</StatusBadge> {f.kind !== 'ID_COPY' || list.data?.seeIds ? <a href={`${base}/${f.id}`} target="_blank" rel="noreferrer">{f.name}</a> : <span>{f.name} <span className="muted small">({t('rf.idHidden')})</span></span>}
          <span className="muted small"> · {t('rf.addedBy', { name: f.addedBy ?? '—', at: dateTime(f.addedAt, locale, property!.timezone) })}</span></span>
        {may && <button disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `${base}/${f.id}/remove`, {}))) list.reload(); }}>{t('alert.remove')}</button>}
      </li>))}</ul>}
    {may && <div className="row wrap">
      <label>{t('rf.kind')}<select value={kind} onChange={(e) => setKind(e.target.value as FileKind)}>{KINDS.map((k) => <option key={k} value={k}>{t(`rf.k.${k}` as Key)}</option>)}</select></label>
      <label>{t('rf.add')}<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" disabled={a.busy} onChange={async (e) => { const file = e.target.files?.[0]; e.target.value = ''; if (!file) return; const fd = new FormData(); fd.append('file', file); if (await a.run(() => api('POST', `${base}?kind=${kind}`, fd))) list.reload(); }} /></label>
      <span className="muted small">{t('rf.help')}</span>
    </div>}
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
  </section>);
}
