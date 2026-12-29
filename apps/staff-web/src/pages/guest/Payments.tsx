import { Fragment, useState, type ReactNode } from 'react';
import { GuestSlipUpload } from '../../desk/Documents.js';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { isNegative, isZero, money, shortDate } from '../../lib/format.js';
import { GIcon, type GuestIcon } from './icons.js';
import { comma, Dialog, fullDate, moment, Section, Tag, useOwn } from './kit.js';
import { arrivedSince, PayOnline } from './PayOnline.js';
import type { Amt, Page, PayItem, Pricing, Room } from './types.js';

const neg = (a: Amt): Amt => ({ ...a, amount: a.amount.startsWith('-') ? a.amount.slice(1) : `-${a.amount}` });
const minor = (a: Amt | null | undefined) => (a ? Math.round(Number(a.amount) * 100) : 0);
export const M = ({ a }: { a: Amt | string }) => <bdi dir="ltr" className="bk-amt">{money(a)}</bdi>;

/** The stay's whole cost, what has reached the hotel, what it is still checking, and what is left: the four figures every payment question comes down to. */
export function useMoney(page: Page) {
  const pr = page.pricing?.billedTo === 'GUEST' ? page.pricing : null;
  if (!pr) return null;
  const total = pr.other ? { ...pr.total, amount: ((minor(pr.total) + minor(pr.other)) / 100).toFixed(2) } : pr.total;
  return { total, paid: pr.paid, checking: page.payments?.checking ?? pr.checking, left: page.payments?.left ?? pr.balance, deposit: pr.deposit };
}
/** Total, paid and balance at a glance, with a bar of how far the guest has got. */
export function MoneySummary({ page, children }: { page: Page; children?: ReactNode }) {
  const { t } = useT(); const m = useMoney(page); if (!m) return null;
  const all = Math.max(minor(m.total), 1), credit = isNegative(m.left), done = !credit && isZero(m.left); const share = (a: Amt | null) => `${Math.min(100, Math.max(0, (minor(a) / all) * 100))}%`;
  return (
    <div className="bk-money">
      <p className="bk-left"><span>{credit ? t('gp.credit') : done ? t(m.checking ? 'gk.allSent' : 'gk.allPaid') : t('gp.balance')}</span><strong><M a={credit ? neg(m.left) : m.left} /></strong></p>
      <div className="bk-bar" aria-hidden="true"><span style={{ inlineSize: share(m.paid) }} /><span className="checking" style={{ inlineSize: share(m.checking) }} /></div>
      <dl>
        <div><dt>{t('gp.total')}</dt><dd><M a={m.total} /></dd></div>
        <div><dt><i className="dot paid" />{t('gp.paid')}</dt><dd><M a={m.paid} /></dd></div>
        {m.checking && <div><dt><i className="dot checking" />{t('gk.beingChecked')}</dt><dd><M a={m.checking} /></dd></div>}
      </dl>
      {children}
    </div>
  );
}

/** The account Finance chose for guests' transfers, in full, with the booking number to quote (docs/booking-page.md, B-7). Every other account shows its last four digits only. */
function TransferTo({ a, no }: { a: Page['payInto'][number]; no: string }) {
  const { t } = useT();
  const row = (label: string, value: string, copy?: string) => <div><dt>{label}</dt><dd><bdi dir="ltr">{value}</bdi>{copy && <CopyButton text={copy} what={label} />}</dd></div>;
  return (
    <div className="bk-transfer">
      <h3>{t('gk.tr.title')}</h3>
      <dl>
        {row(t('gk.tr.bank'), a.bankName)}
        {a.title && row(t('gk.tr.accountTitle'), a.title)}
        {a.accountNumber && row(t('gk.tr.accountNumber'), a.accountNumber, a.accountNumber.replace(/\s/g, ''))}
        {a.iban && row(t('pa.iban'), a.iban.replace(/(.{4})/g, '$1 ').trim(), a.iban)}
        {row(t('gk.tr.reference'), no, no)}
      </dl>
      <p className="muted small">{t('gk.tr.hint', { no })}</p>
    </div>
  );
}
function CopyButton({ text, what }: { text: string; what: string }) {
  const { t } = useT(); const [done, setDone] = useState(false);
  const go = async () => { try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 2500); } catch { /* it is on the screen to read out */ } };
  return <button type="button" className="bk-round noprint" onClick={() => void go()} aria-label={done ? t('gk.tr.copied') : t('gk.tr.copy', { what })}><GIcon name={done ? 'tick' : 'copy'} size={18} /></button>;
}

