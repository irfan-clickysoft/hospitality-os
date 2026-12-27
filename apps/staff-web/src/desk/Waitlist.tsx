import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, newKey, nightsBetween, shortDate } from '../lib/format.js';
import { Link, navigate } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount } from './types.js';

/** Phase 1, work package A7: guests waiting for a room on full dates. The list says when a room has freed up; the desk offers it and books it from here. */
interface Entry {
  id: string; guestId: string | null; guestName: string; phone: string | null; roomType: { id: string; name: string } | null; arrival: string; departure: string; adults: number; children: number;
  residency: 'RESIDENT' | 'NON_RESIDENT'; note: string | null; status: 'WAITING' | 'OFFERED' | 'BOOKED' | 'CLOSED'; offeredAt: string | null; offerNote: string | null;
  reservation: { id: string; confirmationNo: string } | null; closedReason: string | null; roomFree: boolean; freeTypes: Array<{ roomTypeId: string; name: string; rooms: number }>;
}
interface Option { roomType: { id: string; name: string }; plan: { id: string; name: string }; bookable: boolean; totalExTax: Amount; quoteToken?: string | null }
interface RoomType { id: string; name: string; status: string }

/** Add a guest to the waiting list; `initial` fills in the dates of a search that found nothing. */
export function WaitlistForm({ initial, onDone, onCancel }: { initial?: { arrival?: string; nights?: number; adults?: number; children?: number; foreign?: boolean; roomTypeId?: string }; onDone: () => void; onCancel?: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 300_000);
  const [f, setF] = useState({ guestName: '', phone: '', roomTypeId: initial?.roomTypeId ?? '', arrival: initial?.arrival ?? property!.businessDate, nights: initial?.nights ?? 1, adults: initial?.adults ?? 2, children: initial?.children ?? 0, foreign: !!initial?.foreign, note: '' });
  const a = useAction();
  return (
    <fieldset className="stack" aria-labelledby="h-wl-add"><legend id="h-wl-add">{t('wl.add')}</legend>
      <div className="grid4">
        <label>{t('wl.name')}<input value={f.guestName} maxLength={120} onChange={(e) => setF({ ...f, guestName: e.target.value })} /></label>
        <label>{t('wl.phone')}<input value={f.phone} maxLength={30} inputMode="tel" dir="ltr" onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
        <label>{t('wl.arrival')}<input type="date" value={f.arrival} min={property!.businessDate} dir="ltr" onChange={(e) => setF({ ...f, arrival: e.target.value })} /></label>
        <label>{t('wl.nights')}<input type="number" min={1} max={60} value={f.nights} dir="ltr" onChange={(e) => setF({ ...f, nights: Math.max(1, Math.min(60, Number(e.target.value) || 1)) })} /></label>
        <label>{t('wl.adults')}<input type="number" min={1} max={20} value={f.adults} dir="ltr" onChange={(e) => setF({ ...f, adults: Math.max(1, Number(e.target.value) || 1) })} /></label>
        <label>{t('wl.children')}<input type="number" min={0} max={20} value={f.children} dir="ltr" onChange={(e) => setF({ ...f, children: Math.max(0, Number(e.target.value) || 0) })} /></label>
        <label>{t('wl.roomType')}<select value={f.roomTypeId} onChange={(e) => setF({ ...f, roomTypeId: e.target.value })}><option value="">{t('wl.anyType')}</option>{(types.data?.items ?? []).filter((x) => x.status === 'ACTIVE').map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <label>{t('common.note')}<input value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      </div>
      <label className="check"><input type="checkbox" checked={f.foreign} onChange={(e) => setF({ ...f, foreign: e.target.checked })} /> {t('wl.foreign')}</label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={f.guestName.trim().length < 2 || a.busy} onClick={async () => {
        const x = await a.run(() => api('POST', `${base}/waitlist`, { guestName: f.guestName.trim(), ...(f.phone.trim() ? { phone: f.phone.trim() } : {}), ...(f.roomTypeId ? { roomTypeId: f.roomTypeId } : {}), arrival: f.arrival,
          departure: addDays(f.arrival, f.nights), adults: f.adults, children: f.children, residency: f.foreign ? 'NON_RESIDENT' : 'RESIDENT', ...(f.note.trim() ? { note: f.note.trim() } : {}) }));
        if (x) onDone();
      }}>{t('wl.save')}</button>{onCancel && <button onClick={onCancel}>{t('common.cancel')}</button>}</div>
    </fieldset>
  );
}

/** The waiting list tab under Bookings. */
export function Waitlist() {
  const { t } = useT(); const { property, can } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const [all, setAll] = useState(false); const [adding, setAdding] = useState(false);
  const list = useLive<{ items: Entry[] }>(`${base}/waitlist${all ? '?status=all' : ''}`, 60_000, all ? 'all' : 'open');
  const write = can('reservation.create');
  return (
    <section className="card stack" aria-labelledby="h-wl">
      <div className="row between"><h2 id="h-wl">{t('wl.title')}</h2>{write && !adding && <button className="primary" onClick={() => setAdding(true)}>{t('wl.add')}</button>}</div>
      <p className="muted small">{t('wl.help')}</p>
      {adding && <WaitlistForm onDone={() => { setAdding(false); list.reload(); }} onCancel={() => setAdding(false)} />}
      <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t('wl.showAll')}</label>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <p className="muted">{t('wl.none')}</p> : (
        <ul className="plain stack">{list.data.items.map((e) => <EntryCard key={e.id} e={e} write={write} onChanged={list.reload} />)}</ul>)}
    </section>
  );
}

