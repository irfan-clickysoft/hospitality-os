import { useState, type SelectHTMLAttributes } from 'react';
import { Link } from '../shell/router.js';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Field, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import type { ReservationDetail } from './types.js';

/**
 * Phase 2, work package D4, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): the beds of a room type and a room as a choice from a list (03.08),
 * the beds a booking asks for, why a free room is suggested (05.15), and a room move planned for a later night of the stay (06.26): planned on the
 * booking, shown on the day's list, done there.
 */
export const BED_TYPES = ['SINGLE', 'TWIN', 'DOUBLE', 'QUEEN', 'KING', 'TRIPLE', 'QUAD'] as const;
export type BedWish = 'TWIN' | 'DOUBLE';
export interface Rank { score: number; bed: boolean | null; ready: boolean | null; gapBefore: number | null; gapAfter: number | null }

/** The beds of a room type, or of a room ("as its type" leaves the type's). */
export function BedTypeSelect({ value, onChange, sameAsType, ...p }: { value: string; onChange: (v: string) => void; sameAsType?: boolean } & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'>) {
  const { t } = useT();
  return (
    <select {...p} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{t(sameAsType ? 'bed.asType' : 'bed.notSet')}</option>
      {BED_TYPES.map((b) => <option key={b} value={b}>{t(`bed.${b}` as Key)}</option>)}
    </select>
  );
}

/** Why a free room comes where it does in the list: the beds, ready now, and how the stay fits between the room's other bookings. */
export function RankNote({ rank }: { rank?: Rank }) {
  const { t } = useT();
  if (!rank) return null;
  const parts: string[] = [];
  if (rank.bed !== null) parts.push(t(rank.bed ? 'rk.bed' : 'rk.noBed'));
  if (rank.ready !== null) parts.push(t(rank.ready ? 'rk.ready' : 'rk.notReady'));
  if (rank.gapBefore === 0) parts.push(t('rk.follows'));
  else if (rank.gapBefore !== null && rank.gapBefore < 3) parts.push(t(rank.gapBefore === 1 ? 'rk.gapBefore1' : 'rk.gapBefore', { n: rank.gapBefore }));
  if (rank.gapAfter === 0) parts.push(t('rk.meets'));
  else if (rank.gapAfter !== null && rank.gapAfter < 3) parts.push(t(rank.gapAfter === 1 ? 'rk.gapAfter1' : 'rk.gapAfter', { n: rank.gapAfter }));
  return parts.length ? <span className={`small ${rank.bed === false ? 'muted' : ''}`}>{parts.join(' · ')}</span> : null;
}