const STATE: Record<PayItem['state'], 'ok' | 'warn' | 'bad' | 'plain'> = { RECEIVED: 'ok', CHECKING: 'warn', NOT_RECEIVED: 'bad', PAID_BACK: 'plain', PAYING_BACK: 'warn', NOT_ACCEPTED: 'bad' };
const icon = (x: PayItem): GuestIcon => (x.type === 'SLIP' ? 'slip' : x.method === 'CASH' ? 'cash' : x.method.startsWith('CARD') || x.method === 'ONLINE' ? 'card' : 'bank');
export const methodName = (t: (k: Key) => string, m: string) => { const k = `gk.m.${m}` as Key; return t(k) === k ? t('gk.m.OTHER') : t(k); };

/** Price and payment: where the money stands, each payment (press one to see its slip, reference and receipt), sending a slip, and how the price is made up. */
export function PaymentSection({ page, token, had, onSent }: { page: Page; token: string; had: number | null; onSent: () => void }) {
  const { t, locale } = useT(); const [open, setOpen] = useState<PayItem | null>(null); const [sending, setSending] = useState(false); const [thanks, setThanks] = useState(false);
  const pr = page.pricing; const m = useMoney(page); const items = page.payments?.items ?? []; const dep = m?.deposit; const online = page.onlinePayment;
  const transfer = page.payInto.find((x) => x.forTransfers && (x.accountNumber || x.iban));
  if (!pr && !items.length && !page.closed && !online) return null;
  if (pr?.billedTo === 'COMPANY') return <Section id="bk-pay" icon="wallet" title={t('gp.price')}><p>{pr.company ? t('gp.billedTo', { company: pr.company }) : t('gp.billedToCompany')}</p></Section>;
  return (
    <Section id="bk-pay" icon="wallet" title={t('gp.price')} className="gb-price">
      {page.closed && <ClosedMoney page={page} />}
      {pr && <div className="bk-money-here"><MoneySummary page={page} /></div>}
      {arrivedSince(page, had) && <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{t('gk.on.thanks')}</span></p>}
      {online && <PayOnline page={page} pay={online} token={token} reload={onSent} />}
      {dep?.outstanding && !m?.checking && !online && <p className="bk-note warn"><GIcon name="hourglass" /><span>{dep.dueBy ? t(dep.lapses ? 'gp.depositLapses' : 'gp.depositDueBy', { amount: money(dep.outstanding), when: moment(dep.dueBy, locale) }) : t('gp.depositDue', { amount: money(dep.outstanding) })}</span></p>}
      {dep?.received && !arrivedSince(page, had) && <p className="bk-note ok"><GIcon name="tick" /><span>{t('gp.depositPaid', { amount: money(dep.required) })}</span></p>}
      {thanks && <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{t('doc.guestSent')}</span></p>}
      {transfer && !page.closed && !['CANCELLED', 'NO_SHOW', 'CHECKED_OUT'].includes(page.booking.status) && ((m && !isZero(m.left) && !isNegative(m.left)) || dep?.outstanding) && <TransferTo a={transfer} no={page.booking.confirmationNo} />}
      {items.length > 0 && (
        <div><h3>{t('gk.payments')}</h3>
          <ul className="bk-pays">{items.map((x) => (
            <li key={x.id}><button type="button" onClick={() => setOpen(x)}>
              <span className="bk-ic"><GIcon name={icon(x)} /></span>
              <span className="bk-pay-main"><strong>{x.amount ? <M a={x.amount} /> : t('doc.slipSent')}</strong><small>{methodName(t, x.method)}{comma(locale)}{shortDate(x.on, locale)}</small></span>
              <Tag tone={STATE[x.state]}>{t(`gk.p.${x.state}` as Key)}</Tag><span className="bk-go"><GIcon name="right" size={18} /></span>
            </button></li>))}</ul>
          <p className="muted small noprint">{t('gk.paymentsHint')}</p>
        </div>)}
      {page.booking.canRequest && (
        <div className="bk-sendslip noprint">
          <div><h3>{t('doc.guestTitle')}</h3><p className="muted small">{t('gk.slipHint')}</p></div>
          <button type="button" className={m && !online && !isZero(m.left) && !isNegative(m.left) ? 'primary' : ''} onClick={() => setSending(true)}><GIcon name="slip" size={20} />{t('gk.sendSlip')}</button>
        </div>)}
      {pr && <PriceTable pr={pr} rooms={page.rooms} />}
      {open && <PaymentDialog x={open} token={token} onClose={() => setOpen(null)} />}
      {sending && <Dialog title={t('gk.sendSlip')} onClose={() => setSending(false)}><GuestSlipUpload token={token} onSent={() => { setSending(false); setThanks(true); onSent(); }} accounts={page.payInto} /></Dialog>}
    </Section>
  );
}

