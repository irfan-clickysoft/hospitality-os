import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { Field, StatusBadge } from '../ui/ds.js';
import { Empty, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the branch's housekeeping settings (inspection, touch-ups, turndown and
 * its evening time), and minibar and laundry posted from the housekeeping phone to the bill of the guest in the room (12.28).
 */
export interface HkSettingsData { requireInspection: boolean; pickup: boolean; turndown: 'OFF' | 'VIP' | 'ALL'; turndownAt: string }

/** For a manager, under the board. */
export function HkSettings({ data, onSaved }: { data: HkSettingsData; onSaved: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const a = useAction();
  const [f, setF] = useState(data);
  const [saved, setSaved] = useState(false);
  const fresh = JSON.stringify(data);
  useEffect(() => { setF(JSON.parse(fresh) as HkSettingsData); }, [fresh]);   // saved here or by someone else: show what is stored
  const changed = JSON.stringify(f) !== JSON.stringify(data);
  const timeOk = /^(1[5-9]|2[0-1]):[0-5]\d$|^22:00$/.test(f.turndownAt);
  const save = async () => {
    setSaved(false);
    const x = await a.run(() => api('PUT', `/v1/properties/${property!.id}/housekeeping/settings`, f));
    if (x) { setSaved(true); onSaved(); }
  };
  return (
    <details className="card">
      <summary><strong>{t('hks.title')}</strong></summary>
      <div className="stack">
        <label className="check"><input type="checkbox" checked={f.requireInspection} onChange={(e) => setF({ ...f, requireInspection: e.target.checked })} /> {t('hks.inspection')}</label>
        <label className="check"><input type="checkbox" checked={f.pickup} onChange={(e) => setF({ ...f, pickup: e.target.checked })} /> {t('hks.pickup')}</label>
        <p className="muted small">{t('hks.pickupHint')}</p>
        <div className="grid2">
          <Field label={t('hks.turndown')}>{(p) => (
            <select {...p} value={f.turndown} onChange={(e) => setF({ ...f, turndown: e.target.value as HkSettingsData['turndown'] })}>
              <option value="OFF">{t('hks.td.OFF')}</option><option value="VIP">{t('hks.td.VIP')}</option><option value="ALL">{t('hks.td.ALL')}</option>
            </select>)}</Field>
          <Field label={t('hks.turndownAt')} hint={t('hks.turndownAtHint')}>{(p) => <input {...p} type="time" dir="ltr" min="15:00" max="22:00" step={900} disabled={f.turndown === 'OFF'} value={f.turndownAt} onChange={(e) => setF({ ...f, turndownAt: e.target.value })} />}</Field>
        </div>
        <div className="actions"><button className="primary" disabled={!changed || !timeOk || a.busy} onClick={() => void save()}>{t('common.save')}</button></div>
        {saved && !changed && <p role="status" className="small"><StatusBadge tone="ok" icon="check">{t('hks.saved')}</StatusBadge></p>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      </div>
    </details>
  );
}

interface Options { businessDate: string; items: Array<{ id: string; code: string; name: string; txnCode: string; price: string }>; rooms: Array<{ id: string; number: string }> }
interface Posted { id: string; room: string | null; item: string; quantity: number; amount: string; by: string | null; at: string; reversed: boolean }

/** The housekeeping phone: choose the room, count what was taken or sent for washing, post it to the guest's bill. Needs a connection. */
export function HkCharges() {
  const { t } = useT(); const { property } = useAuth(); const a = useAction();
  const base = `/v1/properties/${property!.id}/housekeeping`;
  const o = useLive<Options>(`${base}/charge-options`, 120_000);
  const day = useLive<{ date: string; items: Posted[] }>(`${base}/charges`, 120_000);
  const [room, setRoom] = useState('');
  const [qty, setQty] = useState<Record<string, number>>({});
  const [note, setNote] = useState('');
  const [done, setDone] = useState<string | null>(null);
  if (!o.data) return <Waiting on={o} />;
  const lines = o.data.items.filter((i) => (qty[i.id] ?? 0) > 0);
  const total = lines.reduce((s, i) => s + Number(i.price) * (qty[i.id] ?? 0), 0);
  const roomNo = o.data.rooms.find((r) => r.id === room)?.number ?? '';
  const totalText = total.toLocaleString('en-PK', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
  const step = (id: string, by: number) => setQty({ ...qty, [id]: Math.max(0, Math.min(20, (qty[id] ?? 0) + by)) });
  const post = async () => {
    setDone(null);
    const x = await a.run(() => api<{ room: string; total: string }>('POST', `${base}/charges`, { roomId: room, items: lines.map((i) => ({ addonId: i.id, quantity: qty[i.id] })), note: note.trim() || null }));
    if (x) { setDone(t('hc.posted', { total: x.total, room: x.room })); setQty({}); setNote(''); setRoom(''); day.reload(); }
  };
  return (
    <section className="stack">
      <h2>{t('hc.title')}</h2>
      {done && <p className="okbox" role="status">{done}</p>}
      {o.data.items.length === 0 ? <Empty text={t('hc.noItems')} /> : o.data.rooms.length === 0 ? <Empty text={t('hc.noRooms')} /> : (
        <div className="card stack">
          <Field label={t('hc.room')}>{(p) => (
            <select {...p} value={room} onChange={(e) => { setRoom(e.target.value); setDone(null); }}>
              <option value="">{t('hc.pickRoom')}</option>
              {o.data!.rooms.map((r) => <option key={r.id} value={r.id}>{r.number}</option>)}
            </select>)}</Field>
          <ul className="plain stack" aria-label={t('hc.items')}>{o.data.items.map((i) => (
            <li key={i.id} className="row between" aria-label={i.name}>
              <span><strong>{i.name}</strong> <span className="muted small" dir="ltr">{i.price}</span></span>
              <span className="row" style={{ gap: 6, alignItems: 'center' }}>
                <button className="small" aria-label={`${t('hc.less')}: ${i.name}`} disabled={!qty[i.id]} onClick={() => step(i.id, -1)}>−</button>
                <output aria-label={`${t('hc.qty')}: ${i.name}`} style={{ minWidth: 24, textAlign: 'center' }}>{qty[i.id] ?? 0}</output>
                <button className="small" aria-label={`${t('hc.more')}: ${i.name}`} onClick={() => step(i.id, 1)}>+</button>
              </span>
            </li>))}</ul>
          <Field label={t('hc.note')}>{(p) => <input {...p} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
          <div className="actions"><button className="primary" disabled={!room || !lines.length || a.busy} onClick={() => void post()}>{room && lines.length ? t('hc.post', { total: totalText, room: roomNo }) : t('hc.postPlain')}</button></div>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        </div>
      )}
      <div className="card stack">
        <h3>{t('hc.today')}</h3>
        {!day.data ? <Waiting on={day} rows={1} /> : day.data.items.length === 0 ? <p className="muted small">{t('hc.none')}</p> : (
          <ul className="plain stack" aria-label={t('hc.today')}>{day.data.items.map((x) => (
            <li key={x.id} className="row between wrap">
              <span><strong>{x.room}</strong> · {x.item}{x.quantity > 1 ? ` × ${x.quantity}` : ''} {x.reversed && <StatusBadge tone="neutral" icon="clock">{t('hc.reversed')}</StatusBadge>}</span>
              <span className="muted small"><span dir="ltr">{x.amount}</span>{x.by ? ` · ${x.by}` : ''}</span>
            </li>))}</ul>)}
      </div>
    </section>
  );
}
