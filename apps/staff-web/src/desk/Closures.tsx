import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Banner } from '../ui/ds.js';
import { Chip, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Closure { id: string; roomId: string; room: string; roomType: string; type: 'OUT_OF_ORDER' | 'OUT_OF_SERVICE'; startDate: string; endDate: string; reason: string; by: string | null; state: 'NOW' | 'PLANNED' | 'DONE' }
interface Room { id: string; number: string; roomTypeId: string; status: string }
interface RoomType { id: string; name: string }
interface Preview { canClose: boolean; rooms: Array<{ roomId: string; number: string; inHouse: boolean; alreadyClosed: { startDate: string; endDate: string } | null; oversoldDates: string[]; bookings: Array<{ lineId: string; reservationId: string; confirmationNo: string; guest: string; arrival: string; departure: string; inHouse: boolean }> }> }
const REASONS: Key[] = ['cl.r.renovation', 'cl.r.paint', 'cl.r.ac', 'cl.r.water', 'cl.r.deep', 'cl.r.furniture'];

/** Rooms taken out of sale for a period: now or planned for later (a renovation, repainting, a new air-conditioner), with the guests it affects shown before it is saved. */
export function Closures() {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const list = useLive<{ businessDate: string; items: Closure[] }>(`${base}/closures`, 60_000);
  const [planning, setPlanning] = useState(false); const [ending, setEnding] = useState<Closure | null>(null);
  const { busy, problem, run } = useAction();
  if (!list.data) return <Waiting on={list} />;
  const bd = list.data.businessDate; const edit = can('inventory.block');
  const group = (s: Closure['state']) => list.data!.items.filter((x) => x.state === s);
  const cancel = async (c: Closure) => { if (await run(() => api('DELETE', `${base}/room-blocks/${c.id}`))) list.reload(); };
  const row = (c: Closure) => (
    <li key={c.id} className="card inner stack">
      <div className="row between"><strong>{t('d.room')} {c.room} <span className="muted small">· {c.roomType}</span></strong><span className="muted small">{shortDate(c.startDate, locale)} → {t('cl.backOn', { date: shortDate(c.endDate, locale) })}</span></div>
      <span>{t(c.type === 'OUT_OF_ORDER' ? 'cl.ooo' : 'cl.oos')} · {c.reason}</span>
      <span className="muted small">{c.by ?? ''}</span>
      {edit && c.state !== 'DONE' && <div className="actions">
        {c.state === 'NOW' && <button disabled={busy} onClick={() => setEnding(c)}>{t('cl.endEarly')}</button>}
        {c.state === 'PLANNED' && <button disabled={busy} onClick={() => void cancel(c)}>{t('cl.cancel')}</button>}
      </div>}
    </li>);
  return (
    <section className="stack">
      <h2>{t('cl.title')}</h2>
      <p className="muted small">{t('cl.intro')}</p>
      <div className="actions">{edit && <button className="primary" onClick={() => setPlanning(true)}>{t('cl.plan')}</button>}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {(['NOW', 'PLANNED', 'DONE'] as const).map((s) => { const g = group(s); return (
        <section key={s} className="stack"><h3>{t(`cl.s.${s}` as Key)} <span className="muted">({g.length})</span></h3>
          {g.length === 0 ? <p className="muted small">{t('cl.none')}</p> : <ul className="plain stack">{g.map(row)}</ul>}</section>); })}
      {planning && <Plan base={base} bd={bd} onClose={() => setPlanning(false)} onDone={() => { setPlanning(false); list.reload(); }} />}
      {ending && <EndEarly base={base} bd={bd} closure={ending} onClose={() => setEnding(null)} onDone={() => { setEnding(null); list.reload(); }} />}
    </section>
  );
}

function EndEarly({ base, bd, closure, onClose, onDone }: { base: string; bd: string; closure: Closure; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const [date, setDate] = useState(addDays(bd, 1)); const { busy, problem, run } = useAction();
  const ok = date > bd && date < closure.endDate;
  return (
    <Sheet title={t('cl.endEarly')} onClose={onClose}>
      <div className="stack">
        <p>{t('cl.endHelp', { room: closure.room })}</p>
        <label>{t('cl.backOnLabel')}<input type="date" min={addDays(bd, 1)} max={addDays(closure.endDate, -1)} value={date} onChange={(e) => setDate(e.target.value)} dir="ltr" /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ok || busy} onClick={async () => { if (await run(() => api('POST', `${base}/room-blocks/${closure.id}/end`, { endDate: date }))) onDone(); }}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}

function Plan({ base, bd, onClose, onDone }: { base: string; bd: string; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth();
  const rooms = useLive<{ items: Room[] }>(`${base}/rooms`, 120_000); const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 120_000);
  const [picked, setPicked] = useState<string[]>([]); const [type, setType] = useState<'OUT_OF_ORDER' | 'OUT_OF_SERVICE'>('OUT_OF_ORDER');
  const [from, setFrom] = useState(addDays(bd, 1)); const [back, setBack] = useState(''); const [reason, setReason] = useState('');
  const [release, setRelease] = useState(false); const [ack, setAck] = useState(false);
  const { busy, problem, run } = useAction();
  const valid = picked.length > 0 && /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(back) && back > from && from >= bd && reason.trim().length >= 3;
  const body = { roomIds: picked, type, startDate: from, endDate: back, reason: reason.trim(), releaseBookings: release, acknowledgeOversell: ack };
  const key = valid ? JSON.stringify({ ...body, releaseBookings: false, acknowledgeOversell: false }) : '';
  const pv = usePreview(base, key, body);
  const typeName = (id: string) => types.data?.items.find((x) => x.id === id)?.name ?? '';
  const active = (rooms.data?.items ?? []).filter((r) => r.status === 'ACTIVE').sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
  const affected = pv.data?.rooms.flatMap((r) => r.bookings.filter((b) => !b.inHouse).map((b) => ({ ...b, room: r.number }))) ?? [];
  const inHouse = pv.data?.rooms.filter((r) => r.inHouse) ?? []; const clash = pv.data?.rooms.filter((r) => r.alreadyClosed) ?? []; const short = pv.data?.rooms.filter((r) => r.oversoldDates.length) ?? [];
  const ready = valid && !!pv.data && pv.data.canClose && (affected.length === 0 || release) && (short.length === 0 || (ack && can('inventory.overbook')));
  const go = async () => { if (await run(() => api('POST', `${base}/closures`, body))) onDone(); };
  if (!rooms.data || !types.data) return <Sheet title={t('cl.plan')} onClose={onClose}><Waiting on={[rooms, types]} /></Sheet>;
  return (
    <Sheet title={t('cl.plan')} onClose={onClose} wide>
      <div className="stack">
        <fieldset className="stack"><legend>{t('cl.rooms')}</legend>
          <div className="chips" role="group" aria-label={t('cl.rooms')}>{active.map((r) => <Chip key={r.id} active={picked.includes(r.id)} onClick={() => setPicked(picked.includes(r.id) ? picked.filter((x) => x !== r.id) : [...picked, r.id])}>{r.number} <span className="muted small">{typeName(r.roomTypeId)}</span></Chip>)}</div></fieldset>
        <label>{t('cl.kind')}<select value={type} onChange={(e) => setType(e.target.value as typeof type)}><option value="OUT_OF_ORDER">{t('cl.ooo')}</option><option value="OUT_OF_SERVICE">{t('cl.oos')}</option></select></label>
        <p className="muted small">{t(type === 'OUT_OF_ORDER' ? 'cl.oooHelp' : 'cl.oosHelp')}</p>
        <div className="grid2">
          <label>{t('cl.from')}<input type="date" min={bd} value={from} onChange={(e) => setFrom(e.target.value)} dir="ltr" /></label>
          <label>{t('cl.backOnLabel')}<input type="date" min={addDays(from, 1)} value={back} onChange={(e) => setBack(e.target.value)} dir="ltr" /></label>
        </div>
        <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <div className="chips" role="group" aria-label={t('mv.suggest')}>{REASONS.map((k) => <button key={k} type="button" className="chip" onClick={() => setReason(t(k))}>{t(k)}</button>)}</div>
        {valid && !pv.data && !pv.error && <p className="muted" role="status">{t('common.loading')}</p>}
        {pv.error && <ErrorLine code={pv.error.code} detail={pv.error.message} />}
        {inHouse.length > 0 && <Banner level="BLOCKER" title={t('cl.inHouse', { rooms: inHouse.map((r) => r.number).join(', ') })}>{t('cl.inHouseText')}</Banner>}
        {clash.length > 0 && <Banner level="BLOCKER" title={t('cl.clash', { rooms: clash.map((r) => r.number).join(', ') })}>{t('cl.clashText')}</Banner>}
        {affected.length > 0 && (
          <Banner level="ACTION" title={t('cl.affected', { n: affected.length })}>
            <ul className="plain small">{affected.map((b) => <li key={b.lineId}>{t('d.room')} {b.room} · {b.guest} · {b.confirmationNo} · {shortDate(b.arrival, locale)} → {shortDate(b.departure, locale)}</li>)}</ul>
            <label className="check"><input type="checkbox" checked={release} onChange={(e) => setRelease(e.target.checked)} /> {t('cl.release')}</label>
          </Banner>)}
        {short.length > 0 && (
          <Banner level="ACTION" title={t('cl.short', { rooms: short.map((r) => r.number).join(', ') })}>{t('cl.shortText', { dates: short[0]!.oversoldDates.slice(0, 5).map((d) => shortDate(d, locale)).join(', ') })}
            {can('inventory.overbook') ? <label className="check"><input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} /> {t('cl.ack')}</label> : <p className="small">{t('cl.needBoss')}</p>}</Banner>)}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ready || busy} onClick={() => void go()}>{t('cl.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}

/** Asks the server what the plan would do whenever its rooms, dates or kind change (never saved). */
function usePreview(base: string, key: string, body: object) {
  const [state, setState] = useState<{ key: string; data: Preview | null; error: { code: string; message?: string } | null }>({ key: '', data: null, error: null });
  useEffect(() => {
    if (!key) return;
    let dead = false;
    const t = setTimeout(() => {
      api<Preview>('POST', `${base}/closures/preview`, body).then((data) => { if (!dead) setState({ key, data, error: null }); })
        .catch((e: { code?: string; message?: string }) => { if (!dead) setState({ key, data: null, error: { code: e.code ?? 'generic', message: e.message } }); });
    }, 300);
    return () => { dead = true; clearTimeout(t); };
  }, [base, key]);   // eslint-disable-line react-hooks/exhaustive-deps
  return key && state.key === key ? { data: state.data, error: state.error } : { data: null, error: null };
}
