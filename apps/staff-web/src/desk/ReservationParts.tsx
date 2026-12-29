import { CANCEL_REASONS, INITIATORS, NO_SHOW_REASONS, REASON_INITIATOR, REASON_NOTE, type Initiator, type ReasonCode } from '../lib/cancelReasons.js';
import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { isNegative, money, houseCurrency } from '../lib/format.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { AccountPicker } from './AccountPicker.js';
import { OtaClaimPanel } from './OtaClaims.js';
import { CompanyBillings } from './BillToCompany.js';
import { InvoicePanel } from './Invoices.js';
import type { Amount, CancelFacts, FolioView, Line, Posting, ReservationDetail } from './types.js';
import { DiscountReasonField, noWhy, type DiscountWhy } from './DiscountApproval.js';
import { DocButtons } from './Documents.js';
import { AccountName } from '../ui/AccountName.js';
import { BillState } from './BillState.js';
import { CancelEffect } from './CancelEffect.js';
import { OnlineDeposits, type Online, type OnlineRequest } from './OnlineDeposit.js';
import { RefundRequestList, RefundRequestSheet, isOpenRequest } from './RefundRequests.js';
import { CorrectLineSheet, CorrectionList, correctable, isOpenCorrection } from './BillCorrections.js';

/** Pieces of the reservation workspace that are dialogs or panels in their own right: cancel / no-show, the bill, and fixing a payment. */
export function CancelSheet({ r, line, noShow, onDone, onClose }: { r: ReservationDetail; line?: Line; noShow: boolean; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const { property, can } = useAuth();
  const withStepUp = useStepUp();
  const [code, setCode] = useState<ReasonCode | ''>(noShow ? 'DID_NOT_ARRIVE' : ''); const [initiator, setInitiator] = useState<Initiator>('GUEST'); const [reason, setReason] = useState(''); const [waive, setWaive] = useState(false);
  const pick = (c: ReasonCode | '') => { setCode(c); if (c) setInitiator(REASON_INITIATOR[c]); };
  const { busy, problem, run } = useAction();
  const several = !!line && r.lines.length > 1;
  const go = async () => {
    const base = `/v1/properties/${property!.id}/reservations/${r.id}`;
    const note = reason.trim() || (code ? REASON_NOTE[code] : '');
    const body = { reason: note, code, initiator, waiveFee: waive };
    const x = await run(() => withStepUp(() => api('POST', `${base}/${noShow ? 'no-show' : 'cancel'}`, { ...body, ...(line ? { lineIds: [line.id] } : {}) })));
    if (x) { onDone(); onClose(); }
  };
  return (
    <Sheet title={several ? t(noShow ? 'd.noShowRoom' : 'd.cancelRoom') : noShow ? t('d.noShow') : t('d.cancel')} onClose={onClose}>
      {several && <p><strong>{line.assignedRoom ? `${t('d.room')} ${line.assignedRoom.number} · ` : ''}{line.roomType.name}</strong><br /><span className="muted small">{t('d.onlyThisRoom')}</span></p>}
      <p className="muted">{t('d.cancelNote')}</p>
      <label>{t('cr.reason')}<select value={code} onChange={(e) => pick(e.target.value as ReasonCode | '')} autoFocus><option value="">—</option>{(noShow ? NO_SHOW_REASONS : CANCEL_REASONS).map((c) => <option key={c} value={c}>{t(`cr.${c}` as Key)}</option>)}</select></label>
      <label>{t('cr.startedBy')}<select value={initiator} onChange={(e) => setInitiator(e.target.value as Initiator)}>{INITIATORS.map((x) => <option key={x} value={x}>{t(`cr.i.${x}` as Key)}</option>)}</select></label>
      <label>{t('common.note')}{code && code !== 'OTHER' ? ` (${t('common.optional')})` : ''}<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {can('reservation.waive_fee') && <label className="check"><input type="checkbox" checked={waive} onChange={(e) => setWaive(e.target.checked)} /> {t('d.waive')}</label>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !code || (code === 'OTHER' && reason.trim().length < 3)} onClick={go}>{t('act.confirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

/** A guest marked as a no-show, often by the night audit, who came after all: their room of the booking comes back as an arrival, and the no-show fee goes. */
export function CameAfterAllSheet({ r, line, onDone, onClose }: { r: ReservationDetail; line: Line; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const others = r.lines.some((l) => l.id !== line.id && l.status === 'NO_SHOW');
  const go = async () => { if (await run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/reservations/${r.id}/reinstate`, { reason: 'The guest came after all', lineIds: [line.id] })))) { onDone(); onClose(); } };
  return (
    <Sheet title={t('cb.go')} onClose={onClose}>
      {r.lines.length > 1 && <p><strong>{line.roomType.name}</strong><br /><span className="muted small">{t('d.onlyThisRoom')}</span></p>}
      <p>{t(others ? 'cb.textOthers' : 'cb.text')}</p>
      <p className="muted small">{t('cb.nights')}</p>
      <StepUpSlot />
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('cb.confirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>);
}

/** A manager waives a cancellation or no-show charge that is already on the bill, such as one the night audit put there. The charge and its tax come off; the original stays, struck through. */
export function WaiveFeeSheet({ r, balance, onDone, onClose }: { r: ReservationDetail; balance: Amount | null; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const [reason, setReason] = useState('');
  const off = r.penalty.onBill ?? r.penalty.amount;
  const credit = balance ? Number(off.amount) - Number(balance.amount) : 0;
  const go = async () => { if (await run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/reservations/${r.id}/waive-fee`, { reason: reason.trim() })))) { onDone(); onClose(); } };
  return (
    <Sheet title={t('wf.title')} onClose={onClose}>
      <div className="card inner row between"><span>{t(r.penalty.reason === 'NO_SHOW' ? 'rs.feeNoShow' : 'rs.feeCancel')}</span><strong dir="ltr">{money(off)}</strong></div>
      <p className="muted small">{t('wf.help')}</p>
      {credit > 0.004 && <p className="warnbox small" role="note">{t('wf.credit', { amount: money({ amount: credit.toFixed(2), currency: off.currency }) })}</p>}
      <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus maxLength={300} /></label>
      <StepUpSlot />
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || reason.trim().length < 3} onClick={() => void go()}>{t('wf.go')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>);
}

/** Whether this person may waive what the booking is still charged for cancelling or not arriving. */
export const mayWaive = (r: ReservationDetail, can: (p: string) => boolean) => can('reservation.waive_fee') && Number(r.penalty.onBill?.amount ?? 0) > 0;

export function FolioPanel({ f, r, online, open, onAskAgain, onChanged }: { f: FolioView | null; r: ReservationDetail; online: Online | null; onAskAgain: (q: OnlineRequest) => void; open: (k: 'pay' | 'deposit' | 'askonline' | 'charge' | 'void' | 'refund' | 'pdiscount' | 'waive', paymentId?: string, postingId?: string) => void; onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  // the desk without a manager's refund or void asks finance for one instead
  const [ask, setAsk] = useState<{ kind: 'REFUND' | 'VOID'; p: FolioView['payments'][number] } | null>(null);
  const [wrong, setWrong] = useState<Posting | null>(null);
  if (!f) return <Spinner />;
  const fixable = new Set(correctable(f, can('folio.adjust')).map((p) => p.id));
  const bal = f.folio?.balance;
  const requests = f.requests ?? []; const corrections = f.corrections ?? [];
  const asked = (paymentId: string) => requests.some((q) => q.payment.id === paymentId && isOpenRequest(q));
  // a payment on a closed bill can still be cancelled (the bill opens again); a refund needs the bill open first
  const canAsk = (p: FolioView['payments'][number], kind: 'REFUND' | 'VOID') => p.status === 'CAPTURED' && p.kind !== 'REFUND' && !(kind === 'VOID' && p.online) && (f.folio?.status === 'OPEN' || (kind === 'VOID' && f.folio?.status === 'CLOSED')) && can('refund.request') && !asked(p.id);
  return (
    <div className="stack">
      <div className="card inner">
        <div className="row between"><span>{t('co.balanceNow')} {f.folio ? <span className="muted small" dir="ltr">{f.folio.folioNo}</span> : ''}</span><strong className={bal && bal.amount !== '0.00' ? (isNegative(bal) ? 'ok' : 'error') : ''}>{bal ? money(bal) : money({ amount: '0.00', currency: houseCurrency() })}</strong></div>
        {f.projection.unpostedNights > 0 && <p className="muted small">{t('fo.projection', { due: money(f.projection.unpostedDue), end: money(f.projection.balanceAtEndOfStay) })}</p>}
        {r.guarantee.depositPaid.amount !== '0.00' && <p className="muted small">{t('fo.depositHeld')}: {money(r.guarantee.depositPaid)}</p>}
      </div>
      <BillState f={f} r={r} onChanged={onChanged} />
      <div className="actions">
        {can('payment.take') && <button className="primary" onClick={() => open('pay')}>{t('pay.take')}</button>}
        {can('payment.take') && r.status !== 'CHECKED_OUT' && <button onClick={() => open('deposit')}>{t('pay.k.DEPOSIT')}</button>}
        {can('payment.take') && online?.canAsk && <button onClick={() => open('askonline')}>{t('op.ask')}</button>}
        {can('folio.post') && f.folio?.status === 'OPEN' && <button onClick={() => open('charge')}>{t('chg.title')}</button>}
      </div>
      <OnlineDeposits online={online} onMessage={onAskAgain} onChanged={onChanged} />
      {f.folio && <DocButtons kind="statement" refId={r.id} labels={{ open: 'doc.statement', link: 'doc.statementLink' }} />}
      {f.payments.length > 0 && <>
        <h3>{t('fo.payments')}</h3>
        <ul className="plain">{f.payments.map((p) => (
          <li key={p.id} className="card inner small"><div className="row between"><span>{t(`pay.k.${p.kind === 'REFUND' ? 'REFUND' : p.kind}` as Key)} · {t(`pay.m.${p.method}` as Key)}{p.reference ? ` · ${p.reference}` : ''}</span><strong>{money(p.amount)}</strong></div>
            {p.foreign && <span className="muted" dir="ltr">{t('fc.paidLine', { amount: money(p.foreign.amount), rate: p.foreign.rate, base: p.amount.currency, cur: p.foreign.currency })}{p.foreign.change.amount !== '0.00' ? ` · ${t('fc.changeLine', { amount: money(p.foreign.change) })}` : ''}</span>}
            {p.account && <span className="muted">{t('pay.paidInto')}: <AccountName a={p.account} /></span>}
            <div className="row between"><Badge tone={p.status === 'CAPTURED' ? 'clean' : p.status === 'PENDING_VERIFICATION' ? 'warn' : 'neutral'}>{t(`pay.s.${p.status}` as Key)}</Badge>
              <span className="row">{p.status === 'CAPTURED' && p.kind !== 'REFUND' && !p.online && can('payment.void') && <button className="link" onClick={() => open('void', p.id)}>{t('fo.void')}</button>}
                {p.status === 'CAPTURED' && p.kind !== 'REFUND' && can('payment.refund') && <button className="link" onClick={() => open('refund', p.id)}>{t('fo.refund')}</button>}
                {canAsk(p, 'VOID') && !can('payment.void') && <button className="link" onClick={() => setAsk({ kind: 'VOID', p })}>{t('rq.askVoid')}</button>}
                {canAsk(p, 'REFUND') && !can('payment.refund') && <button className="link" onClick={() => setAsk({ kind: 'REFUND', p })}>{t('rq.askRefund')}</button>}</span></div>
            {p.online && p.status === 'CAPTURED' && (can('payment.void') || can('refund.request')) && <span className="muted">{t('op.onlyRefund')}</span>}
            {p.status === 'VOIDED' && p.voidReason && <span className="muted">{p.voidedByName ? t('vp.by', { by: p.voidedByName, reason: p.voidReason }) : p.voidReason}</span>}
            {['CAPTURED', 'PENDING_VERIFICATION'].includes(p.status) && <DocButtons kind="payment" refId={p.id} />}</li>))}</ul></>}
      {requests.length > 0 && <section className="stack" aria-labelledby="h-rq"><h3 id="h-rq">{t('rq.onBill')}</h3><RefundRequestList items={requests} onChanged={onChanged} /></section>}
      {ask && <RefundRequestSheet kind={ask.kind} payment={ask.p} onDone={onChanged} onClose={() => setAsk(null)} />}
      {corrections.length > 0 && <section className="stack" aria-labelledby="h-bc"><h3 id="h-bc">{t('bc.onBill')}</h3><CorrectionList items={corrections} onChanged={onChanged} /></section>}
      {wrong && <CorrectLineSheet f={f} posting={wrong} onDone={onChanged} onClose={() => setWrong(null)} />}
      <h3>{t('fo.postings')}</h3>
      {f.postings.length === 0 ? <p className="muted small">{t('common.none')}</p> : (
        <ul className="plain small">{f.postings.map((p) => {
          const live = f.folio?.status === 'OPEN' && !p.reversed && p.type !== 'REVERSAL';
          const canDiscount = live && p.type === 'CHARGE' && can('folio.post');
          const canWaive = p.sourceType === 'PENALTY' && p.type === 'CHARGE' && !p.reversed && mayWaive(r, can);
          const waiting = corrections.some((c) => c.line.id === p.id && isOpenCorrection(c));
          const canCorrect = !canWaive && fixable.has(p.id) && (can('folio.adjust') || (can('folio.post') && !waiting));
          return (
            <li key={p.id}>
              <div className={`row between${p.reversed ? ' struck' : ''}`}><span>{p.businessDate} · {p.description ?? p.txnCode}</span><span dir="ltr">{money(p.amount)}</span></div>
              {(canWaive || canDiscount || canCorrect || waiting) && <div className="row">{canWaive && <button className="link" onClick={() => open('waive')}>{t('wf.go')}</button>}{canDiscount && <button className="link" onClick={() => open('pdiscount', undefined, p.id)}>{t('pf.discount')}</button>}{canCorrect && <button className="link" onClick={() => setWrong(p)}>{t(can('folio.adjust') ? 'bc.fix' : 'bc.ask')}</button>}{waiting && <span className="muted">{t('bc.waitingShort')}</span>}</div>}
            </li>);
        })}</ul>)}
      <CompanyBillings reservationId={r.id} companyId={r.companyId} balance={bal ?? null} folioOpen={f.folio?.status === 'OPEN'} onChanged={onChanged} />
      <OtaClaimPanel reservationId={r.id} source={r.source} balance={bal ?? null} folioOpen={f.folio?.status === 'OPEN'} onChanged={onChanged} />
      <InvoicePanel reservationId={r.id} finished={r.status === 'CHECKED_OUT'} />
    </div>
  );
}

/**
 * Correcting a line on the bill. Nothing is edited or deleted: a discount adds a discount line under the charge, and a reversal adds a line that
 * cancels the original (and its tax and discounts), which stays on the bill struck through. Payments are fixed with Void / Refund instead.
 */
export function DiscountPostingSheet({ folioId, posting, onDone, onClose }: { folioId: string; posting: Posting; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const { property } = useAuth();
  const withStepUp = useStepUp();
  const [pct, setPct] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const { busy, problem, run } = useAction();
  const p = Number(pct);
  const pctOk = /^\d{1,3}(\.\d{1,2})?$/.test(pct.trim()) && p > 0 && p <= 100;
  const cut = pctOk ? Math.floor(Math.round(Number(posting.amount.amount) * 100) * Math.round(p * 100) / 10000) / 100 : 0;
  const discountReason = why.note.trim() || (why.code ? t(`dr.c.${why.code}` as Key) : '');
  const go = async () => {
    const x = await run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/folios/${folioId}/postings/${posting.id}/discount`, { pct: p, code: why.code, reason: discountReason.length >= 3 ? discountReason : `${discountReason} (${why.code})` })));
    if (x) { onDone(); onClose(); }
  };
  return (
    <Sheet title={t('pf.discountTitle')} onClose={onClose}>
      <div className="card inner row between"><span>{posting.businessDate} · {posting.description ?? posting.txnCode}</span><strong dir="ltr">{money(posting.amount)}</strong></div>
      <p className="muted small">{t('pf.discountHelp')}</p>
      <label>{t('ng.valuePct')}<input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="decimal" dir="ltr" placeholder="10" /></label>
      {pctOk && <p className="small">{t('pf.discountAmount')}: <strong dir="ltr">{money({ amount: (-cut).toFixed(2), currency: posting.amount.currency })}</strong></p>}
      <DiscountReasonField value={why} onChange={setWhy} />
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !pctOk || !why.code} onClick={() => void go()}>{t('pf.discountGo')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

/** Void a payment entered by mistake, or refund part of it. Both need a reason; both are manager actions (second factor on request). */
/** `suggested`: the amount to start the refund at (at check-out, the guest's credit rather than the whole payment). */
export function PaymentFixSheet({ kind, payment, suggested, onDone, onClose }: { kind: 'void' | 'refund'; payment: { id: string; amount: { amount: string; currency: string }; method: string }; suggested?: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const { property } = useAuth();
  const withStepUp = useStepUp();
  const [reason, setReason] = useState(''); const [amount, setAmount] = useState(suggested ?? payment.amount.amount); const [who, setWho] = useState(''); const [account, setAccount] = useState(''); const key = useState(() => `ui-${crypto.randomUUID()}`)[0];
  const { busy, problem, run } = useAction();
  const facts = useLive<CancelFacts>(kind === 'void' ? `/v1/properties/${property!.id}/payments/${payment.id}/void-check` : null, 30_000).data;
  const go = async () => {
    const base = `/v1/properties/${property!.id}/payments/${payment.id}`;
    const x = await run(() => withStepUp(() => kind === 'void' ? api('POST', `${base}/void`, { reason: reason.trim() }) : api('POST', `${base}/refund`, { amount, reason: reason.trim(), ...(who.trim() ? { counterparty: who.trim() } : {}), ...(account ? { paymentAccountId: account } : {}) }, { 'idempotency-key': key })));
    if (x) { onDone(); onClose(); }
  };
  return (
    <Sheet title={kind === 'void' ? t('fo.void') : t('fo.refund')} onClose={onClose}>
      <p className="muted">{money(payment.amount)} · {t(`pay.m.${payment.method}` as Key)}</p>
      {kind === 'refund' && <><label>{t('pay.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" /></label>{payment.method !== 'CASH' && <AccountPicker method={payment.method} value={account} onChange={setAccount} />}{payment.method !== 'CASH' && <label>{t('fo.beneficiary')}<input value={who} onChange={(e) => setWho(e.target.value)} /></label>}</>}
      {kind === 'void' && <><p className="small">{t('vp.help')}</p>{facts && <CancelEffect c={facts} />}</>}
      <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || reason.trim().length < 3 || (kind === 'void' && facts?.can === false)} onClick={go}>{t(kind === 'void' ? 'vp.go' : 'act.confirm')}</button><button onClick={onClose}>{t(kind === 'void' ? 'common.close' : 'common.cancel')}</button></div>
    </Sheet>
  );
}
