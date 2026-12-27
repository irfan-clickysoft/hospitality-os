import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { CANCEL_REASONS, REASON_NOTE, type ReasonCode } from '../lib/cancelReasons.js';
import { bookingLink } from '../lib/booking-link.js';
import { useAuth, useLive } from '../state.js';
import { Link } from '../shell/router.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from './DiscountApproval.js';
import { segName, useSegments } from './Segments.js';
import type { ListItem } from './types.js';

/**
 * Phase 2 D4 slice 4: one change to many bookings at once, picked on the bookings list. Each booking is changed as it would be alone, by the server, one after
 * the other: those that cannot be changed are listed with the reason, and the others go ahead. Nothing is undone in a batch.
 */
export const BULK_KINDS = ['NOTE', 'SEGMENT', 'PRICE', 'CANCEL', 'DEPOSIT', 'CHARGE', 'CHECK_PAYMENTS'] as const;
export type BulkKind = (typeof BULK_KINDS)[number];
const RIGHT: Record<BulkKind, string> = { NOTE: 'reservation.modify', SEGMENT: 'reservation.modify', PRICE: 'reservation.modify', CANCEL: 'reservation.cancel', DEPOSIT: 'payment.take', CHARGE: 'folio.post', CHECK_PAYMENTS: 'payment.take' };
const CODES = ['MISC', 'FNB', 'FNB_DIGITAL', 'LAUNDRY', 'TRANSPORT_OWNED', 'TRANSPORT_THIRDPARTY', 'MINIBAR'] as const;
const HOWS = ['PCT', 'OFF', 'PRICE', 'RAISE_PCT', 'NEW_RATE'] as const;
type How = (typeof HOWS)[number];
const amountOk = (v: string) => /^\d{1,9}(\.\d{1,2})?$/.test(v.trim());
type Amount = { amount: string; currency: string };
export interface RunResult { reservationId: string | null; lineId: string; confirmationNo: string | null; guest: string | null; ok: boolean; code?: string; message?: string; detail?: Record<string, unknown> }
export interface BulkRun { id: string; kind: BulkKind; params: Record<string, unknown>; asked: number; done: number; failed: number; results?: RunResult[]; status: 'RUNNING' | 'DONE'; at: string; finishedAt: string | null; by: string | null }

