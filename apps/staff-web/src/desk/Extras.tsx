import { useState } from 'react';
import { Link } from '../shell/router.js';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Pkg } from './Packages.js';
import type { ReservationDetail } from './types.js';
import { DriversPanel, TransferControls, useDrivers, type TransferDue } from './Transport.js';

/** Phase 2, work package D1, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): extras booked with the stay (an airport pick-up, a cake, late check-out),
 *  a package added to one booking on top of its rate, and the day's list of what the desk has to arrange. */
interface Amount { amount: string; currency: string }
type Kind = 'ITEM' | 'TRANSFER';
export interface Addon { id: string; code: string; name: string; description: string | null; kind: Kind; txnCode: string; price: string; status: 'ACTIVE' | 'INACTIVE'; hkPost?: boolean; version: number }
interface Transfer { direction: 'ARRIVAL' | 'DEPARTURE'; flight: string | null; place: string | null; passengers?: number | null }
interface Extra {
  id: string; lineId: string; lineNo: number; kind: Kind | 'PACKAGE'; name: string; quantity: number; serviceDate: string; serviceTime: string | null; transfer: Transfer | null; note: string | null;
  amount: Amount; onBill: Amount; nights: number | null; bookedBy: string | null; cancelled: { at: string; by: string | null } | null;
}
interface Due { id: string; reservationId: string; confirmationNo: string; guest: string; phone: string | null; room: string | null; kind: Kind; name: string; quantity: number; serviceDate: string; serviceTime: string | null; transfer: Transfer | null; note: string | null;
  driver: TransferDue['driver']; tripDone: boolean }
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const CODE = /^[A-Z0-9_-]{2,16}$/;
const LIVE = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];
const zero = (a: Amount) => /^0+(\.0+)?$/.test(a.amount);

/** The extras of this hotel that guests can book with their stay, under Rates. */
export function Addons({ base }: { base: string }) {
  const { t } = useT(); const { can } = useAuth(); const edit = can('rate.manage');
  const list = useLive<{ items: Addon[]; chargeCodes: Array<{ code: string; name: string }> }>(`${base}/addons`, 120_000);
  const [open, setOpen] = useState<Addon | 'new' | null>(null);
  const [showOff, setShowOff] = useState(false);
  const items = list.data?.items ?? [];
  const off = items.filter((a) => a.status === 'INACTIVE');
  const shown = showOff ? items : items.filter((a) => a.status === 'ACTIVE');
  return (
    <section className="card stack" aria-labelledby="h-addons">
      <h3 id="h-addons">{t('ex.listTitle')}</h3>
      <p className="muted small">{t('ex.listHelp')}</p>
      {shown.length > 0 ? (
        <ul className="rows stack" aria-label={t('ex.listTitle')}>{shown.map((a) => (
          <li key={a.id} className="linecard" aria-label={a.name}>
            <div className="row between"><span><strong>{a.name}</strong> <span className="muted small" dir="ltr">{a.code}</span></span>{a.status === 'INACTIVE' ? <StatusBadge tone="neutral" icon="clock">{t('ex.off')}</StatusBadge> : null}</div>
            <p className="small"><span dir="ltr">{a.price}</span> · {t(`chg.${a.txnCode}` as Key)}{a.kind === 'TRANSFER' ? ` · ${t('ex.kind.TRANSFER')}` : ''}{a.hkPost ? ` · ${t('ex.hkPostShort')}` : ''}</p>
            {a.description ? <p className="small muted">{a.description}</p> : null}
            {edit && <div className="actions"><button className="small" onClick={() => setOpen(a)}>{t('ex.change')}</button></div>}
          </li>))}</ul>
      ) : list.data && !off.length ? <p className="muted small">{t('ex.none')}</p> : null}
      {off.length > 0 && <div><button className="small" aria-expanded={showOff} onClick={() => setShowOff(!showOff)}>{showOff ? t('ex.hideOff') : t('ex.showOff', { n: off.length })}</button></div>}
      {edit && open === null && <div className="actions"><button onClick={() => setOpen('new')}>{t('ex.add')}</button></div>}
      {edit && open !== null && list.data && <AddonForm key={open === 'new' ? 'new' : open.id} base={base} addon={open === 'new' ? null : open} codes={list.data.chargeCodes}
        onDone={() => { setOpen(null); list.reload(); }} onCancel={() => setOpen(null)} />}
    </section>
  );
}

