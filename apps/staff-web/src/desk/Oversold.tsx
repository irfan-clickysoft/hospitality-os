import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { MoveBranchSheet } from './Branches.js';
import type { Amount, ReservationDetail } from './types.js';

/** Phase 1, work package B1 (05.09): nights with more bookings than rooms, and the steps for solving them, in the order of the hotel's own procedure. */
interface NightType { roomTypeId: string; code: string; name: string; short: number; rooms: number; closed: number; booked: number; held: number; groups: number; overbookLimit: number; settled: boolean; note: { short: number; reason: string; by: string | null } | null }
interface Guest { reservationId: string; lineId: string; confirmationNo: string; status: string; guest: string; phone: string | null; arrival: string; departure: string; nights: number; adults: number; children: number; source: string; ota: boolean; externalRef: string | null; unconfirmed: boolean; held: boolean; expectedArrival: string | null; group: string | null; rooms: number; total: Amount; keep: string[]; movable: boolean; specialRequests: string | null }
interface Detail { date: string; night: NightType | null; freeTypes: Array<{ roomTypeId: string; name: string; free: number }>; closedRooms: Array<{ room: string; kind: string; reason: string; from: string; to: string }>; groupRooms: Array<{ name: string; rooms: number }>; branches: Array<{ id: string; name: string; free: number }>; branchesUnseen: number; guests: Guest[] }
interface Moved { id: string; kind: 'HOTEL' | 'BRANCH'; reservationId: string; confirmationNo: string; guest: string; phone?: string | null; from: string; to: string; comesBack?: boolean; where: string; hotelPhone?: string | null; hotelReference?: string | null; guestTold?: string; reason: string; price?: Amount; transport?: Amount; goodwill?: Amount; cost?: Amount; by: string | null; undone?: boolean }
interface List { businessDate: string; nights: Array<{ date: string; types: NightType[] }>; waiting: number; moved: { items: Moved[]; cost: Amount | null } }
const TOLD = ['NOT_YET', 'CALL', 'AT_DESK', 'MESSAGE'] as const;
const digits = (v: string) => v.replace(/[^\d.]/g, '');

export function Oversold() {
  const { t, locale } = useT(); const { property } = useAuth(); const base = `/v1/properties/${property!.id}`; const route = useRoute(); const setQuery = useSetQuery();
  const list = useLive<List>(`${base}/oversold`, 60_000); const open = route.query.get('night') ?? '';
  if (!list.data) return <Waiting on={list} />;
  const d = list.data;
  return (
    <section className="stack" aria-labelledby="h-ovs">
      <h2 id="h-ovs">{t('ovs.nav')}</h2>
      <p className="muted small">{t('ovs.help')}</p>
      {d.nights.length === 0 ? <p className="okbox">{t('ovs.none')}</p> : (
        <ul className="plain stack">{d.nights.flatMap((n) => n.types.map((x) => { const key = `${n.date}_${x.roomTypeId}`; const on = open === key; return (
          <li key={key} className="card stack">
            <div className="row between wrap"><span><strong>{shortDate(n.date, locale)}</strong> · {x.name} <StatusBadge tone={x.settled ? 'info' : 'danger'} icon={x.settled ? 'info' : 'alert'}>{t('ovs.short', { n: x.short })}</StatusBadge></span>
              <button className={on ? 'small' : 'primary small'} aria-expanded={on} aria-label={`${t(on ? 'ovs.close' : 'ovs.solve')}: ${shortDate(n.date, locale)}, ${x.name}`} onClick={() => setQuery({ night: on ? null : key })}>{t(on ? 'ovs.close' : 'ovs.solve')}</button></div>
            <p className="small">{[t('ovs.booked', { n: x.booked, rooms: x.rooms }), x.held > 0 && t('ovs.held', { n: x.held }), x.groups > 0 && t('ovs.groups', { n: x.groups }), x.closed > 0 && t('ovs.closed', { n: x.closed }), x.overbookLimit > 0 && t('ovs.allowed', { n: x.overbookLimit })].filter(Boolean).join(' · ')}</p>
            {x.note && <p className="small muted">{t(x.settled ? 'ovs.left' : 'ovs.leftWorse', { by: x.note.by ?? '', n: x.note.short })} {x.note.reason}</p>}
            {on && <Solve date={n.date} type={x} base={base} onChanged={list.reload} />}
          </li>); }))}</ul>)}
      <MovedList d={d.moved} base={base} onChanged={list.reload} />
    </section>
  );
}

