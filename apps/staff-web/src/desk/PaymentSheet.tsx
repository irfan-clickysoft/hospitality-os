import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, newKey } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { AccountPicker } from './AccountPicker.js';
import { GuestMessage } from './GuestMessage.js';
import { AttachSlip, DocButtons } from './Documents.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { SidePanel } from '../ui/ds.js';
import type { Amount } from './types.js';
import { PointsPay, useBillPoints } from './PointsPay.js';

const METHODS = ['CASH', 'CARD_SLIP', 'WALLET', 'BANK_TRANSFER'] as const;

/** Takes a payment or deposit (as a side panel inside the workspace, as a bottom sheet elsewhere). The key is made once per opening of the sheet, so a double tap or a retry can never take the money twice. */
export function PaymentSheet({ reservationId, folioId, balance, defaultKind = 'PAYMENT', asPanel = false, offerReceipt = false, onDone, onClose }: { reservationId?: string; folioId?: string; balance: Amount | null; defaultKind?: 'PAYMENT' | 'DEPOSIT'; asPanel?: boolean; offerReceipt?: boolean; onDone: () => void; onClose: () => void }) {
  const Wrap = asPanel ? SidePanel : Sheet;
  const { t } = useT();
  const { property } = useAuth();
  const key = useMemo(newKey, []);
  const owes = balance && !balance.amount.startsWith('-') && balance.amount !== '0.00' ? balance.amount : '';
  const [method, setMethod] = useState<(typeof METHODS)[number] | 'POINTS'>('CASH'); const [kind, setKind] = useState(defaultKind); const [amount, setAmount] = useState(defaultKind === 'PAYMENT' ? owes : '');
  const [reference, setReference] = useState(''); const [approval, setApproval] = useState(''); const [last4, setLast4] = useState(''); const [counterparty, setCounterparty] = useState(''); const [note, setNote] = useState('');
  const { busy, problem, run } = useAction();
  const [pending, setPending] = useState<string | null>(null); const [paid, setPaid] = useState<{ id: string; receiptNo: string | null } | null>(null); const [account, setAccount] = useState('');
  // cash in a foreign currency the branch takes, at today's rate (D6); the bill stays in the branch's own currency
  const fx = useLive<{ base: string; items: Array<{ currency: string; status: string; today: { id: string; rate: string } | null }> }>(`/v1/properties/${property!.id}/currencies`, 300_000);
  const usable = (fx.data?.items ?? []).filter((c) => c.status === 'ACTIVE' && c.today);
  const [paidIn, setPaidIn] = useState(''); const [fAmount, setFAmount] = useState(''); const [change, setChange] = useState('');
  // a member's loyalty points pay part of the bill (D9); offered only when the guest is a member or points were used on it
  const pointsPath = `/v1/properties/${property!.id}/${folioId ? `folios/${folioId}` : `reservations/${reservationId}`}/points`;
  const pts = useBillPoints(pointsPath);
  const methods = pts.offered ? [...METHODS, 'POINTS' as const] : METHODS;
  const fcur = method === 'CASH' ? usable.find((c) => c.currency === paidIn) ?? null : null;
  const base = fx.data?.base ?? balance?.currency ?? 'PKR';
  const value = fcur && /^\d{1,9}(\.\d{1,3})?$/.test(fAmount.trim()) ? Math.round(Number(fAmount) * Number(fcur.today!.rate) * 100) / 100 : null;
  const changeOk = /^(\d{1,9}(\.\d{1,2})?)?$/.test(change.trim());
  const net = value !== null && changeOk ? Math.round((value - Number(change || 0)) * 100) / 100 : null;
  const over = value !== null && owes && kind === 'PAYMENT' ? Math.round((value - Number(owes)) * 100) / 100 : 0;

  const submit = async () => {
    const body: Record<string, unknown> = fcur ? { kind, method, foreign: { currency: fcur.currency, amount: fAmount.trim(), rateId: fcur.today!.id, change: change.trim() || '0' } } : { kind, method, amount: amount.trim() };
    if (reference.trim()) body.reference = reference.trim();
    if (method === 'CARD_SLIP') { if (approval.trim()) body.approvalCode = approval.trim(); if (last4.trim()) body.cardLast4 = last4.trim(); }
    if (method === 'BANK_TRANSFER' && counterparty.trim()) body.counterparty = counterparty.trim();
    if (note.trim()) body.note = note.trim();
    if (account && method !== 'CASH') body.paymentAccountId = account;
    const r = await run(() => api<{ payment: { id: string; status: string; receiptNo: string | null } }>('POST', folioId ? `/v1/properties/${property!.id}/folios/${folioId}/payments` : `/v1/properties/${property!.id}/reservations/${reservationId}/payments`, body, { 'idempotency-key': key }));
    if (!r && fcur) fx.reload();                                                            // the rate may have changed: show the new one
    if (r) { if (r.payment.status === 'PENDING_VERIFICATION') setPending(r.payment.id); else if (reservationId && offerReceipt) { setPaid(r.payment); onDone(); } else { onDone(); onClose(); } }
  };
  return (
    <Wrap title={t('pay.title')} onClose={onClose}>
      {balance && <p className="muted">{t('pay.balance')}: <strong>{money(balance)}</strong></p>}
      {paid ? (<>
        <p className="ok big" role="status">✓ {t('pay.recorded')}{paid.receiptNo ? ` · ${paid.receiptNo}` : ''}</p>
        <h3>{t('pay.sendReceipt')}</h3>
        <GuestMessage reservationId={reservationId!} event="PAYMENT_RECEIVED" paymentId={paid.id} />
        <DocButtons kind="payment" refId={paid.id} />
        <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
      </>) : pending ? (<><p className="ok" role="status">{t('pay.pendingNote')}</p><AttachSlip paymentId={pending} /><DocButtons kind="payment" refId={pending} /><div className="actions"><button className="primary" onClick={() => { onDone(); onClose(); }}>{t('common.close')}</button></div></>) : (<>
        <div className="chips" role="group">{methods.map((m) => <button key={m} type="button" className={`chip${m === method ? ' on' : ''}`} aria-pressed={m === method} onClick={() => setMethod(m)}>{t(`pay.m.${m}` as Key)}</button>)}</div>
        {method === 'POINTS' && pts.data ? <PointsPay path={pointsPath} data={pts.data} onDone={() => { pts.reload(); onDone(); }} onPaid={() => { onDone(); onClose(); }} /> : (<>
        <div className="chips" role="group">{(['PAYMENT', 'DEPOSIT'] as const).map((k) => <button key={k} type="button" className={`chip${k === kind ? ' on' : ''}`} aria-pressed={k === kind} onClick={() => setKind(k)}>{t(`pay.k.${k}` as Key)}</button>)}</div>
        {method === 'CASH' && usable.length > 0 && <label>{t('fc.paidIn')}<select value={paidIn} onChange={(e) => setPaidIn(e.target.value)}>
          <option value="">{base}</option>{usable.map((c) => <option key={c.currency} value={c.currency}>{c.currency}</option>)}</select></label>}
        {fcur ? (<div className="card inner stack">
          <label>{t('fc.amountIn', { cur: fcur.currency })}<input inputMode="decimal" value={fAmount} onChange={(e) => setFAmount(e.target.value)} dir="ltr" autoFocus /></label>
          <p className="small muted">{t('fc.rateToday', { rate: fcur.today!.rate, base, cur: fcur.currency })}{value !== null ? ` · ${t('fc.worth', { amount: money({ amount: value.toFixed(2), currency: base }) })}` : ''}</p>
          <label>{t('fc.change', { base })} ({t('common.optional')})<input inputMode="decimal" value={change} onChange={(e) => setChange(e.target.value)} dir="ltr" /></label>
          {over > 0 && <p className="small">{t('fc.changeHint', { amount: money({ amount: over.toFixed(2), currency: base }) })} <button type="button" className="link" onClick={() => setChange(over.toFixed(2))}>{t('fc.useChange')}</button></p>}
          {net !== null && <p><strong>{t('fc.onBill', { amount: money({ amount: net.toFixed(2), currency: base }) })}</strong></p>}
        </div>)
        : <label>{t('pay.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" autoFocus /></label>}
        {method !== 'CASH' && <AccountPicker method={method} value={account} onChange={setAccount} />}
        {method !== 'CASH' && <label>{method === 'CARD_SLIP' ? t('pay.rrn') : method === 'WALLET' ? t('pay.walletRef') : t('pay.bankRef')}<input value={reference} onChange={(e) => setReference(e.target.value)} dir="ltr" /></label>}
        {method === 'CARD_SLIP' && <div className="grid2"><label>{t('pay.approval')}<input value={approval} onChange={(e) => setApproval(e.target.value)} dir="ltr" /></label><label>{t('pay.last4')}<input inputMode="numeric" maxLength={4} value={last4} onChange={(e) => setLast4(e.target.value)} dir="ltr" /></label></div>}
        {method === 'BANK_TRANSFER' && <><label>{t('pay.bank')}<input value={counterparty} onChange={(e) => setCounterparty(e.target.value)} /></label><p className="muted small">{t('pay.bankNote')}</p></>}
        <label>{t('common.note')} ({t('common.optional')})<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || (fcur ? !(net !== null && net > 0) : !amount.trim())} onClick={submit}>{t('pay.take')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
        </>)}
      </>)}
    </Wrap>
  );
}
