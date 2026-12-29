import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { ReservationDetail } from './types.js';

/**
 * Phase 2, work package D1, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): a guest's tax exemption certificate on the booking (15.25).
 * Everyone who sees the bill sees the certificates; recording or removing one takes the right to adjust a bill (with a second factor).
 */
interface Amount { amount: string; currency: string }
interface Item { id: string; certificateNo: string; issuedBy: string; covers: string[]; validFrom: string; validTo: string; note: string | null; recordedBy: string | null; removedBy: string | null; removedAt: string | null }
interface List { codes: string[]; stay: { from: string | null; to: string | null }; items: Item[] }

export function TaxExemptions({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const path = `/v1/properties/${property!.id}/reservations/${r.id}/tax-exemptions`;
  const d = useLive<List>(path, 120_000, `tx:${r.id}`);
  const [msg, setMsg] = useState<string | null>(null);
  if (!d.data) return <Waiting on={d} rows={1} />;
  const v = d.data;
  const live = v.items.filter((x) => !x.removedAt);
  const manage = can('folio.adjust') && !['CANCELLED', 'NO_SHOW'].includes(r.status);
  const done = (m: string) => { setMsg(m); d.reload(); onChanged(); };
  return (
    <section className="block stack" aria-labelledby="h-tx">
      <h2 id="h-tx">{t('tx.title')}</h2>
      <p className="muted small">{t('tx.help')}</p>
      {msg && <p className="okbox" role="status">{msg}</p>}
      {v.items.length === 0 ? <p className="muted small">{t('tx.none')}</p> : (
        <ul className="plain stack">{v.items.map((x) => (
          <li key={x.id} className={`card inner stack small${x.removedAt ? ' muted' : ''}`} aria-label={x.certificateNo}>
            <div className="row between wrap"><strong dir="ltr">{x.certificateNo}</strong><span>{x.issuedBy}</span></div>
            <span>{t('tx.covers')}: {x.covers.length ? x.covers.join(', ') : t('tx.allTaxes')} · {shortDate(x.validFrom, locale)}{x.validTo !== x.validFrom ? ` – ${shortDate(x.validTo, locale)}` : ''}</span>
            {x.note && <span>{x.note}</span>}
            <span className="muted">{x.removedAt ? t('tx.removed', { name: x.removedBy ?? '' }) : t('tx.recorded', { name: x.recordedBy ?? '' })}</span>
            {manage && !x.removedAt && <Remove path={`${path}/${x.id}`} no={x.certificateNo} onDone={() => done(t('tx.removedMsg'))} />}
          </li>))}</ul>)}
      {manage && (v.codes.length === 0 ? <p className="muted small">{t('tx.noCodes')}</p>
        : <Record path={path} codes={v.codes} stay={v.stay} open={live.length === 0} onDone={(already) => done(Number(already.amount) > 0 ? `${t('tx.saved')} ${t('tx.already', { amount: money(already) })}` : t('tx.saved'))} />)}
    </section>
  );
}

function Record({ path, codes, stay, open, onDone }: { path: string; codes: string[]; stay: List['stay']; open: boolean; onDone: (already: Amount) => void }) {
  const { t } = useT();
  const withStepUp = useStepUp();
  const a = useAction();
  const blank = { no: '', by: '', covers: [] as string[], from: '', to: '', note: '' };
  const [f, setF] = useState(blank);
  const ok = f.no.trim().length >= 2 && f.by.trim().length >= 2 && (!f.from || !f.to || f.to >= f.from);
  const save = async () => {
    const body = { certificateNo: f.no.trim(), issuedBy: f.by.trim(), covers: f.covers, ...(f.from ? { validFrom: f.from } : {}), ...(f.to ? { validTo: f.to } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) };
    const x = await a.run(() => withStepUp(() => api<{ alreadyCharged: Amount }>('POST', path, body)));
    if (x) { setF(blank); onDone(x.alreadyCharged); }
  };
  return (
    <details className="card inner" open={open}>
      <summary>{t('tx.record')}</summary>
      <div className="stack">
        <div className="grid2"><label>{t('tx.no')}<input value={f.no} maxLength={60} onChange={(e) => setF({ ...f, no: e.target.value })} dir="ltr" /></label>
          <label>{t('tx.issuedBy')}<input value={f.by} maxLength={120} onChange={(e) => setF({ ...f, by: e.target.value })} /></label></div>
        <div className="stack" role="group" aria-labelledby="tx-covers"><span id="tx-covers">{t('tx.covers')}</span>
          <div className="chips wrap">{codes.map((c) => <label key={c} className="check"><input type="checkbox" checked={f.covers.includes(c)} onChange={(e) => setF({ ...f, covers: e.target.checked ? [...f.covers, c] : f.covers.filter((y) => y !== c) })} /> {c}</label>)}</div>
          <span className="muted small">{f.covers.length === 0 ? t('tx.allTaxes') : f.covers.join(', ')}</span>
        </div>
        <div className="grid2"><label>{t('tx.from')}<input type="date" value={f.from} min={stay.from ?? undefined} onChange={(e) => setF({ ...f, from: e.target.value })} /></label>
          <label>{t('tx.to')}<input type="date" value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })} /></label></div>
        <span className="muted small">{t('tx.stayDefault')}</span>
        <label>{t('tx.note')}<input value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button className="primary" disabled={a.busy || !ok} onClick={save}>{t('tx.record')}</button></div>
      </div>
    </details>
  );
}

function Remove({ path, no, onDone }: { path: string; no: string; onDone: () => void }) {
  const { t } = useT();
  const withStepUp = useStepUp();
  const a = useAction();
  const [asking, setAsking] = useState(false); const [why, setWhy] = useState('');
  if (!asking) return <div><button className="small" aria-label={t('tx.removeOf', { no })} onClick={() => setAsking(true)}>{t('tx.remove')}</button></div>;
  return (
    <div className="stack">
      <label>{t('tx.reason')}<input value={why} maxLength={300} autoFocus onChange={(e) => setWhy(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="danger" disabled={a.busy || why.trim().length < 3} onClick={async () => { if (await a.run(() => withStepUp(() => api('DELETE', path, { reason: why.trim() })))) onDone(); }}>{t('tx.confirmRemove')}</button>
        <button onClick={() => setAsking(false)}>{t('common.cancel')}</button></div>
    </div>
  );
}
