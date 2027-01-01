import { TimingFeeBox } from '../desk/TimingFee.js';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { isZero, money, shortDate, weekday, houseCurrency } from '../lib/format.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { useAuth, useLive, useWork } from '../state.js';
import { CompanyBillings } from '../desk/BillToCompany.js';
import { ExtendStaySheet } from '../desk/ExtendStay.js';
import { OpenFood, type OpenOrder, type WaitingFood } from '../desk/OpenFood.js';
import { PaymentSheet } from '../desk/PaymentSheet.js';
import { SecurityDeposits } from '../desk/SecurityDeposits.js';
import { PaymentFixSheet } from '../desk/ReservationParts.js';
import { RefundRequestList, RefundRequestSheet, isOpenRequest } from '../desk/RefundRequests.js';
import { CorrectLineSheet, CorrectionList, correctable, isOpenCorrection } from '../desk/BillCorrections.js';
import type { Amount, ReservationDetail } from '../desk/types.js';
import { Banner, Field, InlineConfirm, StatusBadge } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { ErrorLine } from '../ui/kit.js';
import { Link, navigate } from '../shell/router.js';
import type { Stay } from './useStay.js';
import { DueAlerts, dueAlerts } from '../desk/Alerts.js';
import { AccountName } from '../ui/AccountName.js';

interface Preview { foodToApprove?: WaitingFood[]; foodOpen?: OpenOrder[]; laundryOpen?: Array<{ id: string; number: string; pieces: number; total: Amount }>; eligible: boolean; hoursStayed: number; night: Amount; default: 'RULE' | 'FULL_NIGHT'; options: Array<{ mode: string; percent: number; charge: Amount }> }
const minor = (a: Amount) => Math.round(parseFloat(a.amount) * 100);
const asAmount = (m: number, cur: string): Amount => ({ amount: (m / 100).toFixed(2), currency: cur });