function AddonForm({ base, addon, codes, onDone, onCancel }: { base: string; addon: Addon | null; codes: Array<{ code: string; name: string }>; onDone: () => void; onCancel: () => void }) {
  const { t } = useT(); const a = useAction();
  const [f, setF] = useState({ code: addon?.code ?? '', name: addon?.name ?? '', description: addon?.description ?? '', kind: addon?.kind ?? ('ITEM' as Kind), txnCode: addon?.txnCode ?? 'MISC', price: addon?.price ?? '', active: addon ? addon.status === 'ACTIVE' : true, hkPost: addon?.hkPost ?? false });
  const ready = CODE.test(f.code) && f.name.trim().length >= 2 && MONEY.test(f.price) && Number(f.price) > 0;
  const body = { name: f.name.trim(), description: f.description.trim() || null, kind: f.kind, txnCode: f.txnCode, price: f.price, hkPost: f.kind === 'ITEM' && f.hkPost };
  const save = async () => {
    const x = await a.run(() => (addon ? api('PATCH', `${base}/addons/${addon.id}`, { ...body, status: f.active ? 'ACTIVE' : 'INACTIVE', version: addon.version }) : api('POST', `${base}/addons`, { code: f.code, ...body })));
    if (x) onDone();
  };
  return (
    <fieldset className="stack"><legend>{addon ? t('ex.changeOf', { name: addon.name }) : t('ex.add')}</legend>
      <div className="grid4">
        <label>{t('ex.code')}<input value={f.code} maxLength={16} dir="ltr" disabled={!!addon} placeholder="PICKUP" onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></label>
        <label>{t('ex.name')}<input value={f.name} maxLength={80} placeholder={t('ex.namePh')} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>{t('ex.price')}<input inputMode="decimal" dir="ltr" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value.trim() })} /></label>
        <label>{t('ex.chargeAs')}<select value={f.txnCode} onChange={(e) => setF({ ...f, txnCode: e.target.value })}>{codes.map((c) => <option key={c.code} value={c.code}>{t(`chg.${c.code}` as Key)}</option>)}</select></label>
      </div>
      <label>{t('ex.kind')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind })}><option value="ITEM">{t('ex.kind.ITEM')}</option><option value="TRANSFER">{t('ex.kind.TRANSFER')}</option></select></label>
      <label>{t('ex.description')}<input value={f.description} maxLength={300} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      {f.kind === 'ITEM' && <label className="check"><input type="checkbox" checked={f.hkPost} onChange={(e) => setF({ ...f, hkPost: e.target.checked })} /> {t('ex.hkPost')} <span className="muted small">{t('ex.hkPostHint')}</span></label>}
      {addon && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('ex.active')}</label>}
      {addon && <p className="muted small">{t('ex.keepsBooked')}</p>}
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={save}>{t('ex.save')}</button><button onClick={onCancel}>{t('pk.cancel')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </fieldset>
  );
}