function EntryCard({ e, write, onChanged }: { e: Entry; write: boolean; onChanged: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const [mode, setMode] = useState<'' | 'offer' | 'book' | 'close'>(''); const [text, setText] = useState('');
  const a = useAction();
  const open = e.status === 'WAITING' || e.status === 'OFFERED';
  const nights = nightsBetween(e.arrival, e.departure);
  return (
    <li className="card inner stack" aria-label={e.guestName}>
      <div className="row between">
        <span><strong>{e.guestName}</strong>{e.phone ? <> · <span dir="ltr">{e.phone}</span></> : null}</span>
        <span>{open && e.roomFree ? <StatusBadge tone="ok" icon="check">{t('wl.roomFree')}</StatusBadge> : null}{' '}<StatusBadge tone={e.status === 'BOOKED' ? 'ok' : e.status === 'CLOSED' ? 'neutral' : e.status === 'OFFERED' ? 'info' : 'warn'} icon={e.status === 'BOOKED' ? 'check' : 'clock'}>{t(`wl.st.${e.status}` as Key)}</StatusBadge></span>
      </div>
      <p className="small">{shortDate(e.arrival, locale)} → {shortDate(e.departure, locale)} · {t('d.nights', { n: nights })} · {e.adults} {t('d.adults')}{e.children ? ` · ${e.children} ${t('d.children')}` : ''} · {e.roomType?.name ?? t('wl.anyType')}</p>
      {e.note && <p className="muted small">{e.note}</p>}
      {open && e.roomFree && <p className="small">{t('wl.freeNow', { types: e.freeTypes.map((x) => `${x.name} (${x.rooms})`).join(', ') })}</p>}
      {e.offerNote && <p className="muted small">{t('wl.offered')}: {e.offerNote}</p>}
      {e.reservation && <p className="small">{t('wl.bookedAs')} <Link to={`/reservations/${e.reservation.id}`} dir="ltr">{e.reservation.confirmationNo}</Link></p>}
      {e.closedReason && <p className="muted small">{e.closedReason}</p>}
      {open && write && mode === '' && (
        <div className="actions">
          {e.roomFree && <button className="primary small" onClick={() => setMode('book')}>{t('wl.book')}</button>}
          <button className="small" onClick={() => { setMode('offer'); setText(''); }}>{t('wl.markOffered')}</button>
          <button className="small" onClick={() => { setMode('close'); setText(''); }}>{t('wl.close')}</button>
        </div>)}
      {(mode === 'offer' || mode === 'close') && (
        <div className="stack">
          <label>{mode === 'offer' ? t('wl.offerNote') : t('common.reason')}<input value={text} maxLength={300} onChange={(ev) => setText(ev.target.value)} /></label>
          <div className="actions"><button className="primary small" disabled={a.busy || (mode === 'close' && text.trim().length < 3)} onClick={async () => {
            const x = await a.run(() => api('POST', `${base}/waitlist/${e.id}/${mode}`, mode === 'offer' ? (text.trim() ? { note: text.trim() } : {}) : { reason: text.trim() }));
            if (x) { setMode(''); onChanged(); }
          }}>{mode === 'offer' ? t('wl.markOffered') : t('wl.close')}</button><button className="small" onClick={() => setMode('')}>{t('common.cancel')}</button></div>
        </div>)}
      {mode === 'book' && <BookFromList e={e} onDone={() => { setMode(''); onChanged(); }} onCancel={() => setMode('')} />}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </li>
  );
}

/** Price the guest's dates now and book the freed room for them. */
function BookFromList({ e, onDone, onCancel }: { e: Entry; onDone: () => void; onCancel: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const [opts, setOpts] = useState<Option[] | null>(null); const [pick, setPick] = useState(''); const [nat, setNat] = useState('');
  const [key] = useState(newKey); const load = useAction(); const a = useAction();
  useEffect(() => {
    void load.run(async () => {
      const q = await api<{ options: Option[] }>('POST', `${base}/quotes`, { arrival: e.arrival, departure: e.departure, adults: e.adults, children: e.children, residency: e.residency, channel: 'PHONE', ...(e.roomType ? { roomTypeId: e.roomType.id } : {}) });
      const ok = q.options.filter((o) => o.bookable && o.quoteToken); setOpts(ok); setPick(ok[0] ? `${ok[0].roomType.id}:${ok[0].plan.id}` : ''); return true;
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [e.id]);
  const foreignNew = !e.guestId && e.residency === 'NON_RESIDENT';
  return (
    <div className="stack">
      <ErrorLine code={load.problem?.code} detail={load.problem?.detail} />
      {opts && opts.length === 0 && <p className="warnbox small">{t('wl.goneAgain')}</p>}
      {opts && opts.length > 0 && <label>{t('wl.offerRoom')}<select value={pick} onChange={(ev) => setPick(ev.target.value)}>{opts.map((o) => <option key={`${o.roomType.id}:${o.plan.id}`} value={`${o.roomType.id}:${o.plan.id}`}>{o.roomType.name} · {o.plan.name} · {money(o.totalExTax)}</option>)}</select></label>}
      {foreignNew && <label>{t('wl.nationality')}<input value={nat} maxLength={2} dir="ltr" onChange={(ev) => setNat(ev.target.value.toUpperCase())} /></label>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary small" disabled={!pick || a.busy || (foreignNew && nat.length !== 2)} onClick={async () => {
        const o = opts!.find((x) => `${x.roomType.id}:${x.plan.id}` === pick)!;
        const x = await a.run(() => api<{ reservation: { id: string } }>('POST', `${base}/waitlist/${e.id}/book`, { quoteToken: o.quoteToken, source: 'PHONE', ...(foreignNew ? { guest: { fullName: e.guestName, ...(e.phone ? { phone: e.phone } : {}), nationality: nat } } : {}) }, { 'idempotency-key': key }));
        if (x) { onDone(); navigate(`/reservations/${x.reservation.id}`); }
      }}>{t('wl.bookNow')}</button><button className="small" onClick={onCancel}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** For Today: guests waiting on dates where a room has just freed up. */
export function WaitlistDue() {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const due = useLive<{ items: Entry[] }>(can('reservation.view') ? `/v1/properties/${property!.id}/waitlist/due` : null, 120_000);
  if (!due.data || due.data.items.length === 0) return null;
  return (
    <section className="card stack" aria-labelledby="h-wl-due">
      <h2 id="h-wl-due">{t('wl.dueTitle', { n: due.data.items.length })}</h2>
      <ul className="plain small">{due.data.items.slice(0, 5).map((e) => <li key={e.id}><strong>{e.guestName}</strong> · {shortDate(e.arrival, locale)} → {shortDate(e.departure, locale)} · {e.freeTypes.map((x) => x.name).join(', ')}</li>)}</ul>
      <p><Link to="/reservations?tab=waitlist">{t('wl.open')}</Link></p>
    </section>
  );
}