export function BulkChange({ items, onClose, onDone }: { items: ListItem[]; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const kinds = BULK_KINDS.filter((k) => can(RIGHT[k]));
  const [kind, setKind] = useState<BulkKind | ''>('');
  const [runId] = useState(() => crypto.randomUUID());                     // the same run however often it is sent: the server does it once
  const [text, setText] = useState(''); const [segment, setSegment] = useState('');
  const [how, setHow] = useState<How>('PCT'); const [value, setValue] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const [code, setCode] = useState<ReasonCode | ''>(''); const [reason, setReason] = useState('');
  const [amount, setAmount] = useState(''); const [txn, setTxn] = useState<(typeof CODES)[number]>('MISC'); const [desc, setDesc] = useState('');
  const [result, setResult] = useState<BulkRun | null>(null);
  const segs = useSegments();
  const { busy, problem, run } = useAction();
  const n = items.length;
  const inHouse = items.filter((i) => i.status === 'CHECKED_IN').length;
  const bookings = new Set(items.map((i) => i.reservationId)).size;

  const action = ((): Record<string, unknown> | null => {
    switch (kind) {
      case 'NOTE': return text.trim().length >= 2 ? { kind, text: text.trim() } : null;
      case 'SEGMENT': return segment ? { kind, code: segment } : null;
      case 'PRICE': {
        const v = how === 'NEW_RATE' ? (value.trim() || '0') : value.trim();
        const okV = amountOk(v) && (how === 'NEW_RATE' ? Number(v) <= 100 : Number(v) > 0) && (how !== 'PCT' || Number(v) <= 100) && (how !== 'RAISE_PCT' || Number(v) <= 300);
        return okV && why.code ? { kind, how, value: v, reason: whyBody(why) } : null;
      }
      case 'CANCEL': return code ? { kind, code, reason: reason.trim().length >= 3 ? reason.trim() : REASON_NOTE[code] } : null;
      case 'DEPOSIT': return !amount.trim() ? { kind } : amountOk(amount) && Number(amount) > 0 ? { kind, amount: amount.trim() } : null;
      case 'CHARGE': return amountOk(amount) && Number(amount) > 0 && desc.trim().length >= 2 ? { kind, txnCode: txn, amount: amount.trim(), description: desc.trim() } : null;
      case 'CHECK_PAYMENTS': return { kind };
      default: return null;
    }
  })();
  const go = async () => {
    const r = await run(() => api<BulkRun>('POST', `/v1/properties/${property!.id}/bulk-runs`, { runId, lineIds: items.map((i) => i.lineId), action }));
    if (r) { setResult(r); onDone(); }
  };
  const count = kind === 'CHARGE' ? inHouse : ['NOTE', 'SEGMENT', 'CANCEL', 'DEPOSIT', 'CHECK_PAYMENTS'].includes(kind) ? bookings : n;

  return (
    <Sheet title={t('bu.title', { n })} onClose={onClose} wide sticky={busy}>
      {result ? <RunView run={result} onClose={onClose} /> : (<>
        <p className="muted small">{t('bu.help')}</p>
        <details><summary>{t('bu.picked', { n })}</summary>
          <ul className="plain small">{items.map((i) => <li key={i.lineId}>{i.guest.fullName} · {i.confirmationNo} · {shortDate(i.arrival, locale)} → {shortDate(i.departure, locale)}{i.assignedRoom ? ` · ${t('d.room')} ${i.assignedRoom}` : ''}</li>)}</ul></details>
        <fieldset className="stack"><legend>{t('bu.what')}</legend>
          {kinds.map((k) => <label key={k} className="radio"><input type="radio" name="bulk-kind" checked={kind === k} onChange={() => setKind(k)} /> {t(`bu.k.${k}` as Key)}</label>)}
        </fieldset>
        {kind === 'NOTE' && <label>{t('bu.note')}<textarea value={text} maxLength={500} rows={3} onChange={(e) => setText(e.target.value)} /></label>}
        {kind === 'SEGMENT' && <label>{t('bu.segment')}<select value={segment} onChange={(e) => setSegment(e.target.value)}><option value="">—</option>
          {(segs.data?.items ?? []).filter((s) => s.active).map((s) => <option key={s.code} value={s.code}>{segName(s, locale)}</option>)}</select></label>}
        {kind === 'PRICE' && (<>
          <label>{t('bu.howLabel')}<select value={how} onChange={(e) => { setHow(e.target.value as How); setValue(''); }}>{HOWS.map((h) => <option key={h} value={h}>{t(`bu.how.${h}` as Key)}</option>)}</select></label>
          <label>{t(`bu.val.${how}` as Key)}<input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" dir="ltr" placeholder={how === 'NEW_RATE' ? '0' : how === 'PCT' || how === 'RAISE_PCT' ? '10' : '9000'} /></label>
          <p className="muted small">{t('bu.priceHelp')}</p>
          <DiscountReasonField value={why} onChange={setWhy} />
        </>)}
        {kind === 'CANCEL' && (<>
          <label>{t('bu.cancelWhy')}<select value={code} onChange={(e) => setCode(e.target.value as ReasonCode | '')}><option value="">—</option>{CANCEL_REASONS.map((c) => <option key={c} value={c}>{t(`cr.${c}` as Key)}</option>)}</select></label>
          <label>{t('bu.cancelNote')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
          <p className="warnbox small">{t('bu.cancelHelp')}</p>
        </>)}
        {kind === 'DEPOSIT' && (<>
          <label>{t('bu.depAmount')}<input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" dir="ltr" placeholder={t('bu.depAmountPh')} /></label>
          <p className="muted small">{t('bu.depHelp')}</p>
        </>)}
        {kind === 'CHARGE' && (<>
          <label>{t('chg.kind')}<select value={txn} onChange={(e) => setTxn(e.target.value as typeof txn)}>{CODES.map((c) => <option key={c} value={c}>{t(`chg.${c}` as Key)}</option>)}</select></label>
          <label>{t('bu.chgDesc')}<input value={desc} maxLength={100} onChange={(e) => setDesc(e.target.value)} /></label>
          <label>{t('bu.chgAmount')}<input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" dir="ltr" placeholder="1500" /></label>
          <p className="muted small">{t('bu.chgHelp', { n: inHouse })}</p>
        </>)}
        {kind === 'CHECK_PAYMENTS' && <p className="muted small">{t('bu.checkHelp')}</p>}
        {kind && <p role="status"><strong>{t(`bu.count.${kind}` as Key, { n: count })}</strong></p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions">
          <button className="primary" disabled={busy || !action || count === 0} onClick={() => void go()}>{busy ? t('bu.working', { n: count }) : t('bu.go', { n: count })}</button>
          <button onClick={onClose} disabled={busy}>{t('common.cancel')}</button></div>
      </>)}
    </Sheet>
  );
}

/** What became of each booking: those not changed first, with the reason and a way to the booking. */
export function RunView({ run, onClose }: { run: BulkRun; onClose: () => void }) {
  const { t, err } = useT();
  const res = run.results ?? [];
  const why = (r: RunResult) => { const known = err(r.code); return known === t('err.generic') && r.message ? r.message : known; };   // the server's words where the screen has none of its own
  const bad = res.filter((r) => !r.ok); const good = res.filter((r) => r.ok);
  const link = (r: RunResult) => (r.reservationId ? <Link to={bookingLink(r.reservationId, r.lineId)}>{r.guest} · {r.confirmationNo}</Link> : <span>{t('bu.unknown')}</span>);
  return (<>
    <p className={run.failed ? 'warn big' : 'ok big'} role="status">{run.failed ? t('bu.someFailed', { done: run.done, failed: run.failed }) : `✓ ${t('bu.allDone', { n: run.done })}`}</p>
    {run.status === 'RUNNING' && <p className="muted small">{t('bu.stillRunning')}</p>}
    {bad.length > 0 && (<>
      <h3>{t('bu.notChanged')}</h3>
      <ul className="plain stack" aria-label={t('bu.notChanged')}>{bad.map((r) => <li key={r.lineId} className="card inner">{link(r)}<br /><span className="error small">{why(r)}</span></li>)}</ul>
    </>)}
    {good.length > 0 && <details open={!bad.length}><summary>{t('bu.changed', { n: good.length })}</summary>
      <ul className="plain small" aria-label={t('bu.changedList')}>{good.map((r) => <li key={r.lineId}>{link(r)}{detailText(r, t) ? ` · ${detailText(r, t)}` : ''}</li>)}</ul></details>}
    <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
  </>);
}
function detailText(r: RunResult, t: ReturnType<typeof useT>['t']): string {
  const d = r.detail; if (!d) return '';
  if (d.unchanged) return t('bu.d.unchanged');
  if (d.outcome) return t(`bu.d.${String(d.outcome)}` as Key);
  if (d.newTotal) return t('bu.d.newTotal', { total: money(d.newTotal as Amount) });
  if (d.amount && typeof d.amount === 'object') return t('bu.d.asked', { amount: money(d.amount as Amount) });
  if (d.fee) return t('bu.d.fee', { fee: money(d.fee as Amount) });
  return '';
}

/** The last runs at the branch, and what became of each booking in one. */
export function RecentRuns() {
  const { t, locale } = useT();
  const { property } = useAuth();
  const list = useLive<{ items: BulkRun[] }>(`/v1/properties/${property!.id}/bulk-runs`, 60_000);
  const [open, setOpen] = useState<BulkRun | null>(null);
  const show = async (id: string) => { try { setOpen(await api<BulkRun>('GET', `/v1/properties/${property!.id}/bulk-runs/${id}`)); } catch { /* stays closed */ } };
  const items = list.data?.items ?? [];
  return (
    <section aria-labelledby="h-bulk" className="card">
      <h3 id="h-bulk">{t('bu.recent')}</h3>
      {!items.length ? <p className="muted small">{t('bu.noneYet')}</p> : (
        <ul className="plain stack">{items.map((r) => (
          <li key={r.id} className="row between">
            <span>{t(`bu.k.${r.kind}` as Key)} · <span className="muted small">{new Date(r.at).toLocaleString(locale === 'ur' ? 'ur-PK' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' })}{r.by ? ` · ${r.by}` : ''}</span><br />
              <span className="small">{t('bu.tally', { done: r.done, failed: r.failed })}</span></span>
            <button onClick={() => void show(r.id)}>{t('bu.open')}</button>
          </li>))}</ul>)}
      {open && <Sheet title={t(`bu.k.${open.kind}` as Key)} onClose={() => setOpen(null)} wide><RunView run={open} onClose={() => setOpen(null)} /></Sheet>}
    </section>
  );
}
