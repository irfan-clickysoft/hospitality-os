import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { ConfirmCard, Field, InlineConfirm, SidePanel } from '../ui/ds.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { GuestMessage } from './GuestMessage.js';
import type { Amount } from './types.js';

type How = 'EMAIL' | 'WHATSAPP' | 'OTHER';
interface Held { reason: string; providerRef: string; amount: Amount; at: string }
export interface OnlineRequest {
  id: string; reservationId: string; ref: string; amount: Amount; status: 'OPEN' | 'PAID' | 'CANCELLED' | 'EXPIRED'; expiresAt: string; startedAt: string | null; lastResult: 'PAID' | 'FAILED' | 'PENDING' | null; providerRef: string | null;
  review: { reason: string; items: Held[]; done: boolean; note: string | null } | null; createdAt: string; askedBy?: string | null; reviewedBy?: string | null;
  automatic: boolean; toldAt: string | null; toldHow: How | null; toldBy?: string | null; remindAt: string | null; remindedAt: string | null; remindedHow: How | null; remindedBy?: string | null; waitingFor: 'SEND' | 'REMIND' | null;
}
export interface Online { available: boolean; why: string | null; via: string | null; canAsk: boolean; /** The payment company can be asked what became of a payment. */ canCheck: boolean; soon?: boolean; usual: { amount: Amount | null; owed: Amount; deadline: string | null }; items: OnlineRequest[] }

/** The booking's online deposit requests, kept fresh while it is open: a payment arrives without anyone at the desk doing anything. */
export function useOnline(reservationId: string) {
  const { property, can } = useAuth();
  return useLive<Online>(can('folio.view') ? `/v1/properties/${property!.id}/reservations/${reservationId}/online-payments` : null, 15_000);
}
export const openRequest = (d: Online | null | undefined) => d?.items.find((x) => x.status === 'OPEN');

/** What to do about a missing deposit: take it at the desk, or ask the guest to pay it online. Where a hotel has no online payment, only the first is there. */
export function DepositButtons({ online, onPay, onAsk, onSee }: { online: Online | null; onPay: () => void; onAsk: () => void; onSee: () => void }) {
  const { t } = useT();
  const pay = <button onClick={onPay}>{t('pay.k.DEPOSIT')}</button>; const asked = openRequest(online);
  if (!online?.canAsk && !asked) return pay;
  return <div className="stack"><div className="actions">{pay}{asked ? <button onClick={onSee}>{t('op.see')}</button> : <button onClick={onAsk}>{t('op.ask')}</button>}</div>{online?.soon && <span className="small">{t('op.soon')}</span>}</div>;
}

const HOURS = [2, 6, 24, 48, 72, 168];