function Solve({ date, type, base, onChanged }: { date: string; type: NightType; base: string; onChanged: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const a = useAction(); const withStepUp = useStepUp();
  const live = useLive<Detail>(`${base}/oversold/night?roomTypeId=${type.roomTypeId}&date=${date}`, 60_000);
  const [walk, setWalk] = useState<Guest | null>(null); const [move, setMove] = useState<Guest | null>(null); const [why, setWhy] = useState('');
  const d = live.data; if (!d) return <Waiting on={live} />;
  const changed = () => { live.reload(); onChanged(); }; const unsure = d.guests.filter((g) => g.unconfirmed).length;
  const step = (title: string, text: string, facts?: string[]) => <li><strong>{title}</strong> <span className="small">{text}</span>{facts && facts.length > 0 && <ul className="small">{facts.map((f) => <li key={f}>{f}</li>)}</ul>}</li>;
  return (
    <div className="stack">
      <h3>{t('ovs.stepsTitle')}</h3>
      <ol className="stack">
        {step(t('ovs.s1'), t('ovs.s1t'))}
        {step(t('ovs.s2'), t(d.closedRooms.length || d.groupRooms.length ? 'ovs.s2t' : 'ovs.s2none'), [...d.closedRooms.map((r) => t('ovs.closedRoom', { room: r.room, reason: r.reason, to: shortDate(r.to, locale) })), ...d.groupRooms.map((g) => t('ovs.groupRoom', { name: g.name, n: g.rooms }))])}
        {step(t('ovs.s3'), t(d.freeTypes.length ? 'ovs.s3t' : 'ovs.s3none'), d.freeTypes.map((x) => t('ovs.free', { name: x.name, n: x.free })))}
        {step(t('ovs.s4'), t(unsure ? 'ovs.s4t' : 'ovs.s4none', { n: unsure }))}
        {step(t('ovs.s5'), t('ovs.s5t'))}
        {step(t('ovs.s6'), t(d.branches.length ? 'ovs.s6t' : d.branchesUnseen ? 'ovs.s6ask' : 'ovs.s6none'), d.branches.map((b) => t('ovs.free', { name: b.name, n: b.free })))}
      </ol>
      <h3>{t('ovs.who')}</h3>
      <p className="muted small">{t('ovs.whoHelp')}</p>
      <ul className="plain stack">{d.guests.map((g) => (
        <li key={g.lineId} className="card inner stack">
          <div className="row between wrap"><span><Link to={`/reservations/${g.reservationId}`}>{g.guest}</Link> <span className="muted small" dir="ltr">{g.confirmationNo}</span></span>
            <span className="row wrap">{g.held && <StatusBadge tone="info" icon="info">{t('ovs.onHold')}</StatusBadge>}{!g.held && g.unconfirmed && <StatusBadge tone="warn" icon="alert">{t('ovs.atRisk')}</StatusBadge>}{g.keep.map((k) => <StatusBadge key={k} tone="warn" icon="alert">{t(`ovs.k.${k}` as Key)}</StatusBadge>)}</span></div>
          <p className="small">{[`${shortDate(g.arrival, locale)} → ${shortDate(g.departure, locale)}`, t('ovs.nights', { n: g.nights }), t('ovs.people', { n: g.adults + g.children }), t(`src.${g.source}` as Key), g.externalRef, g.expectedArrival && t('ovs.eta', { time: g.expectedArrival }), g.group && t('ovs.ofGroup', { name: g.group }), money(g.total)].filter(Boolean).join(' · ')}{g.phone && <> · <a href={`tel:${g.phone}`} dir="ltr">{g.phone}</a></>}</p>
          {g.specialRequests && <p className="small muted">{t('ovs.asked', { text: g.specialRequests })}</p>}
          {g.movable && can('reservation.cancel') && <div className="actions">
            {d.branches.length > 0 && can('reservation.create') && <button className="small" aria-label={`${t('ovs.toBranch')}: ${g.guest}`} onClick={() => setMove(g)}>{t('ovs.toBranch')}</button>}
            <button className="small" aria-label={`${t('ovs.toHotel')}: ${g.guest}`} onClick={() => setWalk(g)}>{t('ovs.toHotel')}</button></div>}
        </li>))}</ul>
      {can('inventory.overbook') && !type.settled && <fieldset className="stack"><legend>{t('ovs.leave')}</legend><p className="muted small">{t('ovs.leaveHelp')}</p>
        <label>{t('common.reason')}<input value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></label><ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button disabled={a.busy || why.trim().length < 3} onClick={async () => { if (await a.run(() => withStepUp(() => api('POST', `${base}/oversold/accept`, { roomTypeId: type.roomTypeId, date, reason: why.trim() })))) { setWhy(''); changed(); } }}>{t('ovs.leaveIt')}</button></div></fieldset>}
      {walk && <WalkSheet g={walk} base={base} onClose={() => setWalk(null)} onDone={() => { setWalk(null); changed(); }} />}
      {move && <ToBranch g={move} base={base} onClose={() => { setMove(null); changed(); }} />}
    </div>
  );
}

function ToBranch({ g, base, onClose }: { g: Guest; base: string; onClose: () => void }) {
  const r = useLive<ReservationDetail>(`${base}/reservations/${g.reservationId}`, 600_000);
  return r.data ? <MoveBranchSheet r={r.data} ours onClose={onClose} /> : <Waiting on={r} />;
}

interface Costs { price: string; transport: string; goodwill: string }
function CostFields({ v, on }: { v: Costs; on: (v: Costs) => void }) {
  const { t } = useT();
  return <div className="grid2">{(['price', 'transport', 'goodwill'] as const).map((k) => <label key={k}>{t(`ovs.c.${k}` as Key)}<input inputMode="decimal" dir="ltr" value={v[k]} onChange={(e) => on({ ...v, [k]: digits(e.target.value) })} /></label>)}</div>;
}
const told = (t: ReturnType<typeof useT>['t'], v: string, on: (v: string) => void) => <label>{t('ovs.told')}<select value={v} onChange={(e) => on(e.target.value)}>{TOLD.map((x) => <option key={x} value={x}>{t(`ovs.t.${x}` as Key)}</option>)}</select></label>;
const filled = (c: Costs) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== ''));