/** The beds a booking asks for, on the booking: room choice puts the rooms that have them first. */
export function BedWishField({ r, lineId, onChanged }: { r: ReservationDetail; lineId: string; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const a = useAction();
  const line = r.lines.find((l) => l.id === lineId);
  const [v, setV] = useState<string>(line?.bedWish ?? '');
  if (!line || !['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(line.status)) return null;
  const may = can('reservation.modify');
  const save = async (next: string) => {
    setV(next);
    const x = await a.run(() => api('PUT', `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${lineId}/bed-wish`, { bedWish: next || null }));
    if (x) onChanged(); else setV(line.bedWish ?? '');
  };
  return (
    <div className="stack" style={{ gap: 4 }}>
      <Field label={t('bw.label')} hint={t('bw.hint')}>{(p) => (
        <select {...p} value={v} disabled={!may || a.busy} onChange={(e) => void save(e.target.value)}>
          <option value="">{t('bw.any')}</option><option value="TWIN">{t('bw.TWIN')}</option><option value="DOUBLE">{t('bw.DOUBLE')}</option>
        </select>)}</Field>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

interface Move { id: string; reservationId: string; lineId: string; confirmationNo: string; guest: string; date: string; fromRoom: string; toRoom: { id: string; number: string; hkStatus: string }; reason: string; status: 'PLANNED' | 'DONE' | 'CANCELLED'; inHouse: boolean; departure: string; plannedBy: string | null; calledOff: string | null }

/** On a booking with a room: the move planned for a later night of the stay, or a form to plan one. */
export function PlannedMove({ r, lineId, onChanged }: { r: ReservationDetail; lineId: string; onChanged: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const line = r.lines.find((l) => l.id === lineId);
  const live = !!line && !!line.assignedRoom && (line.status === 'CONFIRMED' || line.status === 'CHECKED_IN');
  const base = `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${lineId}/planned-moves`;
  const d = useLive<{ businessDate: string; planned: Move | null; past: Move[] }>(live ? base : null, 60_000);
  const [open, setOpen] = useState(false);
  const first = d.data && line ? addDays(line.arrival > d.data.businessDate ? line.arrival : d.data.businessDate, 1) : '';
  const [date, setDate] = useState(''); const [room, setRoom] = useState(''); const [why, setWhy] = useState('');
  const day = date || first;
  const choices = useLive<{ items: Array<{ id: string; number: string; rank?: Rank }> }>(open && live && day && line && day < line.departure
    ? `/v1/properties/${property!.id}/available-rooms?roomTypeId=${line.roomType.id}&arrival=${day}&departure=${line.departure}${line.bedWish ? `&bedWish=${line.bedWish}` : ''}` : null, 60_000);
  if (!live || !d.data || !line) return null;
  const may = can('frontdesk.check_in');
  const p = d.data.planned;
  const last = addDays(line.departure, -1);
  const plan = async () => {
    const x = await a.run(() => api('POST', base, { roomId: room, date: day, reason: why.trim() }));
    if (x) { setOpen(false); setRoom(''); setWhy(''); setDate(''); d.reload(); onChanged(); }
  };
  const callOff = async () => { const x = await a.run(() => api('POST', `/v1/properties/${property!.id}/planned-moves/${p!.id}/cancel`, {})); if (x) { d.reload(); onChanged(); } };
  if (!p && (!may || first > last)) return null;
  return (
    <div className="stack">
      <h3>{t('pm.title')}</h3>
      {p ? (
        <div className="linecard row between">
          <span className="stack" style={{ gap: 2 }}>
            <strong>{t('pm.planned', { from: p.fromRoom, to: p.toRoom.number, date: shortDate(p.date, locale) })}</strong>
            <span className="small">{p.reason}</span>
            <span className="small muted">{t('pm.held', { to: p.toRoom.number, date: shortDate(p.date, locale) })}</span>
          </span>
          {may && <button className="small" disabled={a.busy} onClick={() => void callOff()}>{t('pm.callOff')}</button>}
        </div>
      ) : !open ? (
        <div className="row between"><span className="small muted">{t('pm.none')}</span><button className="small" onClick={() => setOpen(true)}>{t('pm.plan')}</button></div>
      ) : (
        <div className="stack">
          <div className="grid2">
            <Field label={t('pm.date')} hint={t('pm.dateHint', { from: shortDate(first, locale), to: shortDate(last, locale) })}>{(fp) => <input {...fp} type="date" dir="ltr" min={first} max={last} value={day} onChange={(e) => { setDate(e.target.value); setRoom(''); }} />}</Field>
            <Field label={t('pm.room')}>{(fp) => (
              <select {...fp} value={room} onChange={(e) => setRoom(e.target.value)}>
                <option value="">{choices.data ? (choices.data.items.filter((x) => x.id !== line.assignedRoom!.id).length ? t('pm.pick') : t('pm.noRoom')) : t('common.loading')}</option>
                {(choices.data?.items ?? []).filter((x) => x.id !== line.assignedRoom!.id).map((x) => <option key={x.id} value={x.id}>{x.number}</option>)}
              </select>)}</Field>
          </div>
          {room && <p><RankNote rank={choices.data?.items.find((x) => x.id === room)?.rank} /></p>}
          <Field label={t('pm.reason')} required>{(fp) => <input {...fp} maxLength={300} value={why} placeholder={t('pm.reasonEx')} onChange={(e) => setWhy(e.target.value)} />}</Field>
          <div className="actions"><button className="primary" disabled={a.busy || !room || why.trim().length < 3} onClick={() => void plan()}>{t('pm.save')}</button><button onClick={() => { setOpen(false); a.clear(); }}>{t('common.cancel')}</button></div>
        </div>
      )}
      {d.data.past.length > 0 && <ul className="plain small muted">{d.data.past.slice(-3).map((m) => <li key={m.id}>{m.status === 'DONE' ? t('pm.wasDone', { to: m.toRoom.number, date: shortDate(m.date, locale) }) : t('pm.wasCalledOff', { to: m.toRoom.number, why: m.calledOff ?? '' })}</li>)}</ul>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

/** On a booking's overview, for each room still to come or in the house: the beds it asks for, and a move planned for a later night. */
export function StayRoomChoice({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT();
  const lines = r.lines.filter((l) => ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(l.status));
  if (!lines.length) return null;
  return <>{lines.map((l) => (
    <section key={l.id} className="block" aria-labelledby={`h-rc-${l.id}`}>
      <h2 id={`h-rc-${l.id}`}>{lines.length > 1 ? t('rc.titleN', { n: l.lineNo }) : t('rc.title')}</h2>
      <BedWishField r={r} lineId={l.id} onChanged={onChanged} />
      <PlannedMove r={r} lineId={l.id} onChanged={onChanged} />
    </section>))}</>;
}

/** On Today: the moves planned for today (and any whose day has passed) and tomorrow; the desk moves the guest from here. */
export function MovesDue() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const d = useLive<{ businessDate: string; to: string; items: Move[] }>(property && can('reservation.view') ? `/v1/properties/${property.id}/planned-moves` : null, 120_000);
  const [dirtyOk, setDirtyOk] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  if (!d.data?.items.length) return null;
  const bd = d.data.businessDate;
  const may = can('frontdesk.check_in');
  const move = async (m: Move) => {
    const x = await a.run(() => api('POST', `/v1/properties/${property!.id}/planned-moves/${m.id}/do`, { allowNotReady: dirtyOk === m.id }));
    if (x) { setDone(t('pm.moved', { guest: m.guest, to: m.toRoom.number })); setDirtyOk(null); d.reload(); }
  };
  const groups: Array<[Key, Move[]]> = [['pm.today', d.data.items.filter((m) => m.date <= bd)], ['pm.tomorrow', d.data.items.filter((m) => m.date > bd)]];
  return (
    <section className="card stack" aria-labelledby="h-pmdue">
      <h2 id="h-pmdue">{t('pm.dueTitle')} ({d.data.items.length})</h2>
      {groups.map(([k, items]) => items.length > 0 && (
        <div key={k} className="stack">
          <h3>{t(k)}</h3>
          <ul className="plain stack" aria-label={t(k)}>{items.map((m) => (
            <li key={m.id} aria-label={`${m.guest} ${m.fromRoom} ${m.toRoom.number}`}>
              <div className="row between wrap">
                <span><strong dir="ltr">{m.fromRoom} → {m.toRoom.number}</strong> {m.date < bd && <StatusBadge tone="warn" icon="clock">{t('pm.late', { date: shortDate(m.date, locale) })}</StatusBadge>}</span>
                <Link to={`/reservations/${m.reservationId}`}>{m.guest} · {m.confirmationNo}</Link>
              </div>
              <p className="small">{m.reason}</p>
              {k === 'pm.today' && may && (m.inHouse ? (
                <div className="row wrap">
                  <button className="small" disabled={a.busy} onClick={() => void move(m)}>{t('pm.do', { to: m.toRoom.number })}</button>
                  {(m.toRoom.hkStatus === 'DIRTY' || m.toRoom.hkStatus === 'CLEANING') && can('frontdesk.override_room') && (
                    <label className="check small"><input type="checkbox" checked={dirtyOk === m.id} onChange={(e) => setDirtyOk(e.target.checked ? m.id : null)} /> {t('pm.notReadyOk')}</label>)}
                </div>
              ) : <p className="small muted">{t('pm.notIn')}</p>)}
            </li>))}</ul>
        </div>
      ))}
      {done && <p role="status" className="small"><StatusBadge tone="ok" icon="check">{done}</StatusBadge></p>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}