/** Settle the bill, then check out — one page, the guest's room, stay and balance always in view on the right. */
export function CheckOut({ stay }: { stay: Stay }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const work = useWork(); const withStepUp = useStepUp();
  const { r, line, folio, businessDate } = stay;
  const res = r!, ln = line!;
  const f = folio.data;
  // the day the guest leaves. The server works it out: until last night's audit is run the business date is still yesterday's, but the guest slept here and last night is on the bill.
  // Somebody who may change prices can say the guest had gone before last night, and then that night comes off
  const mineNow = f?.projection.rooms?.find((x) => x.lineId === ln.id);
  const leavesOn = mineNow?.leavesOn ?? businessDate; const choices = mineNow?.leaveChoices ?? [];
  const [leftOn, setLeftOn] = useState(''); const picked = choices.slice(1).find((c) => c.date === leftOn);
  const goes = picked?.date ?? leavesOn; const dayUse = ln.dayUse ?? null; const early = goes < ln.departure && !dayUse;   // a day use (D4) leaves the day it came by plan
  const auditLate = businessDate < leavesOn && ln.arrival < leavesOn;      // somebody who only came this morning did not sleep here last night
  const overstayed = auditLate && businessDate <= ln.departure && leavesOn > ln.departure;
  // a guest who checks in and leaves the same day has had a short stay: how it is charged is chosen here, and the bill below follows the choice
  const pre = useLive<Preview>(can('frontdesk.check_out') && ln.status === 'CHECKED_IN' ? `/v1/properties/${property!.id}/reservations/${res.id}/rooms/${ln.id}/check-out-preview` : null, 15_000);
  // from the kitchen and not on the bill, so the guest cannot leave before somebody has said what becomes of it: `food` is not on the menu and not approved yet, `orders` were not marked as handed over
  const food = pre.data?.foodToApprove ?? []; const orders = pre.data?.foodOpen ?? []; const bags = pre.data?.laundryOpen ?? []; const unbilled = food.length + orders.length + bags.length > 0;   // a bag of laundry is charged when it is handed back
  const sp = pre.data?.eligible ? pre.data : null;
  const [mode, setMode] = useState<'' | 'RULE' | 'FULL_NIGHT' | 'CUSTOM'>(''); const [custom, setCustom] = useState({ amount: '', why: '' });
  const chosen = sp ? (mode || sp.default) : null;
  const nightMinor = sp ? minor(sp.night) : 0;
  const chargeMinor = !sp ? 0 : chosen === 'CUSTOM' ? Math.round((parseFloat(custom.amount) || 0) * 100) : chosen === 'RULE' ? minor(sp.options.find((o) => o.mode === 'RULE')!.charge) : nightMinor;
  const shortAdj = sp ? Math.max(0, nightMinor - Math.min(nightMinor, chargeMinor)) : 0;
  const current = f?.folio?.balance;
  // what the bill will be once the nights stayed are posted at check-out (the server posts them, so the balance shown now is not the final one)
  // a guest leaving before the booked date is charged only for the nights before today: tonight is not stayed, so it is not on the bill (an older server without that figure falls back to tonight included)
  // other rooms of the booking stay in the house: this one may leave, only its own nights are added, and the bill is settled when the last room checks out
  const staying = res.lines.filter((l) => l.id !== ln.id && l.status === 'CHECKED_IN').length;
  const mineOnly = staying > 0 ? mineNow : undefined;
  const partial = !!mineOnly;
  const roomAdd = picked && f ? picked.due : mineOnly ? (early ? mineOnly.leavingTodayDue : mineOnly.unpostedRemainingStay) : undefined;
  const finalBase: Amount | undefined = f && roomAdd ? asAmount((current ? minor(current) : 0) + minor(roomAdd), roomAdd.currency) : f ? (early ? (f.projection.balanceLeavingToday ?? f.projection.balanceAfterDue) : f.projection.balanceAtEndOfStay) : undefined;
  const toAdd = roomAdd ?? (f ? (early ? (f.projection.leavingTodayDue ?? f.projection.unpostedDue) : f.projection.unpostedRemainingStay) : undefined);
  const notStayed = picked && mineNow ? minor(mineNow.unpostedRemainingStay) - minor(picked.due) : mineOnly ? (early ? minor(mineOnly.unpostedRemainingStay) - minor(mineOnly.leavingTodayDue) : 0) : f && early && f.projection.leavingTodayDue ? minor(f.projection.unpostedRemainingStay) - minor(f.projection.leavingTodayDue) : 0;
  const final: Amount | undefined = finalBase && shortAdj ? { amount: ((minor(finalBase) - shortAdj) / 100).toFixed(2), currency: finalBase.currency } : finalBase;
  const cur = current?.currency ?? houseCurrency();
  const day = (d: string) => `${weekday(d, locale)} ${shortDate(d, locale)}`;
  const [paying, setPaying] = useState(false); const [refunding, setRefunding] = useState(false); const [reason, setReason] = useState('');
  const [changed, setChanged] = useState<{ delta: number } | null>(null); const [lock, setLock] = useState(false);
  const last = useRef<number | null>(null); const mine = useRef(false);
  const { busy, problem, run, clear } = useAction();
  const offline = !work.online;

  // the bill moved while this page was open (the kitchen posted a charge, the night audit ran): say so, and do not let a stale total be confirmed by reflex
  useEffect(() => {
    if (!final) return; const now = minor(final);
    if (last.current !== null && last.current !== now) {
      if (mine.current) mine.current = false;
      else { setChanged({ delta: now - last.current }); setLock(true); window.setTimeout(() => setLock(false), 1000); }
    }
    last.current = now;
  }, [final]);

  const finalMinor = final ? minor(final) : null;
  const owes = finalMinor !== null && finalMinor > 0; const credit = finalMinor !== null && finalMinor < 0; const settled = finalMinor === 0;
  const pending = (f?.payments ?? []).filter((p) => p.status === 'PENDING_VERIFICATION');
  const pendingTotal = pending.reduce((s, p) => s + minor(p.amount), 0);
  const captured = (f?.payments ?? []).filter((p) => p.status === 'CAPTURED' && p.kind !== 'REFUND');
  // refund the credit from a payment large enough to cover it (the largest one if none is)
  const creditMinor = credit ? Math.abs(finalMinor!) : 0;
  const refundFrom = [...captured].sort((a, b) => minor(a.amount) - minor(b.amount)).find((p) => minor(p.amount) >= creditMinor) ?? [...captured].sort((a, b) => minor(b.amount) - minor(a.amount))[0];
  // refunds already asked of finance: once they add up to the credit, the guest may leave and the bill closes when finance has paid them
  const openRefunds = (f?.requests ?? []).filter((q) => q.kind === 'REFUND' && isOpenRequest(q));
  const askedMinor = openRefunds.reduce((s, q) => s + minor(q.amount), 0);
  const refundPending = credit && askedMinor > 0 && askedMinor === creditMinor;
  const toAsk = credit ? creditMinor - askedMinor : 0;
  const askFrom = toAsk > 0 ? (() => { const free = captured.filter((p) => !(f?.requests ?? []).some((q) => q.payment.id === p.id && isOpenRequest(q)));
    return [...free].sort((a, b) => minor(a.amount) - minor(b.amount)).find((p) => minor(p.amount) >= toAsk) ?? [...free].sort((a, b) => minor(b.amount) - minor(a.amount))[0]; })() : undefined;
  const [asking, setAsking] = useState(false); const [extending, setExtending] = useState(false); const [correcting, setCorrecting] = useState(false);
  // a line the guest says is wrong is put right before they pay: here at once by someone who corrects bills, or asked for by the desk
  const mayCorrect = can('folio.adjust') || can('folio.post');
  const waitingFixes = (f?.corrections ?? []).filter(isOpenCorrection);
  // the guest pays once the waiting corrections are decided: of the whole bill when it closes now, of this room's lines when others stay on
  const fixBlocked = waitingFixes.some((c) => !partial || (f?.postings ?? []).find((p) => p.id === c.line.id)?.lineId === ln.id);
  const wrongLines = correctable(f, can('folio.adjust')).filter((p) => (!partial || p.lineId === ln.id) && (can('folio.adjust') || !waitingFixes.some((c) => c.line.id === p.id)));
  const lines = (f?.postings ?? []).filter((p) => !p.reversed && p.type !== 'PAYMENT' && p.type !== 'REVERSAL' && (!partial || p.lineId === ln.id));
  const roomTotal = mineOnly && roomAdd ? asAmount(minor(mineOnly.charged) + minor(roomAdd) - shortAdj, roomAdd.currency) : undefined;
  const needReason = early && reason.trim().length < 3;
  const customBad = chosen === 'CUSTOM' && (custom.why.trim().length < 3 || custom.amount.trim() === '' || !(parseFloat(custom.amount) >= 0) || chargeMinor > nightMinor);
  const closedBy = ln.status === 'CHECKED_OUT';

  const finish = async (balanceReason?: string) => {
    clear();
    const body: Record<string, string> = {};
    if (reason.trim()) body.reason = reason.trim();
    if (balanceReason) body.balanceReason = balanceReason;
    if (picked) body.leftOn = picked.date;
    if (sp && chosen) (body as Record<string, unknown>).shortStay = chosen === 'CUSTOM' ? { mode: 'CUSTOM', amount: custom.amount.trim(), reason: custom.why.trim() } : { mode: chosen };
    const out = await run(() => withStepUp(() => api<ReservationDetail>('POST', `/v1/properties/${property!.id}/reservations/${res.id}/rooms/${ln.id}/check-out`, body)));
    if (out) { stay.settle(out); navigate(`/reservations/${res.id}?done=checkout${res.lines.length > 1 ? `&line=${ln.id}` : ''}`, { replace: true }); }
    else stay.refresh();
  };
  const primaryIsPay = owes && !partial && can('payment.take');
  const [feeBlocked, setFeeBlocked] = useState(false);
  const outAlerts = dueAlerts(res, 'CHECK_OUT');
  const canOut = outAlerts.length === 0 && can('frontdesk.check_out') && !offline && !busy && !lock && !needReason && !customBad && !closedBy && (settled || refundPending || partial) && !feeBlocked && !unbilled && !fixBlocked;

  if (closedBy) return <Banner level="INFO" title={t('co.already')} action={<Link className="button" to={`/reservations/${res.id}`}>{t('common.back')}</Link>}>{t('co.alreadyText')}</Banner>;
  return (
    <div className="flow">
      <div className="flow-head"><h2>{t('co.title')}</h2>{folio.updatedAt && <span className="muted small" role="status">{t('co.billAge', { s: Math.max(0, Math.round((Date.now() - folio.updatedAt) / 1000)) })}</span>}</div>
      {offline && <Banner level="ACTION" title={t('sys.offlineShort')}>{t('co.offline')}</Banner>}
      {!can('frontdesk.check_out') && <Banner level="INFO" title={t('perm.needFrontDesk')}>{t('perm.askColleague')}</Banner>}
      <DueAlerts r={res} moment="CHECK_OUT" onChanged={stay.refresh} />
      {changed && <Banner level="ACTION" title={t('co.changed', { delta: `${changed.delta > 0 ? '+' : '−'}${money(asAmount(Math.abs(changed.delta), cur))}` })} action={<button onClick={() => setChanged(null)}>{t('co.reviewed')}</button>}>{t('co.changedText')}</Banner>}
      {folio.error && !f && <Banner level="BLOCKER" title={t('state.errorTitle')} action={<button onClick={folio.reload}>{t('common.retry')}</button>}>{t('err.generic')}</Banner>}
      {!can('folio.view') && <Banner level="INFO" title={t('perm.noBill')}>{t('perm.noBillText')}</Banner>}

      {f && (<>
        <section className="step" aria-labelledby="s-bill"><h3 id="s-bill"><span className="stepno">1</span> {partial ? t('co.roomBill', { room: ln.assignedRoom?.number ?? ln.roomType.name }) : t('co.bill')}</h3>
          {lines.length === 0 && (!toAdd || isZero(toAdd)) ? <p className="muted">{t('common.none')}</p> : (
            <table className="bill"><caption className="sr-only">{t('co.bill')}</caption>
              <thead><tr><th scope="col">{t('co.col.item')}</th><th scope="col" className="num">{t('co.col.amount')}</th></tr></thead>
              <tbody>{lines.map((p) => <tr key={p.id} className={p.type === 'TAX' ? 'tax' : ''}><th scope="row"><span className="muted small">{p.businessDate}</span> {p.description ?? p.txnCode}{p.type === 'TAX' && <span className="muted small"> · {t('co.tax')}</span>}</th><td className="num" dir="ltr">{money(p.amount)}</td></tr>)}</tbody>
              <tfoot>{partial ? null : <tr><th scope="row">{t('co.balanceNow')}</th><td className="num" dir="ltr">{current ? money(current) : '—'}</td></tr>}
                {toAdd && !isZero(toAdd) && <tr><th scope="row">{t('co.remaining')}</th><td className="num" dir="ltr">{money(toAdd)}</td></tr>}
                {partial
                  ? <tr className="final"><th scope="row">{t('co.roomTotal')}</th><td className="num" dir="ltr">{roomTotal ? money(roomTotal) : '—'}</td></tr>
                  : <tr className="final"><th scope="row">{t('co.balanceAfter')}</th><td className="num" dir="ltr">{final ? money(final) : '—'}</td></tr>}</tfoot>
            </table>)}
          {waitingFixes.length > 0 && <Banner level="ACTION" title={t('bc.coTitle')}><p>{t('bc.coText')}</p><CorrectionList items={waitingFixes} onChanged={() => { mine.current = true; stay.refresh(); }} /></Banner>}
          {mayCorrect && wrongLines.length > 0 && <div><button className="link" disabled={offline} onClick={() => setCorrecting(true)}>{t('bc.lineWrong')}</button></div>}
          {auditLate && !overstayed && !picked && <p className="muted small"><Icon name="info" size={14} /> {t('co.auditLate', { date: day(businessDate) })}{choices.length > 1 && !can('reservation.override_rate') && ` ${t('co.leftOnAsk')}`}</p>}
          {overstayed && <Banner level="ACTION" title={t('co.overstayTitle', { date: day(ln.departure) })} action={!res.group && can('frontdesk.check_in') ? <button disabled={offline} onClick={() => setExtending(true)}>{t('ex.title')}</button> : undefined}>{t('co.overstay')}</Banner>}
          {choices.length > 1 && can('reservation.override_rate') && <Field label={t('co.leftOn')} hint={t('co.leftOnHint')}>{(p) => <select {...p} value={picked?.date ?? ''} onChange={(e) => { mine.current = true; setLeftOn(e.target.value); }}>
                {choices.map((c, k) => <option key={c.date} value={k ? c.date : ''}>{t(c.nights === 1 ? 'co.leftOpt1' : 'co.leftOpt', { date: day(c.date), n: c.nights })}</option>)}</select>}</Field>}
          {dayUse && <p className="muted small">{t('du.atCheckOut', { from: dayUse.from, to: dayUse.to })}</p>}
          {early && <p className="muted small">{t('co.early', { date: day(ln.departure) })}{notStayed > 0 && <> {t('co.notStayed', { amount: money(asAmount(notStayed, cur)) })}</>}</p>}
          <OpenFood items={orders} title={t('co.openFoodTitle')} canDrop busy={busy} offline={offline} run={run} onChanged={() => { mine.current = true; pre.reload(); stay.refresh(); }}>{t('co.openFoodText')}</OpenFood>
          {food.length > 0 && <Banner level="ACTION" title={t('co.foodTitle')} action={can('fnb.order') ? <Link className="button" to="/tasks?tab=kitchen">{t('co.foodOpen')}</Link> : undefined}>
            <ul className="plain">{food.map((x) => <li key={x.id}>{x.what} · <strong dir="ltr">{money(x.total)}</strong> <span className="muted small" dir="ltr">{x.number}</span></li>)}</ul>
            <p>{t('co.foodText')}</p></Banner>}
          {bags.length > 0 && <Banner level="ACTION" title={t('co.laundryTitle')} action={can('laundry.view') ? <Link className="button" to="/housekeeping?tab=laundry">{t('co.laundryOpen')}</Link> : undefined}>
            <ul className="plain">{bags.map((x) => <li key={x.id}><span dir="ltr">{x.number}</span> · {t('co.laundryPieces', { n: x.pieces })} · <strong dir="ltr">{money(x.total)}</strong></li>)}</ul>
            <p>{t('co.laundryText')}</p></Banner>}
        </section>

        <section className="step" aria-labelledby="s-settle"><h3 id="s-settle"><span className="stepno">2</span> {t('co.settle')}</h3>
          {partial && <Banner level="INFO" title={t(staying === 1 ? 'co.staysTitle1' : 'co.staysTitle', { n: staying })}
            action={owes && can('payment.take') ? <button disabled={offline} onClick={() => setPaying(true)}>{t('co.payNow')}</button> : undefined}>{t('co.staysText')}{final && <> {owes ? t('co.staysOwes', { amount: money(final) }) : credit ? t('co.staysCredit', { amount: money(asAmount(creditMinor, cur)) }) : t('co.staysEven')}</>}</Banner>}
          {!partial && <div className="settle" role="status" aria-live="polite">
            {owes && <StatusBadge tone="warn" icon="alert">{t('ws.owes', { amount: final ? money(final) : '' })}</StatusBadge>}
            {settled && <StatusBadge tone="ok" icon="check">{t('ws.paid')}</StatusBadge>}
            {credit && final && <StatusBadge tone="info" icon="info">{t('ws.credit', { amount: money(asAmount(Math.abs(finalMinor!), cur)) })}</StatusBadge>}
          </div>}
          {pending.length > 0 && <Banner level="ACTION" title={t('co.pendingTitle', { amount: money(asAmount(pendingTotal, cur)) })}>
            <p>{t('co.pendingText')}</p>
            <ul className="plain">{pending.map((p) => (
              <li key={p.id} className="row between"><span>{t(`pay.m.${p.method}` as Key)} · <strong dir="ltr">{money(p.amount)}</strong>{p.reference ? <span className="muted small" dir="ltr"> · {p.reference}</span> : null}{p.account ? <span className="muted small"> · {t('pay.paidInto')}: <AccountName a={p.account} /></span> : null}</span>
                {can('payment.verify') ? <button className="primary" disabled={busy || offline} onClick={async () => { const ok = await run(() => api('POST', `/v1/properties/${property!.id}/payments/${p.id}/verify`, { approve: true })); if (ok) { mine.current = true; stay.refresh(); } }}>{t('co.verifyNow')}</button> : null}</li>))}</ul>
            {can('payment.verify') ? <p className="muted small">{t('co.verifyHint')}</p> : <p className="muted small">{t('co.verifyAsk')}</p>}
          </Banner>}
          {sp && (
            <fieldset className="guestcard stack"><legend>{t('ss.guestTitle', { h: sp.hoursStayed })}</legend>
              <p className="muted small">{t('ss.guestHelp')}</p>
              {sp.options.map((o) => <label key={o.mode} className="check"><input type="radio" name="ss" checked={chosen === o.mode} onChange={() => setMode(o.mode as 'RULE' | 'FULL_NIGHT')} /> {o.mode === 'RULE' ? t('ss.rule', { p: o.percent, amount: money(o.charge) }) : t('ss.full', { amount: money(o.charge) })}</label>)}
              {can('reservation.override_rate')
                ? <><label className="check"><input type="radio" name="ss" checked={chosen === 'CUSTOM'} onChange={() => setMode('CUSTOM')} /> {t('ss.custom')}</label>
                    {chosen === 'CUSTOM' && <div className="grid2"><label>{t('ss.customAmount')}<input inputMode="decimal" value={custom.amount} onChange={(e) => setCustom({ ...custom, amount: e.target.value })} dir="ltr" /></label><label>{t('ss.customWhy')}<input value={custom.why} onChange={(e) => setCustom({ ...custom, why: e.target.value })} /></label></div>}</>
                : <p className="muted small"><Icon name="lock" size={14} /> {t('ss.needsManager')}</p>}
            </fieldset>)}
          {early && <Field label={t('co.earlyReason')} required hint={t('co.earlyHint')}>{(p) => <input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>}
          {owes && !partial && !can('payment.take') && <Banner level="INFO" title={t('co.askCashier')}>{t('co.askCashierText')}</Banner>}
          {partial && openRefunds.length > 0 && <RefundRequestList items={openRefunds} onChanged={() => { mine.current = true; stay.refresh(); }} />}
          {credit && !partial && refundPending && (<Banner level="INFO" title={t('co.refundPendingTitle', { amount: money(asAmount(askedMinor, cur)) })}>
            <p>{t('co.refundPendingText')}</p>
            <RefundRequestList items={openRefunds} onChanged={() => { mine.current = true; stay.refresh(); }} /></Banner>)}
          {credit && !partial && !refundPending && (<Banner level="INFO" title={t('co.creditTitle', { amount: money(asAmount(Math.abs(finalMinor!), cur)) })}>
            <p>{t('co.creditText')}</p>
            {askedMinor > creditMinor && <p className="warnbox small" role="note">{t('co.refundTooMuch', { asked: money(asAmount(askedMinor, cur)), credit: money(asAmount(creditMinor, cur)) })}</p>}
            {openRefunds.length > 0 && <RefundRequestList items={openRefunds} onChanged={() => { mine.current = true; stay.refresh(); }} />}
            {can('payment.refund') && askedMinor === 0 ? <div className="actions">{refundFrom && <button disabled={offline} onClick={() => setRefunding(true)}>{t('co.refundCredit', { amount: money(asAmount(creditMinor, cur)) })}</button>}</div>
              : can('refund.request') && toAsk > 0 ? <div className="actions">{askFrom && <button className="primary" disabled={offline} onClick={() => setAsking(true)}>{t(askedMinor > 0 ? 'co.askRest' : 'co.askRefund', { amount: money(asAmount(toAsk, cur)) })}</button>}<span className="muted small">{t('co.askRefundHelp')}</span></div>
              : !can('payment.refund') && !can('refund.request') ? <p className="muted small"><Icon name="lock" size={14} /> {t('co.creditAsk')}</p> : null}</Banner>)}
          {(owes || credit) && !partial && (
            <details className="alt"><summary>{t('co.other')}</summary>
              <div className="stack">
                {res.companyId && owes && <CompanyBillings reservationId={res.id} companyId={res.companyId} balance={current ?? null} folioOpen={f.folio?.status === 'OPEN'} onChanged={stay.refresh} />}
                {can('folio.checkout_with_balance')
                  ? <InlineConfirm trigger={t('co.leaveWithBalance')} consequence={t('co.leaveText')} confirmLabel={t('co.leaveConfirm')} needReason busy={busy} tone="danger" onConfirm={(why) => void finish(why)} error={<ErrorLine code={problem?.code} detail={problem?.detail} />} />
                  : <p className="muted small"><Icon name="lock" size={14} /> {t('co.needsManager')}</p>}
              </div>
            </details>)}
        </section>
        {problem && (problem.code === 'BALANCE_DUE' || problem.code === 'REASON_REQUIRED') && <Banner level="BLOCKER" title={t(`err.${problem.code}` as Key)}>{problem.detail}</Banner>}
        {problem && !['BALANCE_DUE', 'REASON_REQUIRED'].includes(problem.code) && <ErrorLine code={problem.code} detail={problem.detail} />}
        {(problem?.code === 'network' || problem?.code === 'SERVER_ERROR') && <Banner level="BLOCKER" title={t('ci.outageTitle')} action={<button onClick={() => void finish()}>{t('common.retry')}</button>}>{t('co.outageText')}</Banner>}
      </>)}

      {!closedBy && ln.status === 'CHECKED_IN' && <TimingFeeBox kind="LATE_CHECKOUT" reservationId={res.id} lineId={ln.id} onState={setFeeBlocked} onDecided={() => { mine.current = true; stay.refresh(); folio.reload?.(); }} />}
      <SecurityDeposits reservationId={res.id} onChange={() => { mine.current = true; stay.refresh(); folio.reload?.(); }} />
      <StepUpSlot />
      <div className="actionbar" role="region" aria-label={t('co.title')}>
        <div className="ab-msg" role="status" aria-live="polite">
          {!f ? t('common.loading') : outAlerts.length > 0 ? <><Icon name="alert" size={16} /> <span>{t('alert.m.pending')}</span></> : food.length > 0 ? <><Icon name="alert" size={16} /> <span>{t('co.msg.food')}</span></> : orders.length > 0 ? <><Icon name="alert" size={16} /> <span>{t('co.msg.openFood')}</span></> : bags.length > 0 ? <><Icon name="alert" size={16} /> <span>{t('co.msg.laundry')}</span></> : fixBlocked ? <><Icon name="alert" size={16} /> <span>{t('co.msg.correction')}</span></> : partial ? (needReason ? <><Icon name="alert" size={16} /> <span>{t('co.msg.reason')}</span></> : <><Icon name="check" size={16} /> <span>{t('co.msg.stays')}</span></>) : owes ? <><Icon name="alert" size={16} /> <span>{t('co.msg.owes')}</span></> : credit && !refundPending ? <><Icon name="info" size={16} /> <span>{t('co.msg.credit')}</span></> : needReason ? <><Icon name="alert" size={16} /> <span>{t('co.msg.reason')}</span></> : <><Icon name="check" size={16} /> <span>{refundPending ? t('co.msg.refundPending') : t('co.msg.ready')}</span></>}
        </div>
        <Link className="button" to={`/reservations/${res.id}`}>{t('common.cancel')}</Link>
        {primaryIsPay ? (<>
          <button disabled aria-disabled="true" title={t('co.msg.owes')}>{t('co.confirm')}</button>
          <button className="primary" disabled={offline || lock || feeBlocked || unbilled || fixBlocked} onClick={() => setPaying(true)}>{t('co.settleAndOut', { amount: final ? money(final) : '' })}</button>
        </>) : (
          <button className={`primary${canOut ? '' : ' is-disabled'}`} aria-disabled={!canOut} disabled={busy} onClick={() => { if (canOut) void finish(); }}>{busy ? t('common.loading') : t('co.confirm')}</button>)}
      </div>
      {paying && <PaymentSheet asPanel reservationId={res.id} balance={final ?? null} onDone={() => { mine.current = true; stay.refresh(); }} onClose={() => setPaying(false)} />}
      {asking && askFrom && <RefundRequestSheet kind="REFUND" payment={askFrom} suggested={asAmount(Math.min(toAsk, minor(askFrom.amount)), cur).amount} onDone={() => { mine.current = true; stay.refresh(); }} onClose={() => setAsking(false)} />}
      {correcting && f && <CorrectLineSheet f={f} lines={wrongLines} onDone={() => { mine.current = true; stay.refresh(); }} onClose={() => setCorrecting(false)} />}
      {extending && <ExtendStaySheet reservationId={res.id} line={ln} onDone={() => { mine.current = true; stay.settle(); folio.reload?.(); }} onClose={() => setExtending(false)} />}
      {refunding && refundFrom && <PaymentFixSheet kind="refund" payment={refundFrom} suggested={creditMinor > 0 ? asAmount(Math.min(creditMinor, minor(refundFrom.amount)), cur).amount : undefined} onDone={() => { mine.current = true; stay.refresh(); }} onClose={() => setRefunding(false)} />}
    </div>
  );
}