function WalkSheet({ g, base, onClose, onDone }: { g: Guest; base: string; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const [f, setF] = useState({ hotelName: '', hotelPhone: '', hotelReference: '', guestTold: 'NOT_YET', otaTold: false, back: false, backOn: '', all: false, reason: t('ovs.reason0'), agreed: false }); const [c, setC] = useState<Costs>({ price: '', transport: '', goodwill: '' });
  const [done, setDone] = useState<{ held: Amount | null } | null>(null); const boss = can('inventory.overbook'); const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  const shut = () => (done ? onDone() : onClose());            // the list is read again only now: a night solved leaves it, and would take this message with it
  const ready = f.hotelName.trim().length >= 2 && f.reason.trim().length >= 3 && (!g.ota || f.otaTold) && (!g.keep.length || f.agreed) && (!f.back || !!f.backOn);
  const go = async () => {
    const x = await a.run(() => api<{ depositHeld: Amount | null }>('POST', `${base}/reservations/${g.reservationId}/walk`, { ...(f.all ? {} : { lineIds: [g.lineId] }), hotelName: f.hotelName.trim(), ...(f.hotelPhone.trim() ? { hotelPhone: f.hotelPhone.trim() } : {}), ...(f.hotelReference.trim() ? { hotelReference: f.hotelReference.trim() } : {}),
      guestTold: f.guestTold, ...(g.ota ? { otaTold: f.otaTold } : {}), ...(f.back ? { comesBackOn: f.backOn } : {}), reason: f.reason.trim(), managerAgreed: f.agreed, ...filled(c) }));
    if (x) setDone({ held: x.depositHeld });
  };
  return (
    <Sheet title={t('ovs.walkTitle', { guest: g.guest })} onClose={shut}>
      {done ? <div className="stack"><p className="okbox" role="status">{t(f.back ? 'ovs.doneBack' : 'ovs.done', { guest: g.guest, hotel: f.hotelName })}</p>{done.held && <p className="warnbox">{t('ovs.depositHeld', { amount: money(done.held) })}</p>}{g.ota && <p className="warnbox small">{t('ovs.otaOwn')}</p>}<div className="actions"><button className="primary" onClick={shut}>{t('common.close')}</button></div></div>
        : g.keep.length > 0 && !boss ? <div className="stack"><p className="warnbox" role="alert">{t('ovs.needsManager', { why: g.keep.map((k) => t(`ovs.k.${k}` as Key)).join(', ') })}</p><div className="actions"><button onClick={onClose}>{t('common.close')}</button></div></div> : (
          <div className="stack">
            <p className="small">{shortDate(g.arrival, locale)} → {shortDate(g.departure, locale)} · {t('ovs.people', { n: g.adults + g.children })} · {money(g.total)}</p>
            {g.ota && <label className="check warnbox"><input type="checkbox" checked={f.otaTold} onChange={(e) => set({ otaTold: e.target.checked })} /> {t('ovs.otaFirst', { site: t(`src.${g.source}` as Key) })}</label>}
            {g.keep.length > 0 && <label className="check warnbox"><input type="checkbox" checked={f.agreed} onChange={(e) => set({ agreed: e.target.checked })} /> {t('ovs.agree', { why: g.keep.map((k) => t(`ovs.k.${k}` as Key)).join(', ') })}</label>}
            <fieldset className="stack"><legend>{t('ovs.hotel')}</legend><p className="muted small">{t('ovs.hotelHelp')}</p>
              <label>{t('ovs.hotelName')}<input value={f.hotelName} maxLength={120} onChange={(e) => set({ hotelName: e.target.value })} /></label>
              <div className="grid2"><label>{t('ovs.hotelPhone')} ({t('common.optional')})<input value={f.hotelPhone} maxLength={30} inputMode="tel" dir="ltr" onChange={(e) => set({ hotelPhone: e.target.value })} /></label>
                <label>{t('ovs.hotelRef')} ({t('common.optional')})<input value={f.hotelReference} maxLength={80} onChange={(e) => set({ hotelReference: e.target.value })} /></label></div></fieldset>
            <fieldset className="stack"><legend>{t('ovs.call')}</legend><blockquote className="small">{t('ovs.script', { guest: g.guest, hotel: property!.name, other: f.hotelName.trim() || '…' })}</blockquote>{told(t, f.guestTold, (v) => set({ guestTold: v }))}</fieldset>
            <fieldset className="stack"><legend>{t('ovs.costs')}</legend><p className="muted small">{t('ovs.costsHelp')}</p><CostFields v={c} on={setC} /></fieldset>
            {g.rooms > 1 && <label className="check"><input type="checkbox" checked={f.all} onChange={(e) => set({ all: e.target.checked })} /> {t('ovs.allRooms', { n: g.rooms })}</label>}
            {g.nights > 1 && <><label className="check"><input type="checkbox" checked={f.back} onChange={(e) => set({ back: e.target.checked })} /> {t('ovs.back')}</label>{f.back && <label>{t('ovs.backOn')}<input type="date" dir="ltr" value={f.backOn} min={g.arrival} max={g.departure} onChange={(e) => set({ backOn: e.target.value })} /></label>}</>}
            <label>{t('common.reason')}<input value={f.reason} maxLength={500} onChange={(e) => set({ reason: e.target.value })} /></label>
            <p className="muted small">{t(f.back ? 'ovs.whatBack' : 'ovs.what')}</p>
            <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
            <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={() => void go()}>{t('ovs.go')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
          </div>)}
    </Sheet>
  );
}

function MovedList({ d, base, onChanged }: { d: List['moved']; base: string; onChanged: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const [edit, setEdit] = useState<Moved | null>(null);
  if (!d.items.length) return null;
  return (
    <section className="card stack" aria-labelledby="h-ovs-moved"><h3 id="h-ovs-moved">{t('ovs.moved')}</h3>
      {d.cost && <p className="small">{t('ovs.movedCost', { amount: money(d.cost) })}</p>}
      <ul className="plain stack small">{d.items.map((m) => (
        <li key={m.id} className="row between wrap"><span><Link to={`/reservations/${m.reservationId}`}>{m.guest}</Link> → <strong><bdi>{m.where}</bdi></strong> · <bdi>{shortDate(m.from, locale)} → {shortDate(m.to, locale)}</bdi>{m.comesBack ? ` · ${t('ovs.comesBack')}` : ''}{m.cost ? ` · ${money(m.cost)}` : ''}{m.hotelReference ? ` · ${m.hotelReference}` : ''}{m.by ? ` · ${m.by}` : ''}
          {m.undone && <> <StatusBadge tone="info" icon="info">{t('ovs.undone')}</StatusBadge></>}{m.kind === 'HOTEL' && !m.undone && m.guestTold === 'NOT_YET' && <> <StatusBadge tone="warn" icon="alert">{t('ovs.notTold')}</StatusBadge></>}</span>
          {m.kind === 'HOTEL' && can('reservation.cancel') && <button className="small" aria-label={`${t('ovs.editCosts')}: ${m.guest}`} onClick={() => setEdit(m)}>{t('ovs.editCosts')}</button>}</li>))}</ul>
      {edit && <EditSheet m={edit} base={base} onClose={() => setEdit(null)} onDone={() => { setEdit(null); onChanged(); }} />}
    </section>
  );
}
function EditSheet({ m, base, onClose, onDone }: { m: Moved; base: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const a = useAction(); const [c, setC] = useState<Costs>({ price: m.price!.amount, transport: m.transport!.amount, goodwill: m.goodwill!.amount }); const [said, setSaid] = useState(m.guestTold ?? 'NOT_YET'); const [ref, setRef] = useState(m.hotelReference ?? '');
  return <Sheet title={`${m.guest} → ${m.where}`} onClose={onClose}><div className="stack">
    <CostFields v={c} on={setC} />{told(t, said, setSaid)}<label>{t('ovs.hotelRef')} ({t('common.optional')})<input value={ref} maxLength={80} onChange={(e) => setRef(e.target.value)} /></label>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="primary" disabled={a.busy} onClick={async () => { if (await a.run(() => api('PATCH', `${base}/oversold/walks/${m.id}`, { ...filled(c), guestTold: said, hotelReference: ref.trim() || null }))) onDone(); }}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
  </div></Sheet>;
}
