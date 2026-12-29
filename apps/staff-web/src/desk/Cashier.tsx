import { useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { sameAmount, sameDesk } from '../lib/cash.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { CashSafe } from './CashSafe.js';
import { OnlinePaymentsHeld } from './OnlineDeposit.js';
import type { Amount } from './types.js';
import { TransferList } from '../finance/Transfers.js';
import { Waiting } from '../ui/Waiting.js';

export interface WaitingVoid { no: string; guest: string | null; confirmationNo: string | null; amount: Amount }
interface Desk { name: string; left: Amount; closedAt: string }
interface ClosedForYou { registerName: string; by: string; at: string; note: string | null; counted: Amount }

interface Session {
  id: string; registerName: string; userId: string; cashier?: string | null; closedBy?: string | null; closedForCashier?: string | null; waitingVoids?: WaitingVoid[]; status: 'OPEN' | 'CLOSED' | 'REVIEWED'; closeNote?: string | null; openNote?: string | null; floatLeftBefore?: Amount | null; floatDiffers?: boolean; openedAt: string; openingFloat: Amount; closedAt: string | null; counted?: Amount | null; expected?: Amount | null; variance?: Amount | null;
  tenders?: Array<{ method: string; kind: string; count: number; total?: Amount }>; cash?: { receipts: Amount; refunds: Amount; drops: Amount; changeGiven?: Amount; exchanged?: Amount }; dropCount?: number; reviewNote: string | null;
  /** each foreign currency in the drawer (D6): which to count while it is open, each count once it is closed */
  foreign?: Array<{ currency: string; payments?: number; exchanges?: number; expected?: Amount; counted?: Amount; variance?: Amount }>;
  corrections?: Array<{ kind?: 'VOID' | 'PAID_OUT'; receiptNo: string | null; guest: string | null; amount: Amount; reason: string | null; at: string; by: string | null }>;
}

/** The drawer. Cash is counted blind: you see what moved, never the total you are supposed to be counting against. */
export function Cashier() {
  const { t, locale } = useT();
  const { property, can, me } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const operate = can('cashier.operate');        // a person who only verifies transfers (finance) has no drawer of their own
  const cur = useLive<{ session: Session | null; registers?: Desk[]; waitingVoids?: WaitingVoid[]; closedForYou?: ClosedForYou | null }>(operate ? `${base}/cashier/sessions/current` : null, 15_000);
  const list = useLive<{ items: Session[] }>(operate ? `${base}/cashier/sessions?limit=20` : null, 30_000);
  const fx = useLive<FxList>(operate ? `${base}/currencies` : null, 300_000);
  const usable = (fx.data?.items ?? []).filter((c) => c.status === 'ACTIVE' && c.today);
  const [dlg, setDlg] = useState<null | 'open' | 'drop' | 'close' | 'exchange'>(null); const [review, setReview] = useState<Session | null>(null); const [shown, setShown] = useState<Session | null>(null);
  const [other, setOther] = useState<Session | null>(null);                                       // someone else's drawer, left open, that a manager counts and closes
  const s = cur.data?.session; const forYou = cur.data?.closedForYou;
  const reload = () => { cur.reload(); list.reload(); };
  if (operate && !cur.data) return <Spinner />;
  return (
    <section>
      <h2>{t('nav.cashier')}</h2>
      {operate && <CashSafe />}
      {!operate ? null : !s ? (
        <div className="card stack"><p>{t('cash.none')}</p>
          {forYou && <p className="warnbox small" role="note">{t('cash.closedForYou', { by: forYou.by, register: forYou.registerName, at: dateTime(forYou.at, locale, property!.timezone), counted: money(forYou.counted) })}{forYou.note && <><br /><span className="muted">{t('cash.closeNoteOther')}:</span> <bdi>{forYou.note}</bdi></>}</p>}
          <div className="actions"><button className="primary" onClick={() => setDlg('open')}>{t('cash.open')}</button></div></div>
      ) : (
        <div className="card stack">
          <div className="row between"><strong>{s.registerName}</strong><Badge tone="clean">{t('cash.open.badge')}</Badge></div>
          <p className="muted small">{t('cash.since')} {new Date(s.openedAt).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit' })} · {t('cash.float')}: {money(s.openingFloat)}</p>
          <ul className="plain small">{(s.tenders ?? []).map((x) => <li key={`${x.method}${x.kind}`} className="row between"><span>{t(`pay.m.${x.method}` as Key)} · {t(`pay.k.${x.kind}` as Key)}</span><span>{x.count}{x.total ? ` · ${money(x.total)}` : ''}</span></li>)}</ul>
          {(s.foreign ?? []).length > 0 && <p className="small">{t('fc.inDrawer')}: {s.foreign!.map((x) => t('fc.inDrawerLine', { cur: x.currency, payments: String(x.payments ?? 0), exchanges: String(x.exchanges ?? 0) })).join(' · ')}</p>}
          <p className="muted small">{t('cash.blind')}</p>
          <div className="actions"><button onClick={() => setDlg('drop')}>{t('cash.drop')}</button>{usable.length > 0 && <button onClick={() => setDlg('exchange')}>{t('fc.exchange')}</button>}<button className="primary" onClick={() => setDlg('close')}>{t('cash.close')}</button></div>
          <ExchangeList sessionId={s.id} mine onChanged={reload} />
        </div>
      )}
      {can('payment.verify') && <TransferList propertyId={property!.id} title={t('cash.pending')} allBranches={can('finance.view')} />}
      {can('payment.verify') && <OnlinePaymentsHeld />}
      {operate && <h3>{t('cash.sessions')}</h3>}
      <ul className="plain rows">{(list.data?.items ?? []).map((x) => (
        <li key={x.id}><button className="row-card" onClick={() => setShown(x)}><span className="rc-main"><strong>{x.registerName}{x.cashier && x.userId !== me!.user.id ? ` · ${x.cashier}` : ''}</strong><span className="muted small">{new Date(x.openedAt).toLocaleString(intlTag(locale), { dateStyle: 'short', timeStyle: 'short' })}</span></span>
          <span className="rc-side"><Badge tone={x.status === 'OPEN' ? 'clean' : x.status === 'CLOSED' ? 'warn' : 'neutral'}>{t(`cash.s.${x.status}` as Key)}</Badge>{x.variance && x.variance.amount !== '0.00' && <span className="error small">{money(x.variance)}</span>}{x.floatDiffers && <span className="error small">{t('cash.floatDiffers')}</span>}</span></button></li>))}</ul>
      {dlg === 'open' && <OpenSheet desks={cur.data?.registers ?? []} onDone={reload} onClose={() => setDlg(null)} />}
      {dlg === 'drop' && s && <DropSheet id={s.id} onDone={reload} onClose={() => setDlg(null)} />}
      {dlg === 'exchange' && s && <ExchangeSheet id={s.id} fx={fx} onDone={reload} onClose={() => setDlg(null)} />}
      {dlg === 'close' && s && <CloseSheet id={s.id} foreign={(s.foreign ?? []).map((x) => x.currency)} waiting={cur.data?.waitingVoids ?? []} onDone={(closed) => { reload(); setShown(closed); }} onClose={() => setDlg(null)} />}
      {shown && <SessionSheet id={shown.id} onReview={can('cashier.review') ? () => { setReview(shown); setShown(null); } : undefined}
        onCloseFor={can('cashier.review') || can('nightaudit.run') ? (x) => { setOther(x); setShown(null); } : undefined} onClose={() => setShown(null)} />}
      {other && <CloseSheet id={other.id} foreign={(other.foreign ?? []).map((x) => x.currency)} forName={other.cashier ?? other.registerName} waiting={other.waitingVoids ?? []} onDone={reload} onClose={() => setOther(null)} />}
      {review && <ReviewSheet s={review} onDone={reload} onClose={() => setReview(null)} />}
    </section>
  );
}

/** Opening a drawer: the cash in it is counted, and compared with what the last drawer at this desk left. A difference needs a reason. */
function OpenSheet({ desks, onDone, onClose }: { desks: Desk[]; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const [float, setFloat] = useState('0'); const [name, setName] = useState(t('cash.defaultRegister')); const [note, setNote] = useState(''); const a = useAction();
  const last = desks.find((d) => sameDesk(d.name, name || t('cash.defaultRegister')));
  const differs = !!last && !sameAmount(float, last.left);
  const go = async () => { const r = await a.run(() => api('POST', `/v1/properties/${property!.id}/cashier/sessions`, { openingFloat: float.trim() || '0', registerName: name.trim() || t('cash.defaultRegister'), ...(note.trim() ? { note: note.trim() } : {}) })); if (r) { onDone(); onClose(); } };
  return (<Sheet title={t('cash.open')} onClose={onClose}>
    <label>{t('cash.register')}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
    <label>{t('cash.floatCounted')}<input inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} dir="ltr" autoFocus /></label>
    {last && <p className="muted small">{t('cash.lastLeft', { register: last.name, amount: money(last.left) })}</p>}
    {differs && <><p className="warnbox" role="status">{t('cash.floatDiffersWarn')}</p>
      <label>{t('cash.openNote')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label></>}
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="primary" disabled={a.busy || (differs && !note.trim())} onClick={go}>{t('cash.open')}</button><button onClick={onClose}>{t('common.cancel')}</button></div></Sheet>);
}
function DropSheet({ id, onDone, onClose }: { id: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const [amount, setAmount] = useState(''); const [note, setNote] = useState(''); const a = useAction();
  const go = async () => { const r = await a.run(() => api('POST', `/v1/properties/${property!.id}/cashier/sessions/${id}/drops`, { amount: amount.trim(), ...(note.trim() ? { note: note.trim() } : {}) })); if (r) { onDone(); onClose(); } };
  return (<Sheet title={t('cash.drop')} onClose={onClose}>
    <label>{t('pay.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" autoFocus /></label>
    <label>{t('common.note')} ({t('common.optional')})<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="primary" disabled={a.busy || !amount.trim()} onClick={go}>{t('act.confirm')}</button><button onClick={onClose}>{t('common.cancel')}</button></div></Sheet>);
}
/**
 * Counting the cash and closing the drawer. `forName`: the cashier whose drawer it is, when someone else closes it for them; that needs a reason.
 * `foreign`: the foreign currencies to count too (D6); left out, they are read from the drawer itself (a drawer closed from the night audit).
 */
export function CloseSheet({ id, foreign: given, forName, waiting, onDone, onClose }: { id: string; foreign?: string[]; forName?: string; waiting: WaitingVoid[]; onDone: (s: Session) => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const drawer = useLive<Session>(given ? null : `/v1/properties/${property!.id}/cashier/sessions/${id}`, 60_000);
  const foreign = given ?? (drawer.data?.foreign ?? []).map((x) => x.currency);
  const [counted, setCounted] = useState(''); const [note, setNote] = useState(''); const a = useAction(); const [res, setRes] = useState<Session | null>(null);
  const [fc, setFc] = useState<Record<string, string>>({});
  const go = async () => { const r = await a.run(() => api<Session>('POST', `/v1/properties/${property!.id}/cashier/sessions/${id}/close`, { counted: counted.trim(), ...(note.trim() ? { note: note.trim() } : {}), foreign: foreign.map((c) => ({ currency: c, counted: (fc[c] ?? '').trim() })) })); if (r) { setRes(r); onDone(r); } };
  return (<Sheet title={forName ? t('cash.closeFor', { name: forName }) : t('cash.close')} onClose={onClose}>
    {res ? (<><div className="card inner stack"><div className="row between"><span>{t('cash.counted')}</span><strong>{res.counted ? money(res.counted) : ''}</strong></div><div className="row between"><span>{t('cash.expected')}</span><strong>{res.expected ? money(res.expected) : ''}</strong></div>
      <div className="row between"><span>{t('cash.variance')}</span><strong className={res.variance && res.variance.amount !== '0.00' ? 'error' : 'ok'}>{res.variance ? money(res.variance) : ''}</strong></div></div>
      <ForeignCounts rows={res.foreign} />
      {((res.variance && res.variance.amount !== '0.00') || (res.foreign ?? []).some((x) => !isZeroAmt(x.variance))) && <p className="warnbox">{t('cash.varianceNote')}</p>}
      <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div></>) : (<>
      <p className="muted">{forName ? t('cash.closeForHelp', { name: forName }) : t('cash.countHint')}</p>
      {waiting.length > 0 && <div className="warnbox stack small" role="note"><strong>{t('cash.voidWaiting')}</strong>
        <ul className="plain">{waiting.map((w) => <li key={w.no} className="row between"><span><span dir="ltr">{w.no}</span>{w.guest ? ` · ${w.guest}` : ''}</span><span dir="ltr">{money(w.amount)}</span></li>)}</ul>
        <span>{t('cash.voidWaitingHelp')}</span></div>}
      <label>{t('cash.cashCounted')}<input inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} dir="ltr" autoFocus /></label>
      {foreign.map((c) => <label key={c}>{t('fc.counted', { cur: c })}<input inputMode="decimal" value={fc[c] ?? ''} onChange={(e) => setFc({ ...fc, [c]: e.target.value })} dir="ltr" /></label>)}
      {forName ? <><label>{t('cash.closeForWhy')}<input value={note} placeholder={t('cash.closeForWhyPh')} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <p className="muted small">{t('cash.closeForLocked', { name: forName })} {t('cash.closeForReview', { name: forName })}</p></>
        : <label>{t('common.note')} ({t('common.optional')})<input value={note} onChange={(e) => setNote(e.target.value)} /></label>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || (!given && !drawer.data) || !counted.trim() || foreign.some((c) => !(fc[c] ?? '').trim()) || (!!forName && note.trim().length < 3)} onClick={go}>{t('cash.close')}</button><button onClick={onClose}>{t('common.cancel')}</button></div></>)}
  </Sheet>);
}
function SessionSheet({ id, onReview, onCloseFor, onClose }: { id: string; onReview?: () => void; onCloseFor?: (s: Session) => void; onClose: () => void }) {
  const { t } = useT(); const { property, me } = useAuth(); const my = me!.user.id;
  const s = useLive<Session>(`/v1/properties/${property!.id}/cashier/sessions/${id}`, 60_000);
  const d = s.data;
  return (<Sheet title={d?.registerName ?? t('common.loading')} onClose={onClose}>
    {!d ? <Waiting on={s} /> : (<>
      <div className="row"><Badge tone={d.status === 'OPEN' ? 'clean' : d.status === 'CLOSED' ? 'warn' : 'neutral'}>{t(`cash.s.${d.status}` as Key)}</Badge></div>
      {d.closedForCashier && <p className="warnbox small">{t('cash.closedBy', { by: d.closedForCashier })}</p>}
      <div className="card inner stack small">
        {d.cashier && <div className="row between"><span>{t('cash.cashier')}</span><span>{d.cashier}</span></div>}
        <div className="row between"><span>{t('cash.float')}</span><span>{money(d.openingFloat)}</span></div>
        {d.cash && <><div className="row between"><span>{t('cash.receipts')}</span><span>{money(d.cash.receipts)}</span></div><div className="row between"><span>{t('cash.refunds')}</span><span>{money(d.cash.refunds)}</span></div><div className="row between"><span>{t('cash.drops')}</span><span>{money(d.cash.drops)}</span></div>
          {d.cash.changeGiven && d.cash.changeGiven.amount !== '0.00' && <div className="row between"><span>{t('fc.changeGiven')}</span><span>{money(d.cash.changeGiven)}</span></div>}
          {d.cash.exchanged && d.cash.exchanged.amount !== '0.00' && <div className="row between"><span>{t('fc.exchangedOut')}</span><span>{money(d.cash.exchanged)}</span></div>}</>}
        {d.expected && <div className="row between"><span>{t('cash.expected')}</span><strong>{money(d.expected)}</strong></div>}
        {d.counted && <div className="row between"><span>{t('cash.counted')}</span><strong>{money(d.counted)}</strong></div>}
        {d.variance && <div className="row between"><span>{t('cash.variance')}</span><strong className={d.variance.amount !== '0.00' ? 'error' : 'ok'}>{money(d.variance)}</strong></div>}
      </div>
      <ForeignCounts rows={d.foreign} />
      <ul className="plain small">{(d.tenders ?? []).map((x) => <li key={`${x.method}${x.kind}`} className="row between"><span>{t(`pay.m.${x.method}` as Key)} · {t(`pay.k.${x.kind}` as Key)}</span><span>{x.count}{x.total ? ` · ${money(x.total)}` : ''}</span></li>)}</ul>
      <ExchangeList sessionId={d.id} onChanged={() => s.reload()} />
      {(d.corrections ?? []).length > 0 && <div className="card inner stack small"><strong>{t('cash.corrected')}</strong>
        {d.corrections!.map((x) => <span key={`${x.kind ?? 'VOID'}${x.receiptNo ?? x.at}`}>{t(x.kind === 'PAID_OUT' ? 'cash.correctedPaidOut' : 'cash.correctedLine', { amount: money(x.amount), guest: x.guest ?? '—', by: x.by ?? '—', reason: x.reason ?? '' })}</span>)}</div>}
      {d.floatDiffers && d.floatLeftBefore && <p className="warnbox">{t('cash.floatDiffersDetail', { opened: money(d.openingFloat), left: money(d.floatLeftBefore) })}</p>}
      {d.openNote && <p className="small"><span className="muted">{t('cash.openNoteLabel')}:</span> {d.openNote}</p>}
      {d.closeNote && <p className="small"><span className="muted">{t(d.closedForCashier ? 'cash.closeNoteOther' : 'cash.closeNoteLabel')}:</span> <bdi>{d.closeNote}</bdi></p>}
      {d.reviewNote && <p className="small"><span className="muted">{t('cash.reviewNoteLabel')}:</span> {d.reviewNote}</p>}
      {onCloseFor && d.status === 'OPEN' && d.userId !== my && <div className="actions"><button className="primary" onClick={() => onCloseFor(d)}>{t('cash.closeFor', { name: d.cashier ?? d.registerName })}</button></div>}
      {onReview && d.status === 'CLOSED' && d.closedBy === my && d.userId !== my && <p className="muted small">{t('cash.youCounted')}</p>}
      {onReview && d.status === 'CLOSED' && !(d.closedBy === my && d.userId !== my) && <div className="actions"><button className="primary" onClick={onReview}>{t('cash.review')}</button></div>}
    </>)}
  </Sheet>);
}
function ReviewSheet({ s, onDone, onClose }: { s: Session; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const withStepUp = useStepUp();
  const [note, setNote] = useState(''); const a = useAction();
  const go = async () => { const r = await a.run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/cashier/sessions/${s.id}/review`, { note: note.trim() || undefined }))); if (r) { onDone(); onClose(); } };
  return (<Sheet title={t('cash.review')} onClose={onClose}>
    <p className="muted">{s.registerName}</p>
    {s.floatDiffers && s.floatLeftBefore && <p className="warnbox">{t('cash.floatDiffersDetail', { opened: money(s.openingFloat), left: money(s.floatLeftBefore) })}</p>}
    {s.openNote && <p className="small"><span className="muted">{t('cash.openNoteLabel')}:</span> {s.openNote}</p>}
    {s.closeNote && <p className="small"><span className="muted">{t(s.closedForCashier ? 'cash.closeNoteOther' : 'cash.closeNoteLabel')}:</span> <bdi>{s.closeNote}</bdi></p>}
    <label>{t('cash.reviewNote')}<input value={note} onChange={(e) => setNote(e.target.value)} autoFocus /></label>
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    <div className="actions"><button className="primary" disabled={a.busy} onClick={go}>{t('cash.review')}</button><button onClick={onClose}>{t('common.cancel')}</button></div></Sheet>);
}

type FxList = { base: string; items: Array<{ currency: string; status: string; today: { id: string; rate: string } | null }> };
interface ExchangeRow { id: string; slipNo: string; currency: string; amount: Amount; paid: Amount; rate: string; customer: string; at: string; cancelled: { reason: string | null; at: string; by: string | null } | null }
const isZeroAmt = (a?: Amount) => !a || /^-?0+(\.0+)?$/.test(a.amount);

/** Each foreign currency of a drawer (D6): what should be there and, once counted, the count and the difference. Amounts only for whoever may see them. */
function ForeignCounts({ rows }: { rows?: Session['foreign'] }) {
  const { t } = useT();
  const shown = (rows ?? []).filter((x) => x.expected || x.counted);
  if (!shown.length) return null;
  return (<div className="card inner stack small" aria-label={t('fc.counts')}><strong>{t('fc.counts')}</strong>
    {shown.map((x) => <div key={x.currency} className="row between"><span dir="ltr">{x.currency}</span><span dir="ltr">{x.expected ? `${t('cash.expected')} ${money(x.expected)}` : ''}{x.counted ? ` · ${t('cash.counted')} ${money(x.counted)}` : ''}
      {x.variance && <> · <strong className={isZeroAmt(x.variance) ? 'ok' : 'error'}>{money(x.variance)}</strong></>}</span></div>)}</div>);
}

/** Buying a guest's foreign cash for the branch's own currency from the drawer, at today's rate (D6). */
function ExchangeSheet({ id, fx, onDone, onClose }: { id: string; fx: { data?: FxList | null; reload: () => void }; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const usable = (fx.data?.items ?? []).filter((c) => c.status === 'ACTIVE' && c.today); const base = fx.data?.base ?? 'PKR';
  const [currency, setCurrency] = useState(usable[0]?.currency ?? ''); const [amount, setAmount] = useState(''); const [customer, setCustomer] = useState('');
  const a = useAction(); const [res, setRes] = useState<ExchangeRow | null>(null);
  const c = usable.find((x) => x.currency === currency) ?? null;
  const pay = c && /^\d{1,9}(\.\d{1,3})?$/.test(amount.trim()) ? Math.round(Number(amount) * Number(c.today!.rate) * 100) / 100 : null;
  const go = async () => {
    const r = await a.run(() => api<ExchangeRow>('POST', `/v1/properties/${property!.id}/cashier/sessions/${id}/exchanges`, { currency, amount: amount.trim(), rateId: c!.today!.id, customer: customer.trim() }));
    if (r) { setRes(r); onDone(); } else fx.reload();
  };
  return (<Sheet title={t('fc.exchange')} onClose={onClose}>
    {res ? (<><p className="ok big" role="status">✓ {t('fc.exchanged', { slip: res.slipNo })}</p>
      <p dir="ltr">{t('fc.exchangeLine', { amount: money(res.amount), paid: money(res.paid), rate: res.rate, base, cur: res.currency })}</p>
      <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div></>) : (<>
      <p className="muted small">{t('fc.exchangeHelp', { base })}</p>
      <div className="grid2"><label>{t('fx.code')}<select value={currency} onChange={(e) => setCurrency(e.target.value)}>{usable.map((x) => <option key={x.currency} value={x.currency}>{x.currency}</option>)}</select></label>
        <label>{t('fc.amountIn', { cur: currency })}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" autoFocus /></label></div>
      {c && <p className="small muted">{t('fc.rateToday', { rate: c.today!.rate, base, cur: c.currency })}</p>}
      {pay !== null && <p><strong>{t('fc.payOut', { amount: money({ amount: pay.toFixed(2), currency: base }) })}</strong></p>}
      <label>{t('fc.customer')}<input value={customer} maxLength={120} onChange={(e) => setCustomer(e.target.value)} placeholder={t('fc.customerHelp')} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || pay === null || pay <= 0 || customer.trim().length < 2} onClick={go}>{t('fc.payOutBtn')}</button><button onClick={onClose}>{t('common.cancel')}</button></div></>)}
  </Sheet>);
}

/** The exchanges of a drawer; the cashier cancels one made by mistake, with a reason, while the drawer is open. */
function ExchangeList({ sessionId, mine = false, onChanged }: { sessionId: string; mine?: boolean; onChanged: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const list = useLive<{ items: ExchangeRow[] }>(`/v1/properties/${property!.id}/cashier/sessions/${sessionId}/exchanges`, 30_000);
  const [cancel, setCancel] = useState<{ id: string; reason: string } | null>(null); const a = useAction();
  const items = list.data?.items ?? [];
  if (!items.length) return null;
  const go = async () => { if (await a.run(() => api('POST', `/v1/properties/${property!.id}/cashier/sessions/${sessionId}/exchanges/${cancel!.id}/cancel`, { reason: cancel!.reason.trim() }))) { setCancel(null); list.reload(); onChanged(); } };
  return (<div className="stack small" aria-label={t('fc.exchanges')}><strong>{t('fc.exchanges')}</strong>
    <ul className="plain">{items.map((x) => <li key={x.id} className="card inner stack">
      <div className="row between"><span><span dir="ltr">{x.slipNo}</span> · {x.customer}</span>{x.cancelled ? <Badge tone="neutral">{t('fc.cancelled')}</Badge> : mine && cancel?.id !== x.id && <button className="link" onClick={() => setCancel({ id: x.id, reason: '' })}>{t('fc.cancel')}</button>}</div>
      <span dir="ltr" className={x.cancelled ? 'muted' : ''}>{t('fc.exchangeLine', { amount: money(x.amount), paid: money(x.paid), rate: x.rate, base: x.paid.currency, cur: x.currency })}</span>
      {x.cancelled && <span className="muted">{t('fc.cancelledWhy', { reason: x.cancelled.reason ?? '', by: x.cancelled.by ?? '?' })}</span>}
      {cancel?.id === x.id && <div className="stack"><label>{t('fc.cancelReason')}<input value={cancel.reason} maxLength={300} onChange={(e) => setCancel({ ...cancel, reason: e.target.value })} /></label>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button className="primary" disabled={a.busy || cancel.reason.trim().length < 3} onClick={go}>{t('fc.cancel')}</button><button onClick={() => setCancel(null)}>{t('common.cancel')}</button></div></div>}
    </li>)}</ul></div>);
}