/** A cancelled booking: the fee, what had been paid, and what is owed either way. */
function ClosedMoney({ page }: { page: Page }) {
  const { t } = useT(); const c = page.closed!;
  return (
    <div className="bk-money">
      <p className="bk-left"><span>{c.refund ? t('gk.toRefund') : c.owed ? t('gk.feeLeft') : t('gk.nothingOwed')}</span><strong><M a={c.refund ?? c.owed ?? { ...c.paid, amount: '0.00' }} /></strong></p>
      <dl>{c.fee && <div><dt>{t('gk.cancelFee')}</dt><dd><M a={c.fee} /></dd></div>}<div><dt>{t('gp.paid')}</dt><dd><M a={c.paid} /></dd></div></dl>
      {c.refund && <p className="small">{t('gk.refundNote')}</p>}
    </div>
  );
}

/** One payment: its slip as sent, the reference, the bank, and the hotel's receipt once the money has arrived. */
function PaymentDialog({ x, token, onClose }: { x: PayItem; token: string; onClose: () => void }) {
  const { t, locale } = useT(); const base = `/v1/guest/booking/${token}`; const rows: Array<[string, string | null, boolean?]> = [
    [t('gk.paidBy'), methodName(t, x.method)], [t('gp.date'), fullDate(x.on, locale)], [t('gk.reference'), x.reference, true], [t('doc.guestBank'), x.fromBank], [t('gk.paidInto'), x.bank ? [x.bank.name, x.bank.last4 ? `•••• ${x.bank.last4}` : null].filter(Boolean).join(' ') : null], [t('gk.receiptNo'), x.receiptNo, true]];
  return (
    <Dialog title={t('gk.payment')} onClose={onClose} wide={x.slips.length > 0}>
      <div className="bk-paydetail">
        <div className="bk-payhead"><strong className="bk-big">{x.amount ? <M a={x.amount} /> : t('gk.noAmount')}</strong><Tag tone={STATE[x.state]}>{t(`gk.p.${x.state}` as Key)}</Tag></div>
        <p className="muted">{t(`gk.ph.${x.state}` as Key)}</p>
        {x.reason && <p className="bk-note warn"><GIcon name="ask" /><span>{x.reason}</span></p>}
        <dl className="bk-dl">{rows.filter(([, v]) => v).map(([k, v, ltr]) => <div key={k}><dt>{k}</dt><dd dir={ltr ? 'ltr' : undefined}>{v}</dd></div>)}</dl>
        {x.receiptNo && x.type === 'PAYMENT' && <a className="button" href={`${base}/payments/${x.id}/receipt`} target="_blank" rel="noreferrer"><GIcon name="receipt" size={20} />{t('gk.openReceipt')}</a>}
        {x.slips.map((s, i) => (
          <figure key={s.id} className="bk-slip"><figcaption>{x.slips.length > 1 ? t('gk.slipN', { n: i + 1 }) : t('gk.yourSlip')}</figcaption>
            {s.pdf ? <a className="bk-pdf" href={`${base}/slips/${s.id}/file`} target="_blank" rel="noreferrer"><GIcon name="doc" size={34} /><span>{t('gk.openPdf')}</span></a>
              : <a href={`${base}/slips/${s.id}/file`} target="_blank" rel="noreferrer" aria-label={t('gk.openSlip')}><img src={`${base}/slips/${s.id}/file`} alt={t('gk.yourSlip')} /></a>}
          </figure>))}
      </div>
    </Dialog>
  );
}

