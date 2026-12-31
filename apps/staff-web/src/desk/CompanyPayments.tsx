import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { BANKS, OTHER_BANK, sentFrom } from '../lib/banks.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { AccountPicker } from './AccountPicker.js';
import type { Amount } from './types.js';

export interface Cheque { stage: 'IN_HAND' | 'CLEARING' | 'CLEARED' | 'RETURNED' | 'REJECTED'; drawnOn: string | null; chequeDate: string | null; depositedOn: string | null; expectedOn: string | null; clearedOn: string | null; late: boolean }
export interface Receipt {
  id: string; companyId: string; companyName?: string; method: string; amount: Amount; withheld: Amount; total: Amount; reference: string; counterparty: string | null; receivedOn: string; status: string; withholdingRef: string | null; createdBy: string; depositedBy?: string | null;
  decisionNote: string | null; accountId: string | null; account?: string | null; cheque: Cheque | null; files?: number; enteredBy?: string | null; decidedBy?: string | null;
}
const METHODS = ['BANK_TRANSFER', 'CHEQUE', 'PAY_ORDER', 'WALLET'] as const;
const isPaper = (m: string) => m === 'CHEQUE' || m === 'PAY_ORDER';
const PICTURES = 'image/jpeg,image/png,image/webp,application/pdf';
const zero = (a?: Amount) => !a || /^-?0+(\.0+)?$/.test(a.amount);
const upload = (id: string, file: File) => { const fd = new FormData(); fd.append('file', file); return api('POST', `/v1/ar/receipts/${id}/files`, fd); };

/** Where a cheque or pay order is now, in one or two sentences: its bank, whether it was paid in, and when its money should arrive or did. */
export function ChequeLine({ c }: { c: Cheque }) {
  const { t, locale } = useT(); const d = (x: string | null) => (x ? shortDate(x, locale) : '');
  const now = c.stage === 'CLEARING' ? t(c.late ? 'chq.late' : 'chq.clearing', { d: d(c.depositedOn), e: d(c.expectedOn) }) : c.stage === 'CLEARED' ? (c.clearedOn ? t('chq.clearedOn', { d: d(c.clearedOn) }) : null) : c.stage === 'IN_HAND' ? t('chq.inHand') : null;
  const from = [c.drawnOn ? t('chq.drawnOn', { n: c.drawnOn }) : null, c.chequeDate ? t('chq.dated', { d: d(c.chequeDate) }) : null].filter(Boolean).join(' · ');
  if (!now && !from) return null;
  return <span className={`small chq-line${c.late ? ' late' : ''}`}>{from}{from && now ? <br /> : null}{now}</span>;
}