/** The extras booked on a booking, on its overview: book one, add a package on top of the rate, or cancel one. */
export function StayExtras({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const d = useLive<{ items: Extra[] }>(`${base}/reservations/${r.id}/extras`, 60_000, `ex:${r.id}`);
  const [mode, setMode] = useState<'extra' | 'package' | null>(null); const [msg, setMsg] = useState<string | null>(null);
  const may = can('reservation.modify');
  const lines = r.lines.filter((l) => LIVE.includes(l.status));
  if (!d.data) return <Waiting on={d} rows={1} />;
  const items = d.data.items;
  if (!items.length && (!may || !lines.length)) return null;
  const done = (m: string) => { setMsg(m); setMode(null); d.reload(); onChanged(); };
  return (
    <section className="block stack" aria-labelledby="h-ex">
      <h2 id="h-ex">{t('xs.title')}</h2>
      <p className="muted small">{t('xs.help')}</p>
      {msg && <p className="okbox" role="status">{msg}</p>}
      {items.length === 0 ? <p className="muted small">{t('ex.nothing')}</p> : (
        <ul className="plain stack" aria-label={t('xs.title')}>{items.map((x) => <ExtraRow key={x.id} base={base} r={r} x={x} may={may} onCancelled={() => done(t('ex.wasCancelled'))} />)}</ul>)}
      {may && lines.length > 0 && (mode === 'extra' ? <BookExtra base={base} r={r} lines={lines} onDone={() => done(t('ex.booked'))} onCancel={() => setMode(null)} />
        : mode === 'package' ? <AddPackage base={base} r={r} lines={lines} onDone={() => done(t('ex.booked'))} onCancel={() => setMode(null)} />
        : <div className="actions"><button onClick={() => { setMsg(null); setMode('extra'); }}>{t('ex.book')}</button><button onClick={() => { setMsg(null); setMode('package'); }}>{t('ex.bookPkg')}</button></div>)}
    </section>
  );
}

function transferLine(t: ReturnType<typeof useT>['t'], x: { transfer: Transfer | null }) {
  if (!x.transfer) return null;
  const tr = x.transfer;
  return [t(`ex.dir.${tr.direction}` as Key), tr.flight, tr.place, tr.passengers ? `${t('ex.passengers')}: ${tr.passengers}` : null].filter(Boolean).join(' · ');
}

function ExtraRow({ base, r, x, may, onCancelled }: { base: string; r: ReservationDetail; x: Extra; may: boolean; onCancelled: () => void }) {
  const { t, locale } = useT(); const a = useAction();
  const when = x.kind === 'PACKAGE' ? `${shortDate(x.serviceDate, locale)} · ${t('xs.nights', { n: x.nights ?? 0 })}` : `${shortDate(x.serviceDate, locale)}${x.serviceTime ? ` ${x.serviceTime}` : ''}`;
  return (
    <li className="linecard" aria-label={x.name}>
      <div className="row between wrap">
        <span><strong>{x.name}</strong>{x.quantity > 1 ? ` × ${x.quantity}` : ''} <span className="muted small">{when}{r.lines.length > 1 ? ` · ${t('ex.roomN', { n: x.lineNo })}` : ''}</span></span>
        <span className="row"><span dir="ltr">{money(x.amount)}</span>{x.cancelled ? <StatusBadge tone="neutral" icon="clock">{t('ex.cancelled')}</StatusBadge> : null}</span>
      </div>
      {x.transfer && <p className="small">{transferLine(t, x)}</p>}
      {x.note && <p className="small muted">{x.note}</p>}
      {!zero(x.onBill) && <p className="small muted">{t('ex.onBill', { amount: money(x.onBill) })}</p>}
      {may && !x.cancelled && <div className="actions"><button className="small" disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `${base}/reservations/${r.id}/extras/${x.id}/cancel`, {}))) onCancelled(); }}>{t('ex.cancel')}</button></div>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </li>
  );
}

type L = ReservationDetail['lines'][number];
function RoomField({ lines, value, onChange }: { lines: L[]; value: string; onChange: (id: string) => void }) {
  const { t } = useT();
  if (lines.length < 2) return null;
  return <label>{t('ex.room')}<select value={value} onChange={(e) => onChange(e.target.value)}>{lines.map((l) => <option key={l.id} value={l.id}>{t('ex.roomN', { n: l.lineNo })}{l.assignedRoom ? ` · ${l.assignedRoom.number}` : ''}</option>)}</select></label>;
}