/** Each room's rate a night, its discount, the taxes and the total. */
function PriceTable({ pr, rooms }: { pr: Extract<Pricing, { billedTo: 'GUEST' }>; rooms: Room[] }) {
  const { t, locale } = useT(); const own = useOwn(); const short = (d: string) => shortDate(d, locale); const several = pr.rooms.length > 1; const live = rooms.filter((r) => !['CANCELLED', 'NO_SHOW'].includes(r.status));
  return (
    <details className="bk-breakdown bk-more-of" open={!several}><summary><h3>{t('gk.breakdown')}</h3><GIcon name="right" size={18} /></summary>
      <table className="bill"><caption className="sr-only">{t('gk.breakdown')}</caption>
        <tbody>
          {pr.rooms.map((r, i) => (
            <Fragment key={i}>
              <tr className="room"><th colSpan={2} scope="colgroup"><strong>{several && <>{t('gk.roomN', { n: i + 1 })}: </>}{live[i] && <bdi>{own(live[i]!.roomType.name)}</bdi>}</strong>{(r.ratePlan || r.mealPlan) && <small>{[r.ratePlan && own(r.ratePlan), r.mealPlan ? t(`gp.meal.${r.mealPlan}` as Key) : null].filter(Boolean).join(comma(locale))}</small>}</th></tr>
              {r.periods.map((p) => <tr key={p.from}><th scope="row">{short(p.from)} – {short(p.to)}: {t(p.nights === 1 ? 'gk.nightAt' : 'gk.nightsAt', { n: p.nights, rate: money(p.rate) })}</th><td className="num"><M a={p.amount} /></td></tr>)}
              {r.discount && <tr><th scope="row">{t('gp.discount')}</th><td className="num"><M a={neg(r.discount)} /></td></tr>}
              {several && (r.periods.length > 1 || r.discount) && <tr className="sub"><th scope="row">{t('gk.roomTotal', { n: i + 1 })}</th><td className="num"><M a={r.total} /></td></tr>}
            </Fragment>))}
          <tr className="line"><th scope="row">{t('gp.roomCharges')}</th><td className="num"><M a={pr.roomTotal} /></td></tr>
          {pr.extras?.length ? <tr className="room"><th colSpan={2} scope="colgroup"><strong>{t('xs.title')}</strong></th></tr> : null}
          {pr.extras?.map((x, i) => <tr key={`x${i}`}><th scope="row"><bdi>{own(x.name)}</bdi>{x.quantity > 1 ? ` × ${x.quantity}` : ''} · {short(x.on)}{x.time ? ` ${x.time}` : ''}{x.transfer?.flight ? <> · <bdi dir="ltr">{x.transfer.flight}</bdi></> : null}</th><td className="num"><M a={x.amount} /></td></tr>)}
          {pr.taxes.map((x) => <tr key={`${x.name}${x.ratePercent}`} className="tax"><th scope="row">{x.name.includes(`${x.ratePercent}%`) ? own(x.name) : `${own(x.name)} ${x.ratePercent}%`}</th><td className="num"><M a={x.amount} /></td></tr>)}
          {pr.other && <tr><th scope="row">{t('gp.other')}</th><td className="num"><M a={pr.other} /></td></tr>}
        </tbody>
        <tfoot><tr><th scope="row">{pr.taxes.length ? t('gp.totalIncTax') : t('gp.total')}</th><td className="num"><M a={pr.other ? { ...pr.total, amount: ((minor(pr.total) + minor(pr.other)) / 100).toFixed(2) } : pr.total} /></td></tr></tfoot>
      </table>
      {pr.inCurrency && <p className="small fxline"><span dir="ltr">{t('fx.about', { amount: money({ amount: pr.inCurrency.total, currency: pr.inCurrency.currency }) })}</span> <span className="muted">{t('fx.at', { rate: pr.inCurrency.rate, base: pr.inCurrency.base, cur: pr.inCurrency.currency, date: shortDate(pr.inCurrency.date, locale) })}. {t('fx.billNote', { base: pr.inCurrency.base, cur: pr.inCurrency.currency })}</span></p>}
      <p className="muted small">{pr.taxes.length ? t('gp.priceNote') : t('gp.priceNoteNoTax')}</p>
    </details>
  );
}
