import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { newKey } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Dep { id: string; number: string; reservationId: string; confirmationNo: string; guest: string; method: string; reference: string | null; takenOn: string; daysHeld: number; amount: string; refunded: string; applied: string; held: string; status: 'HELD' | 'SETTLED' }
const METHODS = ['CASH', 'CARD_SLIP', 'WALLET', 'BANK_TRANSFER'] as const;
const clean = (v: string) => v.replace(/[^\d.]/g, '').replace(/(\..*)\./g, '$1').replace(/^(\d*\.\d{0,2}).*$/, '$1');

/** A guarantee the guest leaves — not payment for the stay. Held apart from the bill, then handed back or applied to what the guest owes. */
export function SecurityDeposits({ reservationId, onChange }: { reservationId: string; onChange?: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const list = useLive<{ items: Dep[] }>(`${base}/reservations/${reservationId}/security-deposits`, 30_000);
  const { busy, problem, run } = useAction(); const key = useMemo(newKey, []);
  const [adding, setAdding] = useState(false); const [f, setF] = useState({ amount: '', method: 'CASH' as (typeof METHODS)[number], reference: '', note: '' });
  const [act, setAct] = useState<{ d: Dep; kind: 'refund' | 'apply'; amount: string; reason: string } | null>(null);
  if (!list.data) return <Waiting on={list} />;
  const items = list.data.items; const take = can('payment.take'); const done = () => { list.reload(); onChange?.(); };
  if (items.length === 0 && !take) return null;
  return (
    <section className="stack" aria-label={t('sd.title')}>
      <div className="row between"><h3>{t('sd.title')}</h3>{take && <button onClick={() => setAdding(true)}>{t('sd.take')}</button>}</div>
      {items.length === 0 ? <p className="muted small">{t('sd.none')}</p> : <ul>{items.map((d) => (
        <li key={d.id}><span dir="ltr">{d.number}</span> · <strong dir="ltr">{d.held}</strong> {t('sd.held')} <span className="muted small">({t('sd.of')} {d.amount}, {t(`pay.m.${d.method}` as never)})</span> <Badge tone={d.status === 'HELD' ? 'warn' : 'neutral'}>{t(`sd.st.${d.status}` as never)}</Badge>
          {d.status === 'HELD' && <> {can('folio.post') && <button className="link" onClick={() => setAct({ d, kind: 'apply', amount: d.held, reason: '' })}>{t('sd.apply')}</button>} {can('payment.refund') && <button className="link" onClick={() => setAct({ d, kind: 'refund', amount: d.held, reason: '' })}>{t('sd.handBack')}</button>}</>}</li>))}</ul>}
      <p className="muted small">{t('sd.help')}</p>
      {adding && (
        <Sheet title={t('sd.take')} onClose={() => setAdding(false)}>
          <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', `${base}/reservations/${reservationId}/security-deposits`, { amount: f.amount, method: f.method, ...(f.reference.trim() ? { reference: f.reference.trim() } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) }, { 'idempotency-key': key }))) { setAdding(false); setF({ ...f, amount: '', reference: '', note: '' }); done(); } }}>
            <label>{t('pay.amount' as never)}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label>
            <label>{t('sd.method')}<select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value as (typeof METHODS)[number] })}>{METHODS.map((m) => <option key={m} value={m}>{t(`pay.m.${m}` as never)}</option>)}</select></label>
            {f.method !== 'CASH' && <label>{t('sd.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" /></label>}
            <label>{t('sd.note')}<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button type="button" onClick={() => setAdding(false)}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !f.amount || Number(f.amount) <= 0}>{t('sd.take')}</button></div>
          </form>
        </Sheet>)}
      {act && (
        <Sheet title={`${act.d.number} · ${act.kind === 'apply' ? t('sd.apply') : t('sd.handBack')}`} onClose={() => setAct(null)}>
          <p className="muted small">{act.kind === 'apply' ? t('sd.applyHelp') : t('sd.handBackHelp')}</p>
          <label>{t('pay.amount' as never)}<input inputMode="decimal" value={act.amount} onChange={(e) => setAct({ ...act, amount: clean(e.target.value) })} dir="ltr" /></label>
          <label>{t('sd.reason')}<input value={act.reason} onChange={(e) => setAct({ ...act, reason: e.target.value })} maxLength={300} /></label>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button onClick={() => setAct(null)}>{t('common.cancel')}</button><button className="primary" disabled={busy || !act.amount || Number(act.amount) <= 0 || act.reason.trim().length < 3} onClick={async () => { if (await run(() => api('POST', `${base}/security-deposits/${act.d.id}/${act.kind}`, { amount: act.amount, reason: act.reason }))) { setAct(null); done(); } }}>{act.kind === 'apply' ? t('sd.apply') : t('sd.handBack')}</button></div>
        </Sheet>)}
    </section>
  );
}

/** Every deposit still being held, oldest first, so none is forgotten after the guest leaves. */
export function SecurityDepositsTab() {
  const { t } = useT(); const { property } = useAuth(); const d = useLive<{ items: Dep[]; heldTotal: string }>(`/v1/properties/${property!.id}/security-deposits?status=HELD`, 30_000);
  if (!d.data) return <Waiting on={d} />;
  const rows = [...d.data.items].sort((a, b) => b.daysHeld - a.daysHeld);
  return (
    <section className="stack">
      <h2>{t('sd.tabTitle')}</h2><p className="muted">{t('sd.tabHelp')}</p>
      <p><strong>{t('sd.totalHeld')}:</strong> <span dir="ltr">{d.data.heldTotal}</span></p>
      {rows.length === 0 ? <Empty text={t('sd.noneHeld')} /> : (
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('sd.number')}</th><th scope="col">{t('sd.guest')}</th><th scope="col">{t('sd.held')}</th><th scope="col">{t('sd.days')}</th></tr></thead>
          <tbody>{rows.map((r) => <tr key={r.id}><th scope="row" dir="ltr">{r.number}</th><td>{r.guest} · <span dir="ltr">{r.confirmationNo}</span></td><td dir="ltr">{r.held}</td><td>{r.daysHeld}</td></tr>)}</tbody></table></div>)}
    </section>
  );
}
