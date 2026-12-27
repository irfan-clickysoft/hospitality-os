import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { arrivesNow, useHotelDay } from '../lib/hotel-day.js';
import { useAuth, useLive } from '../state.js';
import { InlineConfirm, StatusBadge } from '../ui/ds.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/** Phase 1, work package A3: groups and stay changes (docs/opera-gap-analysis/01-phase-1-plan.md). */
interface Amount { amount: string; currency: string }
interface GroupRoom { reservationId: string; lineId: string; confirmationNo: string; guest: string; status: string; arrival: string; departure: string; roomType: string; room: { id: string; number: string; hk: string } | null; balance: Amount | null }
interface BatchResult { done: number; failed: number; results: Array<{ lineId: string; ok: boolean; room?: string | null; code?: string; message?: string }> }
const ID_TYPES = ['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'OTHER'] as const;

/** What happened to each room of a batch: the ones that went through, and the ones that did not with the reason. */
function Results({ r, rooms }: { r: BatchResult; rooms: GroupRoom[] }) {
  const { t } = useT();
  const who = (id: string) => rooms.find((x) => x.lineId === id);
  return (
    <div className="stack" role="status">
      <p><strong>{t('sb.done', { done: r.done, failed: r.failed })}</strong></p>
      {r.failed > 0 && <ul className="plain small">{r.results.filter((x) => !x.ok).map((x) => <li key={x.lineId}><StatusBadge tone="warn" icon="alert">{who(x.lineId)?.guest ?? ''}</StatusBadge> {x.message}</li>)}</ul>}
    </div>
  );
}

/** A group's rooms: check in the chosen arrivals in one step (each with the main guest's ID), and check out everyone in the house in one step. Each room still passes its own checks. */
export function GroupRooms({ base, groupId, onChange }: { base: string; groupId: string; onChange: () => void }) {
  const day = useHotelDay();
  const { t, locale } = useT();
  const { can } = useAuth();
  const d = useLive<{ items: GroupRoom[] }>(`${base}/groups/${groupId}/rooms`, 30_000);
  const { busy, problem, run, clear } = useAction();
  const [pick, setPick] = useState<Record<string, { on: boolean; name: string; idType: string; idNumber: string }>>({});
  const [res, setRes] = useState<BatchResult | null>(null);
  if (!d.data) return <Waiting on={d} rows={2} />;
  const rooms = d.data.items;
  if (!rooms.length) return null;
  const arriving = rooms.filter((r) => r.status === 'CONFIRMED' && arrivesNow(day, r));
  const inHouse = rooms.filter((r) => r.status === 'CHECKED_IN');
  const val = (r: GroupRoom) => pick[r.lineId] ?? { on: false, name: r.guest, idType: 'CNIC', idNumber: '' };
  const set = (r: GroupRoom, patch: Partial<ReturnType<typeof val>>) => setPick({ ...pick, [r.lineId]: { ...val(r), ...patch } });
  const chosen = arriving.filter((r) => val(r).on);
  const ready = chosen.length > 0 && chosen.every((r) => val(r).name.trim().length >= 2 && val(r).idNumber.trim().length >= 5);
  const after = (x: BatchResult | undefined) => { if (x) { setRes(x); setPick({}); d.reload(); onChange(); } };
  return (
    <section className="card inner stack" aria-labelledby={`sb-rooms-${groupId}`}>
      <h3 id={`sb-rooms-${groupId}`}>{t('sb.rooms')}</h3>
      <ul className="plain stack">{rooms.map((r) => (
        <li key={r.lineId} className="row between wrap">
          <span><strong>{r.room?.number ?? t('sb.noRoom')}</strong> · {r.guest} · <span className="muted small">{r.roomType} · {shortDate(r.arrival, locale)} → {shortDate(r.departure, locale)}</span></span>
          <span className="small">{t(`rs.${r.status}` as Key)}{r.balance && r.status === 'CHECKED_IN' ? ` · ${money(r.balance)}` : ''}</span>
        </li>))}</ul>
      {res && <Results r={res} rooms={rooms} />}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {arriving.length > 0 && can('frontdesk.check_in') && (
        <fieldset className="stack"><legend>{t('sb.checkInTitle')}</legend>
          <p className="muted small">{t('sb.checkInHint')}</p>
          {arriving.map((r) => { const v = val(r); return (
            <div key={r.lineId} className="stack">
              <label className="check"><input type="checkbox" checked={v.on} onChange={(e) => set(r, { on: e.target.checked })} /> {r.room?.number ?? t('sb.noRoom')} · {r.guest}</label>
              {v.on && <div className="grid2">
                <label>{t('sb.mainGuest')}<input value={v.name} maxLength={120} onChange={(e) => set(r, { name: e.target.value })} /></label>
                <label>{t('sb.idType')}<select value={v.idType} onChange={(e) => set(r, { idType: e.target.value })}>{ID_TYPES.map((x) => <option key={x} value={x}>{t(`sb.id.${x}` as Key)}</option>)}</select></label>
                <label>{t('sb.idNumber')}<input value={v.idNumber} dir="ltr" maxLength={30} onChange={(e) => set(r, { idNumber: e.target.value })} /></label>
              </div>}
            </div>); })}
          <div className="actions"><button className="primary" disabled={busy || !ready} onClick={async () => { clear(); after(await run(() => api<BatchResult>('POST', `${base}/groups/${groupId}/check-in`, { rooms: chosen.map((r) => ({ reservationId: r.reservationId, lineId: r.lineId, ...(r.room ? { roomId: r.room.id } : {}), occupants: [{ fullName: val(r).name.trim(), isPrimary: true, ageGroup: 'ADULT', idType: val(r).idType, idNumber: val(r).idNumber.trim(), nationality: 'PK' }] })) }))); }}>{t('sb.checkIn', { n: chosen.length })}</button></div>
        </fieldset>)}
      {inHouse.length > 0 && can('frontdesk.check_out') && (
        <InlineConfirm trigger={t('sb.checkOut', { n: inHouse.length })} consequence={t('sb.checkOutText')} confirmLabel={t('sb.checkOut', { n: inHouse.length })} busy={busy}
          onConfirm={async () => { clear(); after(await run(() => api<BatchResult>('POST', `${base}/groups/${groupId}/check-out`, {}))); }} />)}
    </section>
  );
}

/** The negotiated rate a night for one of the group's room types. Every booking picked up from it is priced at that rate. */
export function GroupRate({ base, groupId, blockId, rate, onDone }: { base: string; groupId: string; blockId: string; rate: Amount | null; onDone: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const [v, setV] = useState(rate?.amount ?? '');
  const { busy, problem, run } = useAction();
  if (!can('rate.manage')) return rate ? <p className="small">{t('sb.groupRate')}: <strong dir="ltr">{money(rate)}</strong></p> : null;
  return (
    <div className="stack">
      <div className="row wrap">
        <label className="row">{t('sb.groupRate')}<input inputMode="decimal" dir="ltr" value={v} style={{ width: '8rem' }} onChange={(e) => setV(e.target.value)} placeholder={t('sb.ratePlaceholder')} /></label>
        <button disabled={busy || (v.trim() === (rate?.amount ?? '') )} onClick={async () => { if (await run(() => api('PUT', `${base}/groups/${groupId}/blocks/${blockId}/rate`, { amount: v.trim() ? v.trim() : null }))) onDone(); }}>{t('common.save')}</button>
      </div>
      <p className="muted small">{t('sb.groupRateHint')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}

/** On the room board: give tomorrow's (or today's) arrivals rooms in one go, after seeing what it would do. */
export function AutoAssign({ base, bd, onDone }: { base: string; bd: string; onDone: () => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const [open, setOpen] = useState(false); const [date, setDate] = useState(bd);
  const [plan, setPlan] = useState<{ assigned: Array<{ lineId: string; confirmationNo: string; guest: string; room: string; fits: string[] }>; unassigned: Array<{ lineId: string; confirmationNo: string; guest: string; message: string }> } | null>(null);
  const [doneN, setDoneN] = useState<number | null>(null);
  const { busy, problem, run, clear } = useAction();
  if (!can('reservation.modify')) return null;
  const preview = async (d: string) => { clear(); setDoneN(null); const p = await run(() => api<NonNullable<typeof plan>>('POST', `${base}/rooms/auto-assign`, { date: d, dryRun: true })); if (p) setPlan(p); };
  return (<>
    <button className="small" onClick={() => { setOpen(true); const next = new Date(`${bd}T00:00:00Z`); next.setUTCDate(next.getUTCDate() + 1); const d = next.toISOString().slice(0, 10); setDate(d); void preview(d); }}>{t('sb.auto')}</button>
    {open && (
      <Sheet title={t('sb.autoTitle')} onClose={() => { setOpen(false); setPlan(null); }}>
        <p className="muted small">{t('sb.autoHint')}</p>
        <label className="row">{t('sb.arrivalsOn')}<input type="date" value={date} min={bd} onChange={(e) => { setDate(e.target.value); if (e.target.value) void preview(e.target.value); }} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {doneN !== null && <p className="okbox" role="status">{t('sb.autoDone', { n: doneN })}</p>}
        {plan && (<>
          {plan.assigned.length === 0 && plan.unassigned.length === 0 && <p className="muted">{t('sb.autoNothing', { date: shortDate(date, locale) })}</p>}
          {plan.assigned.length > 0 && <ul className="plain stack">{plan.assigned.map((a) => <li key={a.lineId} className="row between"><span>{a.guest} · <span className="muted small" dir="ltr">{a.confirmationNo}</span></span><span><strong>{a.room}</strong>{a.fits.length > 0 && <span className="small ok-text"> · {t('sb.fitsPrefs')}</span>}</span></li>)}</ul>}
          {plan.unassigned.length > 0 && <ul className="plain small">{plan.unassigned.map((a) => <li key={a.lineId}><StatusBadge tone="warn" icon="alert">{a.guest}</StatusBadge> {a.message}</li>)}</ul>}
          {plan.assigned.length > 0 && doneN === null && <div className="actions"><button className="primary" disabled={busy} onClick={async () => { const r = await run(() => api<NonNullable<typeof plan>>('POST', `${base}/rooms/auto-assign`, { date })); if (r) { setDoneN(r.assigned.length); setPlan(r); onDone(); } }}>{t('sb.autoGo', { n: plan.assigned.length })}</button></div>}
        </>)}
      </Sheet>)}
  </>);
}

/** Property settings: how many nights a guaranteed booking that does not arrive is kept, charged and moved on before it becomes a no-show. */
export function RollingNoShows({ propertyId }: { propertyId: string }) {
  const { t } = useT();
  const d = useLive<{ nights: number }>(`/v1/properties/${propertyId}/rolling-no-shows`, 300_000);
  const { busy, problem, run } = useAction();
  const [saved, setSaved] = useState(false);
  if (!d.data) return <Waiting on={d} rows={1} />;
  return (
    <section className="card stack" aria-labelledby="sb-rolling">
      <h3 id="sb-rolling">{t('sb.rolling')}</h3>
      <p className="muted small">{t('sb.rollingHint')}</p>
      <label className="row">{t('sb.rollingNights')}
        <select value={d.data.nights} disabled={busy} onChange={async (e) => { setSaved(false); if (await run(() => api('PUT', `/v1/properties/${propertyId}/rolling-no-shows`, { nights: Number(e.target.value) }))) { setSaved(true); d.reload(); } }}>
          {[0, 1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n === 0 ? t('sb.rollingOff') : t('sb.rollingN', { n })}</option>)}
        </select>
      </label>
      {saved && <p className="muted small" role="status">{t('seg.saved')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </section>
  );
}

/** Undo a check-out made by mistake, the same business day, for those with the right. */
export function UndoCheckOut({ base, reservationId, lineId, onDone }: { base: string; reservationId: string; lineId: string; onDone: (detail: unknown) => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const { busy, problem, run } = useAction();
  if (!can('frontdesk.undo_check_out')) return null;
  return <InlineConfirm trigger={t('sb.undoOut')} consequence={t('sb.undoOutText')} confirmLabel={t('sb.undoOut')} needReason busy={busy} error={<ErrorLine code={problem?.code} detail={problem?.detail} />}
    onConfirm={async (reason) => { const x = await run(() => api('POST', `${base}/reservations/${reservationId}/rooms/${lineId}/undo-check-out`, { reason })); if (x) onDone(x); }} />;
}