function BookExtra({ base, r, lines, onDone, onCancel }: { base: string; r: ReservationDetail; lines: L[]; onDone: () => void; onCancel: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const a = useAction();
  const list = useLive<{ items: Addon[] }>(`${base}/addons`, 120_000);
  const bd = property!.businessDate;
  const [lineId, setLineId] = useState(lines[0]!.id);
  const line = lines.find((l) => l.id === lineId) ?? lines[0]!;
  const first = line.arrival > bd ? line.arrival : bd;
  const [f, setF] = useState({ addonId: '', day: first, time: '', quantity: '1', direction: '' as '' | 'ARRIVAL' | 'DEPARTURE', flight: '', place: '', passengers: '', note: '' });
  if (!list.data) return <Waiting on={list} rows={1} />;
  const addons = list.data.items.filter((x) => x.status === 'ACTIVE');
  if (!addons.length) return <div className="stack"><p className="muted small">{t('ex.noneToBook')}</p><div className="actions"><button onClick={onCancel}>{t('pk.cancel')}</button></div></div>;
  const chosen = addons.find((x) => x.id === f.addonId) ?? null;
  const transfer = chosen?.kind === 'TRANSFER';
  const direction = f.direction || (f.day === line.departure ? 'DEPARTURE' : 'ARRIVAL');
  const qty = Number(f.quantity);
  const ready = !!chosen && f.day >= first && f.day <= line.departure && Number.isInteger(qty) && qty >= 1 && qty <= 20;
  const book = async () => {
    const x = await a.run(() => api('POST', `${base}/reservations/${r.id}/extras`, { lineId: line.id, addonId: chosen!.id, quantity: qty, serviceDate: f.day, serviceTime: f.time || null, note: f.note.trim() || null,
      ...(transfer ? { transfer: { direction, flight: f.flight.trim() || null, place: f.place.trim() || null, passengers: f.passengers ? Number(f.passengers) : null } } : {}) }));
    if (x) onDone();
  };
  return (
    <fieldset className="stack"><legend>{t('ex.book')}</legend>
      <div className="grid4">
        <RoomField lines={lines} value={lineId} onChange={(id) => { setLineId(id); const l = lines.find((x) => x.id === id)!; setF({ ...f, day: l.arrival > bd ? l.arrival : bd }); }} />
        <label>{t('ex.what')}<select value={f.addonId} onChange={(e) => setF({ ...f, addonId: e.target.value })}><option value="">—</option>{addons.map((x) => <option key={x.id} value={x.id}>{x.name} · {x.price}</option>)}</select></label>
        <label>{t('ex.day')}<input type="date" dir="ltr" value={f.day} min={first} max={line.departure} onChange={(e) => setF({ ...f, day: e.target.value })} /></label>
        <label>{t('ex.time')}<input type="time" dir="ltr" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></label>
        <label>{t('ex.qty')}<input inputMode="numeric" dir="ltr" value={f.quantity} onChange={(e) => setF({ ...f, quantity: e.target.value.trim() })} /></label>
      </div>
      {f.day === line.departure && <p className="muted small">{t('ex.lastDay')}</p>}
      {transfer && <div className="grid4">
        <label>{t('ex.direction')}<select value={direction} onChange={(e) => setF({ ...f, direction: e.target.value as 'ARRIVAL' | 'DEPARTURE' })}><option value="ARRIVAL">{t('ex.dir.ARRIVAL')}</option><option value="DEPARTURE">{t('ex.dir.DEPARTURE')}</option></select></label>
        <label>{t('ex.flight')}<input dir="ltr" maxLength={20} value={f.flight} placeholder="PK-301" onChange={(e) => setF({ ...f, flight: e.target.value })} /></label>
        <label>{t('ex.place')}<input maxLength={120} value={f.place} placeholder={t('ex.placePh')} onChange={(e) => setF({ ...f, place: e.target.value })} /></label>
        <label>{t('ex.passengers')}<input inputMode="numeric" dir="ltr" value={f.passengers} onChange={(e) => setF({ ...f, passengers: e.target.value.replace(/\D/g, '').slice(0, 2) })} /></label>
      </div>}
      <label>{t('ex.note')}<input maxLength={200} value={f.note} placeholder={t('ex.notePh')} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={book}>{t('xs.confirm')}</button><button onClick={onCancel}>{t('pk.cancel')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </fieldset>
  );
}

function AddPackage({ base, r, lines, onDone, onCancel }: { base: string; r: ReservationDetail; lines: L[]; onDone: () => void; onCancel: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const a = useAction();
  const list = useLive<{ items: Pkg[] }>(`${base}/packages`, 120_000);
  const bd = property!.businessDate;
  const [lineId, setLineId] = useState(lines[0]!.id); const [packageId, setPackageId] = useState(''); const [note, setNote] = useState('');
  if (!list.data) return <Waiting on={list} rows={1} />;
  const pkgs = list.data.items.filter((p) => p.status === 'ACTIVE' && (!p.sellFrom || p.sellFrom <= bd) && (!p.sellTo || bd <= p.sellTo));
  if (!pkgs.length) return <div className="stack"><p className="muted small">{t('pk.noneYet')}</p><div className="actions"><button onClick={onCancel}>{t('pk.cancel')}</button></div></div>;
  const book = async () => { if (await a.run(() => api('POST', `${base}/reservations/${r.id}/extras`, { lineId, packageId, note: note.trim() || null }))) onDone(); };
  return (
    <fieldset className="stack"><legend>{t('ex.bookPkg')}</legend>
      <p className="muted small">{t('ex.pkgHelp')}</p>
      <div className="grid4">
        <RoomField lines={lines} value={lineId} onChange={setLineId} />
        <label>{t('ex.pkg')}<select value={packageId} onChange={(e) => setPackageId(e.target.value)}><option value="">—</option>{pkgs.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      </div>
      {packageId && <p className="small">{t('pk.parts')}: {pkgs.find((p) => p.id === packageId)!.parts.map((x) => `${x.name} (${x.price} ${t(`pk.basis.${x.basis}` as Key)})`).join(' · ')}</p>}
      <label>{t('ex.note')}<input maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <div className="actions"><button className="primary" disabled={!packageId || a.busy} onClick={book}>{t('xs.confirm')}</button><button onClick={onCancel}>{t('pk.cancel')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </fieldset>
  );
}

/** On Today: the pick-ups, drop-offs and other extras to arrange today and tomorrow. */
export function ExtrasDue() {
  const { t } = useT(); const { property, can } = useAuth();
  const d = useLive<{ from: string; to: string; items: Due[] }>(property && can('reservation.view') ? `/v1/properties/${property.id}/extras` : null, 120_000);
  const drivers = useDrivers(!!d.data?.items.some((x) => x.kind === 'TRANSFER'));
  if (!d.data?.items.length) return null;
  const hasTransfer = d.data.items.some((x) => x.kind === 'TRANSFER');
  const days = [d.data.from, d.data.to].filter((x, i, a) => a.indexOf(x) === i);
  return (
    <section className="card stack" aria-labelledby="h-exdue">
      <h2 id="h-exdue">{t('ex.dueTitle')} ({d.data.items.length})</h2>
      {days.map((day, i) => {
        const items = d.data!.items.filter((x) => x.serviceDate === day);
        if (!items.length) return null;
        return (<div key={day} className="stack">
          <h3>{t(i === 0 ? 'ex.today' : 'ex.tomorrow')}</h3>
          <ul className="plain stack" aria-label={t(i === 0 ? 'ex.today' : 'ex.tomorrow')}>{items.map((x) => (
            <li key={x.id} aria-label={x.name}>
              <div className="row between wrap"><span>{x.serviceTime ? <strong dir="ltr">{x.serviceTime} </strong> : null}{x.name}{x.quantity > 1 ? ` × ${x.quantity}` : ''}</span>
                <Link to={`/reservations/${x.reservationId}`}>{x.room ? `${x.room} · ` : ''}{x.guest}</Link></div>
              {x.transfer && <p className="small">{transferLine(t, x)}</p>}
              {x.note && <p className="small muted">{x.note}</p>}
              {x.kind === 'TRANSFER' && <TransferControls x={x} drivers={drivers.data?.items ?? []} onChanged={d.reload} />}
            </li>))}</ul>
        </div>);
      })}
      {hasTransfer && <DriversPanel drivers={drivers.data?.items ?? []} onChanged={drivers.reload} />}
    </section>
  );
}
