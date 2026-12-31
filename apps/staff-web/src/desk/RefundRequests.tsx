import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount, RefundRequest } from './types.js';

const METHODS = ['CASH', 'BANK_TRANSFER', 'WALLET', 'CARD_SLIP'] as const;
const OPEN = ['REQUESTED', 'APPROVED'];
export const isOpenRequest = (q: RefundRequest) => OPEN.includes(q.status);

/**
 * The desk asks finance for a refund (or, for a payment entered by mistake, a void). Nothing moves until finance approves:
 * an approved cash refund is then paid out of the desk's own drawer, a transfer is sent by finance.
 */
export function RefundRequestSheet({ kind, payment, suggested, onDone, onClose }: { kind: 'REFUND' | 'VOID'; payment: { id: string; amount: Amount; method: string }; suggested?: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const [amount, setAmount] = useState(suggested ?? payment.amount.amount);
  const [method, setMethod] = useState<string>(payment.method); const [who, setWho] = useState(''); const [reason, setReason] = useState('');
  const { busy, problem, run } = useAction();
  const refund = kind === 'REFUND';
  const ready = reason.trim().length >= 3 && (!refund || (Number(amount) > 0 && (method === 'CASH' || who.trim().length > 0)));
  const go = async () => {
    const body = refund ? { kind, amount: amount.trim(), method, reason: reason.trim(), ...(method !== 'CASH' ? { counterparty: who.trim() } : {}) } : { kind, reason: reason.trim() };
    if (await run(() => api('POST', `/v1/properties/${property!.id}/payments/${payment.id}/requests`, body))) { onDone(); onClose(); }
  };
  return (
    <Sheet title={refund ? t('rq.askRefundTitle') : t('rq.askVoidTitle')} onClose={onClose}>
      <p className="muted">{t('rq.fromPayment', { amount: money(payment.amount), method: t(`pay.m.${payment.method}` as Key) })}</p>
      <p className="small">{refund ? t('rq.askRefundHelp') : t('rq.askVoidHelp')}</p>
      {refund && <>
        <label>{t('pay.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" /></label>
        <label>{t('rq.how')}<select value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map((m) => <option key={m} value={m}>{t(`pay.m.${m}` as Key)}</option>)}</select></label>
        {method === 'CASH' ? <p className="muted small">{t('rq.cashHelp')}</p> : <label>{t('fo.beneficiary')}<input value={who} onChange={(e) => setWho(e.target.value)} placeholder={t('rq.beneficiaryHint')} /></label>}
      </>}
      <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus maxLength={500} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ready} onClick={() => void go()}>{t('rq.send')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

const tone = (s: RefundRequest['status']) => (s === 'DONE' ? 'clean' : s === 'APPROVED' ? 'inspected' : s === 'REQUESTED' ? 'warn' : 'neutral') as 'clean' | 'inspected' | 'warn' | 'neutral';
export const statusText = (q: RefundRequest, t: (k: Key, v?: Record<string, string | number>) => string) => (q.status === 'DONE' ? t(q.kind === 'VOID' ? 'rq.done.VOID' : 'rq.done.REFUND') : t(`rq.s.${q.status}` as Key));

/** The refunds and voids asked for on a bill: where each stands, and what the desk can do about it (pay an approved cash refund out, or withdraw its own request). */
export function RefundRequestList({ items, onChanged }: { items: RefundRequest[]; onChanged: () => void }) {
  return <ul className="plain stack">{items.map((q) => <RequestRow key={q.id} q={q} onChanged={onChanged} />)}</ul>;
}

function RequestRow({ q, onChanged }: { q: RefundRequest; onChanged: () => void }) {
  const { t, locale } = useT(); const { can } = useAuth();
  const { busy, problem, run } = useAction(); const withStepUp = useStepUp();
  const [withdrawing, setWithdrawing] = useState(false); const [why, setWhy] = useState('');
  // once the guest has left on this refund, taking it back is a check-out with a balance: the server asks for step-up and a reason
  const act = async (path: string, body?: unknown) => { if (await run(() => withStepUp(() => api('POST', `/v1/refund-requests/${q.id}/${path}`, body)))) onChanged(); };
  const payOut = q.status === 'APPROVED' && q.kind === 'REFUND' && q.method === 'CASH' && can('refund.request');
  return (
    <li className="card inner small stack rq-row">
      <div className="row between"><span><strong dir="ltr">{q.no}</strong> · {t(q.kind === 'VOID' ? 'rq.void' : 'rq.refund')}{q.method ? ` · ${t(`pay.m.${q.method}` as Key)}` : ''}</span><strong dir="ltr">{money(q.amount)}</strong></div>
      <div className="row between"><Badge tone={tone(q.status)}>{statusText(q, t)}</Badge><span className="muted">{t('rq.askedBy', { n: q.requestedBy ?? '—', date: shortDate(q.requestedAt.slice(0, 10), locale) })}</span></div>
      {q.counterparty && <span className="muted">{t('rq.to', { n: q.counterparty })}</span>}
      <span>{q.reason}</span>
      {q.status === 'REJECTED' && <p className="warnbox small" role="note">{t('rq.turnedDown', { n: q.decidedBy ?? '—', note: q.decisionNote ?? '' })}</p>}
      {q.status === 'REQUESTED' && <span className="muted">{t('rq.waiting')}</span>}
      {q.status === 'APPROVED' && <span className="muted">{t('rq.approvedBy', { n: q.decidedBy ?? '—' })}{q.method !== 'CASH' ? ` ${t('rq.financeSends')}` : ''}</span>}
      {q.status === 'DONE' && (q.refundReceiptNo || q.reference) && <span className="muted" dir="ltr">{[q.refundReceiptNo, q.reference].filter(Boolean).join(' · ')}</span>}
      {(payOut || (q.mine && isOpenRequest(q))) && (
        <div className="row">
          {payOut && <button className="primary" disabled={busy} onClick={() => void act('pay-cash')}>{t('rq.payOut', { amount: money(q.amount) })}</button>}
          {q.mine && isOpenRequest(q) && (!withdrawing
            ? <button className="link" disabled={busy} onClick={() => setWithdrawing(true)}>{t('rq.withdraw')}</button>
            : <><input aria-label={t('rq.withdrawWhy')} placeholder={t('rq.withdrawWhy')} value={why} maxLength={500} onChange={(e) => setWhy(e.target.value)} />
              <button className="danger" disabled={busy} onClick={() => void act('cancel', why.trim() ? { note: why.trim() } : {})}>{t('rq.withdrawNow')}</button><button disabled={busy} onClick={() => setWithdrawing(false)}>{t('common.cancel')}</button></>)}
        </div>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </li>
  );
}