/** The pictures and PDFs kept with a payment, and (while nobody has decided on it) a way to add another. */
export function ReceiptFiles({ id, count, canAdd, onAdded }: { id: string; count: number; canAdd?: boolean; onAdded?: () => void }) {
  const { t } = useT(); const a = useAction(); const [added, setAdded] = useState(0); const n = count + added;
  // cheques and slips show account numbers and signatures: only those who record or confirm company payments see them (as the server checks, at any branch)
  const { me } = useAuth(); const sees = !!me?.grants.some((g) => g.permission === 'ar.receipt' || g.permission === 'ar.verify');
  const l = useLive<{ items: Array<{ id: string }> }>(sees && n > 0 ? `/v1/ar/receipts/${id}/files` : null, 600_000);
  const add = async (files: File[]) => { for (const f of files) { if (!(await a.run(() => upload(id, f)))) return; } setAdded(added + files.length); l.reload(); onAdded?.(); };
  if (!sees || (!n && !canAdd)) return null;
  return (
    <span className="row chq-files">
      {(l.data?.items ?? []).map((f, i, all) => <a key={f.id} className="button" href={`/v1/ar/receipts/${id}/files/${f.id}`} target="_blank" rel="noreferrer">{t('chq.view')}{all.length > 1 ? ` ${i + 1}` : ''}</a>)}
      {canAdd && <label className="chq-add">{t(n ? 'chq.addAnother' : 'chq.add')}<input type="file" multiple accept={PICTURES} disabled={a.busy} onChange={(e) => { const f = [...(e.target.files ?? [])].slice(0, 10); e.target.value = ''; if (f.length) void add(f); }} /></label>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </span>);
}

interface Deposit { account: string; on: string; expected: string | null }
/** Which of our accounts it was paid into, on which day, and by when the money should be there (worked out, and open to change). */
function DepositFields({ method, drawnOn, v, onChange }: { method: string; drawnOn: string | null; v: Deposit; onChange: (f: (x: Deposit) => Deposit) => void }) {
  const { t } = useT();
  const q = new URLSearchParams({ depositedOn: v.on, ...(drawnOn ? { drawnOn } : {}), ...(v.account ? { accountId: v.account } : {}) }).toString();
  const when = useLive<{ expectedOn: string; sameBank: boolean; workingDays: number }>(v.on ? `/v1/ar/clearing-date?${q}` : null, 600_000);
  return (<>
    <AccountPicker method={method} value={v.account} onChange={(id) => onChange((x) => ({ ...x, account: id }))} />
    <div className="grid2">
      <label>{t('chq.paidInOn')}<input type="date" value={v.on} onChange={(e) => { const on = e.target.value; onChange((x) => ({ ...x, on, expected: null })); }} dir="ltr" /></label>
      <label>{t('chq.expected')}<input type="date" value={v.expected ?? when.data?.expectedOn ?? ''} min={v.on || undefined} onChange={(e) => { const expected = e.target.value || null; onChange((x) => ({ ...x, expected })); }} dir="ltr" /></label>
    </div>
    {when.data && !v.expected && <p className="muted small">{when.data.sameBank ? t('chq.sameBank') : t('chq.otherBank', { n: when.data.workingDays })}</p>}
  </>);
}
const depositBody = (v: Deposit) => ({ depositedOn: v.on, ...(v.account ? { paymentAccountId: v.account } : {}), ...(v.expected ? { expectedOn: v.expected } : {}) });

/** What can be done next with a cheque or pay order: pay it in, then say that its money arrived or that the bank sent it back. The person who recorded it cannot say the last. */
export function ChequeSteps({ id, method, cheque: c, accountId, mine, paidInByMe = false, onDone }: { id: string; method: string; cheque: Cheque; accountId: string | null; mine: boolean; paidInByMe?: boolean; onDone: () => void }) {
  const { t } = useT(); const { can, property } = useAuth(); const a = useAction();
  const [mode, setMode] = useState<'deposit' | 'arrived' | 'returned' | 'mistake' | null>(null);
  const [dep, setDep] = useState<Deposit>({ account: accountId ?? '', on: c.depositedOn ?? property!.businessDate, expected: null });
  const [on, setOn] = useState(''); const [note, setNote] = useState('');
  const send = async (path: string, body: object) => { if (await a.run(() => api('POST', `/v1/ar/receipts/${id}/${path}`, body))) { setMode(null); setNote(''); onDone(); } };
  const cancel = <button type="button" disabled={a.busy} onClick={() => { setMode(null); setNote(''); a.clear(); }}>{t('common.cancel')}</button>;
  const problem = <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />;
  const decides = can('ar.verify') && !mine && !paidInByMe; const pays = can('ar.receipt');
  if (mode === 'deposit') return (
    <div className="stack chq-step" role="group" aria-label={t('chq.markPaidIn')}>
      <DepositFields method={method} drawnOn={c.drawnOn} v={dep} onChange={(f) => setDep(f)} />{problem}
      <div className="row"><button className="primary" disabled={a.busy || !dep.on} onClick={() => send('deposit', depositBody(dep))}>{t('common.save')}</button>{cancel}</div>
    </div>);
  if (mode === 'arrived') return (
    <div className="stack chq-step" role="group" aria-label={t('chq.arrived')}>
      <label>{t('chq.arrivedOn')}<input type="date" value={on} min={c.depositedOn ?? undefined} onChange={(e) => setOn(e.target.value)} dir="ltr" /></label>
      <p className="muted small">{t('chq.arrivedHelp')}</p>{problem}
      <div className="row"><button className="primary" disabled={a.busy || !on} onClick={() => send('verify', { approve: true, clearedOn: on, accountId })}>{t('chq.confirmArrived')}</button>{cancel}</div>
    </div>);
  if (mode) return (
    <div className="stack chq-step" role="group" aria-label={t(mode === 'returned' ? 'chq.returned' : 'chq.mistake')}>
      <label>{t(mode === 'returned' ? 'chq.whyReturned' : 'chq.whyMistake')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder={mode === 'returned' ? t('chq.whyReturnedEg') : ''} /></label>
      <p className="muted small">{t(mode === 'returned' ? 'chq.returnedHelp' : 'chq.mistakeHelp')}</p>{problem}
      <div className="row"><button className="danger" disabled={a.busy || note.trim().length < 3} onClick={() => send('verify', { approve: false, returned: mode === 'returned', note: note.trim(), accountId })}>{t(mode === 'returned' ? 'chq.confirmReturned' : 'chq.confirmMistake')}</button>{cancel}</div>
    </div>);
  const paidIn = c.stage === 'CLEARING';
  return (<>
    <div className="row">
      {!paidIn && pays && <button className="primary" onClick={() => setMode('deposit')}>{t('chq.markPaidIn')}</button>}
      {paidIn && decides && <button className="primary" onClick={() => setMode('arrived')}>{t('chq.arrived')}</button>}
      {paidIn && decides && <button onClick={() => setMode('returned')}>{t('chq.returned')}</button>}
      {paidIn && pays && <button onClick={() => setMode('deposit')}>{t('chq.fixDeposit')}</button>}
      {decides && <button onClick={() => setMode('mistake')}>{t('chq.mistake')}</button>}
      {paidIn && paidInByMe && can('ar.verify') && !mine && <span className="muted small">{t('chq.paidInByYou')}</span>}
    </div>
    {paidIn && mine && can('ar.verify') && <span className="muted small">{t('chq.yours')}</span>}
  </>);
}

/** Everything a company has paid, newest first: what counts already, what waits, where each cheque is, and the pictures kept with it. */
export function CompanyPaymentList({ companyId, archived, reloadKey, onChanged }: { companyId: string; archived: boolean; reloadKey: number; onChanged: () => void }) {
  const { t, locale } = useT(); const { can, me } = useAuth(); const [all, setAll] = useState(false);
  const l = useLive<{ items: Receipt[] }>(`/v1/ar/receipts?companyId=${companyId}&n=${reloadKey}`, 60_000);
  const items = l.data?.items ?? []; const done = () => { l.reload(); onChanged(); };
  return (
    <section className="stack" aria-label={t('chq.payments')}>
      <h3>{t('chq.payments')}</h3>
      {!l.data ? <Waiting on={l} /> : items.length === 0 ? <p className="muted small">{t('common.none')}</p> : (
        <ul className="plain small">{(all ? items : items.slice(0, 5)).map((r) => (
          <li key={r.id} className="card inner stack">
            <div className="row between"><span>{t(`ar.m.${r.method}` as Key)} <bdi dir="ltr">{r.reference}</bdi> · {shortDate(r.receivedOn, locale)}</span><strong dir="ltr">{money(r.amount)}</strong></div>
            <div className="row between"><span className="muted">{[r.account, r.counterparty, !zero(r.withheld) ? t('ar.withheldAmount', { amount: money(r.withheld) }) : null].filter(Boolean).join(' · ')}</span><PaymentBadge r={r} /></div>
            {r.cheque && <ChequeLine c={r.cheque} />}
            {r.status === 'REJECTED' && r.decisionNote && <span className="small">{r.decisionNote}</span>}
            <ReceiptFiles id={r.id} count={r.files ?? 0} canAdd={can('ar.receipt') && !archived && r.status === 'PENDING_VERIFICATION'} />
            {r.cheque && r.status === 'PENDING_VERIFICATION' && !archived && <ChequeSteps id={r.id} method={r.method} cheque={r.cheque} accountId={r.accountId} mine={r.createdBy === me?.user.id} paidInByMe={!!r.depositedBy && r.depositedBy === me?.user.id} onDone={done} />}
          </li>))}</ul>)}
      {items.length > 5 && !all && <div><button onClick={() => setAll(true)}>{t('chq.showAll', { n: items.length })}</button></div>}
    </section>);
}
function PaymentBadge({ r }: { r: Receipt }) {
  const { t } = useT(); const s = r.cheque?.stage ?? (r.status === 'CAPTURED' ? 'COUNTED' : r.status === 'REJECTED' ? 'REJECTED' : 'WAITING');
  const tone = s === 'CLEARED' || s === 'COUNTED' ? 'clean' : s === 'RETURNED' || s === 'REJECTED' || r.cheque?.late ? 'dirty' : 'warn';
  return <Badge tone={tone}>{t(`chq.s.${s}` as Key)}</Badge>;
}

/** Money from a company. A cheque or pay order also takes its bank, its date, where it is now, and pictures of it. */
export function ReceiptSheet({ company, onDone, onClose }: { company: { id: string; name: string }; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const today = property!.businessDate;
  const [f, setF] = useState({ method: 'BANK_TRANSFER', amount: '', reference: '', counterparty: '', receivedOn: today, withheld: '', withholdingRef: '', account: '', bank: '', otherBank: '', chequeDate: '' });
  const [where, setWhere] = useState<'IN' | 'HAND' | null>(null); const [dep, setDep] = useState<Deposit>({ account: '', on: today, expected: null });
  const [files, setFiles] = useState<File[]>([]); const [saved, setSaved] = useState<{ id: string; left: File[] } | null>(null);
  const { busy, problem, run } = useAction();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value });
  const paper = isPaper(f.method); const drawnOn = sentFrom(f.bank, f.otherBank);
  /** The payment is saved by then: a picture that did not go through is offered again, never the payment. */
  const sendFiles = async (id: string, list: File[]) => { const left: File[] = []; for (const x of list) { try { await upload(id, x); } catch { left.push(x); } } setSaved({ id, left }); };
  const go = async () => {
    const body = { method: f.method, amount: f.amount.trim(), reference: f.reference.trim(), receivedOn: f.receivedOn, ...(f.withheld.trim() ? { withheld: f.withheld.trim(), withholdingRef: f.withholdingRef.trim() } : {}),
      ...(paper ? { ...(drawnOn ? { drawnOn } : {}), ...(f.chequeDate ? { chequeDate: f.chequeDate } : {}), ...(where === 'IN' ? depositBody(dep) : {}) } : { ...(f.counterparty.trim() ? { counterparty: f.counterparty.trim() } : {}), ...(f.account ? { paymentAccountId: f.account } : {}) }) };
    await run(async () => { const r = await api<{ id: string }>('POST', `/v1/companies/${company.id}/receipts`, body); await sendFiles(r.id, files); });
  };
  if (saved) return (
    <Sheet title={t('ar.recordReceipt')} onClose={onDone}>
      <p className="ok">✓ {t(paper ? (where === 'IN' ? 'chq.savedIn' : 'chq.savedHand') : 'ar.receiptSent')}</p>
      {saved.left.length > 0 && <div className="warnbox stack" role="alert"><span>{t('chq.notSent', { n: saved.left.map((x) => x.name).join(', ') })}</span><div><button disabled={busy} onClick={() => run(() => sendFiles(saved.id, saved.left))}>{t('common.retry')}</button></div></div>}
      <div className="actions"><button className="primary" onClick={onDone}>{t('common.close')}</button></div>
    </Sheet>);
  const ready = !!f.amount.trim() && f.reference.trim().length >= 3 && !(f.withheld.trim() && !f.withholdingRef.trim()) && (!paper || (!!drawnOn && !!where && (where === 'HAND' || !!dep.on)));
  const order = f.method === 'PAY_ORDER';
  return (
    <Sheet title={`${t('ar.recordReceipt')} · ${company.name}`} onClose={onClose}>
      <label>{t('ar.method')}<select value={f.method} onChange={set('method')}>{METHODS.map((m) => <option key={m} value={m}>{t(`ar.m.${m}` as Key)}</option>)}</select></label>
      <div className="grid2"><label>{t('ar.amount')}<input inputMode="decimal" value={f.amount} onChange={set('amount')} dir="ltr" /></label><label>{t('ar.receivedOn')}<input type="date" value={f.receivedOn} onChange={set('receivedOn')} dir="ltr" /></label></div>
      {!paper ? (<>
        <AccountPicker method={f.method} value={f.account} onChange={(id) => setF((x) => ({ ...x, account: id }))} />
        <label>{t('ar.reference')}<input value={f.reference} onChange={set('reference')} dir="ltr" /></label>
        <label>{t('ar.counterparty')}<input value={f.counterparty} onChange={set('counterparty')} /></label>
      </>) : (<>
        <div className="grid2"><label>{t(order ? 'chq.orderNo' : 'chq.chequeNo')}<input value={f.reference} onChange={set('reference')} dir="ltr" /></label><label>{t(order ? 'chq.orderDate' : 'chq.chequeDate')}<input type="date" value={f.chequeDate} onChange={set('chequeDate')} dir="ltr" /></label></div>
        <label>{t(order ? 'chq.orderBank' : 'chq.chequeBank')}<select value={f.bank} onChange={set('bank')}><option value="">—</option>{BANKS.map((b) => <option key={b} value={b}>{b}</option>)}<option value={OTHER_BANK}>{t('chq.bankOther')}</option></select></label>
        {f.bank === OTHER_BANK && <label>{t('chq.bankName')}<input value={f.otherBank} maxLength={80} onChange={set('otherBank')} /></label>}
        <fieldset className="chq-where"><legend>{t(order ? 'chq.whereOrder' : 'chq.where')}</legend>
          <label className="check"><input type="radio" name="chq-where" checked={where === 'IN'} onChange={() => setWhere('IN')} /> {t('chq.whereIn')}</label>
          <label className="check"><input type="radio" name="chq-where" checked={where === 'HAND'} onChange={() => setWhere('HAND')} /> {t('chq.whereHand')}</label>
        </fieldset>
        {where === 'IN' && <DepositFields method={f.method} drawnOn={drawnOn || null} v={dep} onChange={(x) => setDep(x)} />}
      </>)}
      <label>{t(paper ? 'chq.pictures' : 'chq.picturesTransfer')}<input type="file" multiple accept={PICTURES} onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 10))} /></label>
      {files.length > 0 && <p className="muted small">{files.map((x) => x.name).join(', ')}</p>}
      <div className="grid2"><label>{t('ar.withheld')}<input inputMode="decimal" value={f.withheld} onChange={set('withheld')} dir="ltr" /></label><label>{t('ar.withholdingRef')}<input value={f.withholdingRef} onChange={set('withholdingRef')} dir="ltr" /></label></div>
      <p className="muted small">{t(paper ? 'chq.help' : 'ar.receiptHelp')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ready} onClick={go}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}