/** Asks for the deposit, then has the message with the guest's link ready to send: a request the guest never hears of is worth nothing. With `request`, only the message (or the reminder, once the guest was told). */
export function AskOnlinePanel({ reservationId, online, request, onDone, onClose }: { reservationId: string; online: Online; request?: OnlineRequest; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction();
  const [amount, setAmount] = useState(online.usual.amount?.amount ?? ''); const [by, setBy] = useState(online.usual.deadline ? 'deadline' : '24'); const [made, setMade] = useState(request ?? null);
  const reminder = !!request?.toldAt; const [told, setTold] = useState(false);                                     // which of the two this is stays put while the panel is open, also once it is sent
  const sent = async (how: How) => { if (await run(() => api('POST', `/v1/properties/${property!.id}/online-payments/${made!.id}/told`, { how, reminder }))) { setTold(true); onDone(); } };
  const ok = /^\d{1,10}(\.\d{1,2})?$/.test(amount.trim()) && Number(amount) > 0;
  const go = async () => {
    const r = await run(() => api<OnlineRequest>('POST', `/v1/properties/${property!.id}/reservations/${reservationId}/online-payments`, { amount: amount.trim(), ...(by === 'deadline' ? {} : { expiresInHours: Number(by) }) }));
    if (r) { setMade(r); onDone(); }
  };
  if (made) return (
    <SidePanel title={t(reminder ? 'op.remind' : 'op.send')} onClose={onClose}>
      {!request && <ConfirmCard title={t('op.asked', { amount: money(made.amount) })}>{t('op.until', { when: dateTime(made.expiresAt, locale, property!.timezone) })}</ConfirmCard>}
      <p>{t(reminder ? 'op.remindHelp' : 'op.sendHelp')}</p>
      <GuestMessage reservationId={reservationId} event={reminder ? 'DEPOSIT_REMINDER' : 'DEPOSIT_REQUEST'} onSent={(how) => void sent(how)} />
      {told && <p className="ok" role="status">✓ {t('op.noted')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions">{!told && <button disabled={busy} onClick={() => void sent('OTHER')}>{t('op.otherWay')}</button>}<button onClick={onClose}>{t('common.close')}</button></div>
    </SidePanel>);
  return (
    <SidePanel title={t('op.askTitle')} onClose={onClose}>
      <p>{t('op.askHelp', { via: online.via ?? t('op.co') })}</p>
      <Field label={t('pay.amount')} hint={online.usual.amount ? t('op.owed', { amount: money(online.usual.owed) }) : t('op.noneNeeded', { amount: money(online.usual.owed) })}>{(p) => <input {...p} inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} data-autofocus />}</Field>
      <Field label={t('op.payBy')} hint={t('op.payByHint')}>{(p) => (
        <select {...p} value={by} onChange={(e) => setBy(e.target.value)}>
          {online.usual.deadline && <option value="deadline">{t('op.byDeadline', { when: dateTime(online.usual.deadline, locale, property!.timezone) })}</option>}
          {HOURS.map((h) => <option key={h} value={h}>{h < 48 ? t('op.hours', { n: h }) : t('op.days', { n: h / 24 })}</option>)}
        </select>)}</Field>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={() => void go()}>{t('op.askNow')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </SidePanel>
  );
}

/** Reasons online payment does not work that a manager can put right. The others (not set up, not finished) are no news to the desk, so nothing is said. */
const FIXABLE = ['WRONG_ENVIRONMENT', 'SEVERAL_ACCOUNTS', 'NO_PUBLIC_ADDRESS'];

/** Every online request on this booking and where it stands. Nothing at all on a booking that never had one. */
export function OnlineDeposits({ online, onMessage, onChanged }: { online: Online | null; onMessage: (r: OnlineRequest) => void; onChanged: () => void }) {
  const { t } = useT(); const { can } = useAuth();
  const wrong = online?.why && FIXABLE.includes(online.why) && can('paymentaccount.manage') ? online.why : null;
  if (!online || (!online.items.length && !wrong)) return null;
  return (
    <section className="stack" aria-labelledby="h-op"><h3 id="h-op">{t('op.title')}</h3>
      {wrong && <p className="warnbox small">{t(`op.why.${wrong}` as Key)}</p>}
      <ul className="plain stack">{online.items.map((x) => <RequestRow key={x.id} q={x} via={online.via} canCheck={online.canCheck} onMessage={() => onMessage(x)} onChanged={onChanged} />)}</ul>
    </section>
  );
}

const stand = (q: OnlineRequest): [Key, 'clean' | 'warn' | 'neutral' | 'dirty'] => (q.status === 'PAID' ? ['op.s.PAID', 'clean'] : q.status !== 'OPEN' ? [`op.s.${q.status}` as Key, 'neutral'] : q.lastResult === 'FAILED' ? ['op.s.failed', 'dirty'] : q.startedAt ? ['op.s.started', 'warn'] : ['op.s.OPEN', 'warn']);

function RequestRow({ q, via, canCheck, onMessage, onChanged }: { q: OnlineRequest; via: string | null; canCheck: boolean; onMessage: () => void; onChanged: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth(); const { busy, problem, run } = useAction(); const [said, setSaid] = useState<string | null>(null);
  const at = (d: string) => dateTime(d, locale, property!.timezone);
  const base = `/v1/properties/${property!.id}/online-payments/${q.id}`; const [words, tone] = stand(q); const take = can('payment.take'); const name = via ?? t('op.co');
  const check = async () => { setSaid(null); const r = await run(() => api<{ outcome: string }>('POST', `${base}/check`)); if (r) { setSaid(r.outcome); onChanged(); } };
  const cancel = async () => { if (await run(() => api('POST', `${base}/cancel`))) onChanged(); };
  return (
    <li className="card inner small stack op-row">
      <div className="row between"><Badge tone={tone}>{t(words)}</Badge><strong dir="ltr">{money(q.amount)}</strong></div>
      <span className="muted">{q.automatic ? t('op.askedAuto', { when: at(q.createdAt) }) : t('op.askedBy', { who: q.askedBy ?? '—', when: at(q.createdAt) })}{q.status === 'OPEN' && <> · {t('op.until', { when: at(q.expiresAt) })}</>}</span>
      {q.toldAt ? <span className="muted">{t(`op.told.${q.toldHow}` as Key, { who: q.toldBy ?? '—', when: at(q.toldAt) })}</span> : q.status === 'OPEN' && !q.startedAt && <strong>{t('op.notTold')}</strong>}
      {q.remindedAt ? <span className="muted">{t(`op.reminded.${q.remindedHow}` as Key, { who: q.remindedBy ?? '—', when: at(q.remindedAt) })}</span> : q.status === 'OPEN' && q.toldAt && q.remindAt && (q.waitingFor === 'REMIND' ? <strong>{t('op.remindNow')}</strong> : <span className="muted">{t('op.remindAt', { when: at(q.remindAt) })}</span>)}
      {q.status === 'PAID' && q.providerRef && <span className="muted">{t('op.ref', { via: name })} <bdi dir="ltr">{q.providerRef}</bdi></span>}
      {q.review && <HeldMoney q={q} via={name} onChanged={onChanged} />}
      {q.startedAt && (!canCheck || problem?.code === 'GATEWAY_UNREACHABLE') && q.status !== 'PAID' && !q.review && <span className="muted">{t('op.lookUp', { via: name })} <bdi dir="ltr">{q.ref}</bdi></span>}
      {said && (q.status === 'PAID') === ['RECORDED', 'SEEN'].includes(said) && <p className={said === 'RECORDED' ? 'ok' : ''} role="status">{t(`op.out.${said}` as Key, { via: name })}</p>}
      {take && q.status !== 'PAID' && (q.status === 'OPEN' || (q.startedAt && canCheck)) && (
        <div className="actions">
          {q.status === 'OPEN' && !(q.review && !q.review.done) && <button className={q.waitingFor ? 'primary' : undefined} disabled={busy} onClick={onMessage}>{t(q.toldAt ? 'op.remind' : 'op.send')}</button>}
          {q.startedAt && canCheck && <button disabled={busy} onClick={() => void check()}>{t('op.check', { via: name })}</button>}
          {q.status === 'OPEN' && <InlineConfirm trigger={t('op.cancel')} consequence={t(q.startedAt ? 'op.cancelStarted' : 'op.cancelText')} confirmLabel={t('op.cancelNow')} busy={busy} onConfirm={() => void cancel()} />}
        </div>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </li>
  );
}

/** Money that arrived but could not go on the bill by itself: what arrived, why it waits, and (for those who verify payments) saying what was done with it. */
function HeldMoney({ q, via, onChanged }: { q: OnlineRequest; via: string; onChanged: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth(); const { busy, problem, run } = useAction(); const [note, setNote] = useState('');
  const v = q.review!;
  const done = async () => { if (await run(() => api('POST', `/v1/properties/${property!.id}/online-payments/${q.id}/reviewed`, { note: note.trim() }))) onChanged(); };
  const lines = v.items.map((x) => <li key={x.providerRef}><strong dir="ltr">{money(x.amount)}</strong>: {t(`op.r.${x.reason}` as Key)}<br /><span className="muted"><bdi dir="ltr">{x.providerRef}</bdi> · {dateTime(x.at, locale, property!.timezone)}</span></li>);
  if (v.done) return <div className="muted"><ul className="plain">{lines}</ul>{t('op.settled', { who: q.reviewedBy ?? '—', note: v.note ?? '' })}</div>;
  return (
    <div className="warnbox stack" role="group" aria-label={t('op.held')}>
      <strong>{t('op.held')}</strong><ul className="plain stack">{lines}</ul>
      {!can('payment.verify') ? <p>{t('op.heldAsk')}</p> : (<>
        <p>{t('op.heldHelp', { via })}</p>
        <Field label={t('op.whatDone')}>{(p) => <input {...p} value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder={t('op.whatDoneHint')} />}</Field>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || note.trim().length < 3} onClick={() => void done()}>{t('op.settle')}</button></div>
      </>)}
    </div>
  );
}

/** The cashier's list of online money waiting for a person at this branch. Nothing at all when nothing waits. */
export function OnlinePaymentsHeld() {
  const { t } = useT(); const { property } = useAuth();
  const live = useLive<{ items: Array<OnlineRequest & { guestName: string; confirmationNo: string }> }>(`/v1/properties/${property!.id}/online-payments/review`, 30_000);
  if (!live.data?.items.length) return null;
  return (
    <section className="stack" aria-labelledby="h-held"><h3 id="h-held">{t('op.heldTitle')}</h3>
      <ul className="plain stack">{live.data.items.map((q) => (
        <li key={q.id} className="card stack"><div className="row between"><Link to={`/reservations/${q.reservationId}?tab=bill`}><strong>{q.guestName}</strong> · <bdi dir="ltr">{q.confirmationNo}</bdi></Link><span className="muted">{t('op.askedFor', { amount: money(q.amount) })}</span></div>
          <HeldMoney q={q} via={t('op.co')} onChanged={live.reload} /></li>))}</ul>
    </section>
  );
}
