import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Field } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import type { Amount, ReservationDetail } from './types.js';
import { homeCountry } from '../lib/home.js';

/**
 * Phase 2, work package D4, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): a second guest sharing the room on a bill of their own (04.07), and a
 * one-night booking used during the day only, priced for its hours (04.08). Both sit on the booking, under each room still to come or in the house.
 */
interface Share { id: string; lineId: string; lineNo: number; guest: { id: string; name: string; phone: string | null }; percent: number; note: string | null;
  bill: { folioId: string; window: number; balance: Amount; status: string }; since: string; ended: { at: string } | null }
interface GuestHit { id: string; fullName: string; phone: string | null }

export function RoomShares({ r, lineId, onChanged }: { r: ReservationDetail; lineId: string; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const a = useAction();
  const line = r.lines.find((l) => l.id === lineId);
  const base = `/v1/properties/${property!.id}/reservations/${r.id}`;
  const d = useLive<{ items: Share[] }>(line ? `${base}/shares` : null, 60_000);
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState(''); const [hits, setHits] = useState<GuestHit[]>([]); const [who, setWho] = useState<GuestHit | null>(null);
  const [name, setName] = useState(''); const [phone, setPhone] = useState('');
  const [pct, setPct] = useState('50'); const [note, setNote] = useState('');
  const [editing, setEditing] = useState<string | null>(null); const [newPct, setNewPct] = useState('');
  useEffect(() => {
    if (q.trim().length < 3) { setHits([]); return; }
    const h = setTimeout(() => { api<{ items: GuestHit[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(q.trim())}`).then((x) => setHits(x.items.slice(0, 5))).catch(() => setHits([])); }, 300);
    return () => clearTimeout(h);
  }, [q]);
  if (!line || !d.data) return null;
  const mine = d.data.items.filter((s) => s.lineId === lineId);
  const active = mine.filter((s) => !s.ended);
  const live = ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(line.status);
  const may = can('reservation.modify') && live;
  if (!mine.length && !may) return null;
  const taken = active.reduce((x, s) => x + s.percent, 0);
  const full = active.length + 2 > line.adults;
  const reset = () => { setOpen(false); setQ(''); setWho(null); setName(''); setPhone(''); setPct('50'); setNote(''); a.clear(); };
  const add = async () => {
    const x = await a.run(async () => {
      const guestId = who ? who.id : (await api<{ id: string }>('POST', '/v1/guests', { fullName: name.trim(), ...(phone.trim() ? { phone: phone.trim() } : {}), nationality: homeCountry() })).id;
      return api('POST', `${base}/rooms/${lineId}/shares`, { guestId, percent: Number(pct), ...(note.trim() ? { note: note.trim() } : {}) });
    });
    if (x) { reset(); d.reload(); onChanged(); }
  };
  const change = async (s: Share) => { const x = await a.run(() => api('PATCH', `${base}/shares/${s.id}`, { percent: Number(newPct) })); if (x) { setEditing(null); d.reload(); onChanged(); } };
  const end = async (s: Share) => { const x = await a.run(() => api('POST', `${base}/shares/${s.id}/end`, {})); if (x) { d.reload(); onChanged(); } };
  const pctOk = /^\d{1,3}(\.\d{1,2})?$/.test(pct) && Number(pct) <= 100 - taken;
  return (
    <div className="stack">
      <h3>{t('sh.title')}</h3>
      {mine.length === 0 && <p className="small muted">{t('sh.none')}</p>}
      {mine.map((s) => (
        <div key={s.id} className="linecard row between" aria-label={t('sh.who', { name: s.guest.name })}>
          <span className="stack" style={{ gap: 2 }}>
            <strong>{s.guest.name}{s.ended && <span className="badge" style={{ marginInlineStart: 6 }}>{t('sh.ended')}</span>}</strong>
            <span className="small">{t('sh.pays', { pct: s.percent, n: s.bill.window })} · <span dir="ltr">{money(s.bill.balance)}</span></span>
            {s.note && <span className="small muted">{s.note}</span>}
          </span>
          {may && !s.ended && (editing === s.id ? (
            <span className="row" style={{ gap: 6 }}>
              <input aria-label={t('sh.newPct', { name: s.guest.name })} inputMode="decimal" dir="ltr" style={{ width: 70 }} value={newPct} onChange={(e) => setNewPct(e.target.value)} />
              <button className="small primary" disabled={a.busy || !/^\d{1,3}(\.\d{1,2})?$/.test(newPct)} onClick={() => void change(s)}>{t('common.save')}</button>
              <button className="small" onClick={() => setEditing(null)}>{t('common.cancel')}</button>
            </span>
          ) : (
            <span className="row" style={{ gap: 6 }}>
              <button className="small" onClick={() => { setEditing(s.id); setNewPct(String(s.percent)); }}>{t('sh.change')}</button>
              <button className="small" disabled={a.busy} onClick={() => void end(s)}>{t('sh.end')}</button>
            </span>
          ))}
        </div>
      ))}
      {may && !open && (full
        ? <p className="small muted">{t('sh.full', { n: line.adults })}</p>
        : <div className="row between"><span className="small muted">{t('sh.hint')}</span><button className="small" onClick={() => setOpen(true)}>{t('sh.add')}</button></div>)}
      {may && open && (
        <fieldset className="stack"><legend>{t('sh.add')}</legend>
          {who ? <p>{t('sh.guest')}: <strong>{who.fullName}</strong>{who.phone ? <> · <span dir="ltr">{who.phone}</span></> : null} <button className="link small" onClick={() => setWho(null)}>{t('sh.other')}</button></p> : (<>
            <Field label={t('sh.find')} hint={t('sh.findHint')}>{(p) => <input {...p} value={q} onChange={(e) => setQ(e.target.value)} />}</Field>
            {hits.length > 0 && <ul className="plain small">{hits.filter((h) => h.id !== r.guest.id).map((h) => <li key={h.id}><button className="link" onClick={() => setWho(h)}>{h.fullName}{h.phone ? ` · ${h.phone}` : ''}</button></li>)}</ul>}
            <p className="muted small">{t('sh.orNew')}</p>
            <div className="grid2">
              <Field label={t('sh.name')}>{(p) => <input {...p} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />}</Field>
              <Field label={t('sh.phone')}>{(p) => <input {...p} value={phone} inputMode="tel" dir="ltr" maxLength={20} onChange={(e) => setPhone(e.target.value)} />}</Field>
            </div></>)}
          <div className="grid2">
            <Field label={t('sh.pct')} hint={t('sh.pctHint', { left: 100 - taken })}>{(p) => <input {...p} inputMode="decimal" dir="ltr" value={pct} onChange={(e) => setPct(e.target.value)} />}</Field>
            <Field label={t('sh.note')}>{(p) => <input {...p} value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} />}</Field>
          </div>
          <p className="small muted">{t('sh.how')}</p>
          <div className="actions">
            <button className="primary" disabled={a.busy || !pctOk || (!who && name.trim().length < 2)} onClick={() => void add()}>{t('sh.save')}</button>
            <button onClick={reset}>{t('common.cancel')}</button>
          </div>
        </fieldset>
      )}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

/** A one-night booking used during the day: the hours, and its price from the branch's short-stay steps or one a manager sets. */
export function DayUse({ r, lineId, onChanged }: { r: ReservationDetail; lineId: string; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const a = useAction();
  const line = r.lines.find((l) => l.id === lineId);
  const [open, setOpen] = useState(false);
  const [from, setFrom] = useState(line?.dayUse?.from ?? '10:00'); const [to, setTo] = useState(line?.dayUse?.to ?? '16:00'); const [price, setPrice] = useState('');
  const [result, setResult] = useState<{ percent: number | null; price: Amount } | null>(null);
  if (!line || line.nights !== 1 || !['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(line.status)) return null;
  const may = can('reservation.modify');
  if (!line.dayUse && !may) return null;
  const path = `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${lineId}/day-use`;
  const save = async () => {
    const x = await a.run(() => api<{ dayUse: { percent: number | null; price: Amount } | null }>('PUT', path, { from, to, ...(price.trim() ? { amount: price.trim() } : {}) }));
    if (x) { setOpen(false); setPrice(''); setResult(x.dayUse); onChanged(); }
  };
  const off = async () => { const x = await a.run(() => api('PUT', path, { off: true })); if (x) { setResult(null); onChanged(); } };
  return (
    <div className="stack">
      <h3>{t('du.title')}</h3>
      {line.dayUse && !open ? (
        <div className="linecard row between">
          <span className="stack" style={{ gap: 2 }}>
            <strong>{t('du.set', { from: line.dayUse.from, to: line.dayUse.to })}</strong>
            <span className="small">{result ? (result.percent !== null ? t('du.priceRule', { pct: result.percent, price: money(result.price) }) : t('du.priceOwn', { price: money(result.price) })) : t('du.price', { price: money(line.total) })}</span>
            <span className="small muted">{t('du.held')}</span>
          </span>
          {may && <span className="row" style={{ gap: 6 }}>
            <button className="small" onClick={() => { setFrom(line.dayUse!.from); setTo(line.dayUse!.to); setOpen(true); }}>{t('du.change')}</button>
            <button className="small" disabled={a.busy} onClick={() => void off()}>{t('du.off')}</button>
          </span>}
        </div>
      ) : !open ? (
        <div className="row between"><span className="small muted">{t('du.hint')}</span><button className="small" onClick={() => setOpen(true)}>{t('du.make')}</button></div>
      ) : (
        <div className="stack">
          <div className="grid2">
            <Field label={t('du.from')}>{(p) => <input {...p} type="time" dir="ltr" value={from} onChange={(e) => setFrom(e.target.value)} />}</Field>
            <Field label={t('du.to')}>{(p) => <input {...p} type="time" dir="ltr" value={to} onChange={(e) => setTo(e.target.value)} />}</Field>
          </div>
          {can('reservation.override_rate') && <Field label={t('du.own')} hint={t('du.ownHint')}>{(p) => <input {...p} inputMode="decimal" dir="ltr" value={price} onChange={(e) => setPrice(e.target.value)} />}</Field>}
          <p className="small muted">{t('du.how')}</p>
          <div className="actions">
            <button className="primary" disabled={a.busy || !from || !to || to <= from} onClick={() => void save()}>{t('du.save')}</button>
            <button onClick={() => { setOpen(false); a.clear(); }}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

/** On a booking's overview, for each room still to come or in the house: who shares it and whether it is a day use. */
export function StaySharing({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT();
  const lines = r.lines.filter((l) => ['OPTION', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT'].includes(l.status));
  if (!lines.length) return null;
  return <>{lines.map((l) => (
    <section key={l.id} className="block" aria-labelledby={`h-sh-${l.id}`}>
      <h2 id={`h-sh-${l.id}`}>{lines.length > 1 ? t('sh.sectionN', { n: l.lineNo }) : t('sh.section')}</h2>
      <DayUse r={r} lineId={l.id} onChanged={onChanged} />
      <RoomShares r={r} lineId={l.id} onChanged={onChanged} />
    </section>))}</>;
}
