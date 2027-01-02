import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useLive } from '../state.js';
import { Chip, ErrorLine } from '../ui/kit.js';
import { ChequeLine, ChequeSteps, ReceiptFiles, type Cheque } from '../desk/CompanyPayments.js';
import { SlipLinks } from '../desk/Documents.js';
import { Link } from '../shell/router.js';
import { AccountName, accountText } from '../ui/AccountName.js';
import { Waiting } from '../ui/Waiting.js';

interface Amount { amount: string; currency: string }
interface Account { id: string; kind: string; name: string; bankName: string | null; accountTitle: string | null; last4: string | null; ownerType: string; ownerName: string | null; flagged: boolean }
interface Item {
  id: string; source: 'GUEST' | 'COMPANY'; kind: 'PAYMENT' | 'DEPOSIT' | 'REFUND' | 'RECEIPT'; method: string; amount: Amount; date: string; reference: string | null; counterparty: string | null; senderBank: string | null; note: string | null; guestAccount?: { name: string; bankName: string | null; last4: string | null } | null;
  branch: { id: string; code: string; name: string } | null; guest: string | null; company: string | null; confirmationNo: string | null; folioNo: string | null; withheld: Amount | null; slipCount: number; enteredBy: string | null; mine: boolean; paidInByMe?: boolean; sameRef?: string[]; cheque?: Cheque | null;
}
interface Sums { count: number; in: Amount; inCount: number; out: Amount; outCount: number }
/** `inHand`: cheques the hotel still holds, which are on no bank statement yet. */
interface Bank extends Sums { key: string; currency: string; inHand?: boolean; account: Account | null; items: Item[] }
interface Data { totals: Array<Sums & { currency: string }>; count: number; banks: Bank[] }

const bankName = (b: Bank, none: string) => (b.account ? b.account.bankName ?? b.account.name : none);
/** The bank and its last four digits as one unit, so right-to-left Urdu does not put the digits before the name. */
const label = (b: Bank, none: string) => <bdi>{bankName(b, none)}{b.account?.last4 ? ` ••••${b.account.last4}` : ''}</bdi>;
const noneKey = (b: Bank): Key => (b.inHand ? 'chq.inHandTitle' : 'tv.noAccount');
/** What tells two accounts at the same bank apart: the account's own name without the bank's, and the title it is held in. */
const detail = (a: Account) => {
  const rest = a.bankName && a.name.startsWith(a.bankName) ? a.name.slice(a.bankName.length).replace(/^\s*[—–-]\s*/, '') : a.name === a.bankName ? '' : a.name;
  return [rest, a.accountTitle && !rest.includes(a.accountTitle) ? a.accountTitle : null].filter(Boolean).join(' · ');
};

/** Finance → Transfers to approve: every branch's transfers, bank by bank, to tick off against each bank's statement. */
export function Transfers() {
  const { t } = useT();
  return (
    <section className="stack">
      <h2>{t('tv.title')}</h2>
      <p className="muted">{t('tv.help')}</p>
      <TransferList />
    </section>
  );
}

/**
 * The transfers waiting to be checked, under the hotel account each was paid into (bank, last four digits), with what is still to approve.
 * With `propertyId` (the cashier screen) it shows that branch only, and nothing at all when there is nothing to check.
 */
export function TransferList({ propertyId, title, allBranches }: { propertyId?: string; title?: string; allBranches?: boolean }) {
  const { t } = useT();
  const live = useLive<Data>(`/v1/bank-transfers/pending${propertyId ? `?propertyId=${propertyId}` : ''}`, 30_000);
  const [pick, setPick] = useState<string | null>(null);
  const d = live.data;
  if (!d) return propertyId ? null : <Waiting on={live} />;
  if (propertyId && d.count === 0) return null;
  const chosen = d.banks.find((b) => b.key === pick) ?? null;
  const shown = chosen ? [chosen] : d.banks;
  const outs = d.totals.some((x) => x.outCount > 0);
  const inHand = d.banks.filter((b) => b.inHand).reduce((a, b) => a + b.count, 0);
  return (
    <div className="stack tv">
      {title && <div className="row between"><h3>{title}</h3>{allBranches && <Link to="/finance?tab=transfers" className="small">{t('tv.allBranches')}</Link>}</div>}
      {d.count === 0 ? <p className="okbox">{t('tv.none')}</p> : (<>
        <div className="card stack tv-summary" aria-live="polite">
          <div className="row between"><strong>{t('tv.waiting')}</strong><span className="big" dir="ltr">{d.totals.map((x) => money(x.in)).join(' + ')}</span></div>
          <span className="muted small">{[t('tv.counts', { n: d.totals.reduce((a, x) => a + x.inCount, 0) - inHand }), inHand ? t('chq.nInHand', { n: inHand }) : null].filter(Boolean).join(' · ')}{d.totals.some((x) => x.outCount) ? ` · ${t('tv.outTotal', { amount: d.totals.filter((x) => x.outCount).map((x) => money(x.out)).join(' + '), n: d.totals.reduce((a, x) => a + x.outCount, 0) })}` : ''}</span>
          <div className="tablewrap"><table className="nighttable small tv-banks">
            <thead><tr><th scope="col">{t('tv.bank')}</th><th scope="col" className="num">{t('tv.toCheck')}</th><th scope="col" className="num">{t('tv.in')}</th>{outs && <th scope="col" className="num">{t('tv.out')}</th>}</tr></thead>
            <tbody>{d.banks.map((b) => (
              <tr key={b.key} className={pick === b.key ? 'on' : undefined}>
                <th scope="row"><button className="link tv-pick" onClick={() => setPick(pick === b.key ? null : b.key)}>{label(b, t(noneKey(b)))}</button>{b.account && detail(b.account) ? <span className="muted tv-detail"> · {detail(b.account)}</span> : null}</th>
                <td className="num">{b.count}</td><td className="num" dir="ltr">{b.inCount ? money(b.in) : '—'}</td>{outs && <td className="num" dir="ltr">{b.outCount ? money(b.out) : '—'}</td>}
              </tr>))}</tbody>
            {d.banks.length > 1 && <tfoot>{d.totals.map((x) => <tr key={x.currency}><th scope="row">{t('tv.allBanks')}</th><td className="num">{x.count}</td><td className="num" dir="ltr">{money(x.in)}</td>{outs && <td className="num" dir="ltr">{x.outCount ? money(x.out) : '—'}</td>}</tr>)}</tfoot>}
          </table></div>
        </div>
        {d.banks.length > 1 && (
          <div className="chips" role="group" aria-label={t('tv.pick')}>
            <Chip active={!chosen} onClick={() => setPick(null)}>{t('tv.allBanks')} ({d.count})</Chip>
            {d.banks.map((b) => <Chip key={b.key} active={chosen?.key === b.key} onClick={() => setPick(b.key)}>{label(b, t(noneKey(b)))} ({b.count})</Chip>)}
          </div>)}
        {shown.map((b) => <BankCard key={b.key} b={b} onDone={live.reload} />)}
      </>)}
    </div>
  );
}

function BankCard({ b, onDone }: { b: Bank; onDone: () => void }) {
  const { t } = useT();
  const a = b.account;
  return (
    <section className="card stack tv-bank" aria-label={`${bankName(b, t(noneKey(b)))}${a?.last4 ? ` ${a.last4}` : ''}`}>
      <div className="row between">
        <div className="stack tv-head">
          <strong className="tv-name">{label(b, t(noneKey(b)))}</strong>
          {a && detail(a) ? <span className="muted small">{detail(a)}</span> : null}
        </div>
        <div className="tv-sum"><strong dir="ltr">{money(b.in)}</strong><span className="muted small">{t('tv.nToCheck', { n: b.count })}{b.outCount ? ` · ${t('tv.outTotal', { amount: money(b.out), n: b.outCount })}` : ''}</span></div>
      </div>
      {a?.flagged && <p className="warnbox small">{t('fin.heldBy', { n: a.ownerName ?? '' })}</p>}
      {!a && <p className="muted small">{t(b.inHand ? 'chq.inHandHelp' : 'tv.noAccountHelp')}</p>}
      {a && !a.last4 && <p className="muted small">{t('tv.noDigits')}</p>}
      <ul className="plain tv-items">{b.items.map((x) => <Row key={x.id} x={x} account={a} onDone={onDone} />)}</ul>
    </section>
  );
}

function Row({ x, account, onDone }: { x: Item; account: Account | null; onDone: () => void }) {
  const { t, locale } = useT(); const a = useAction();
  const [rejecting, setRejecting] = useState(false); const [note, setNote] = useState(''); const [dup, setDup] = useState(false);
  const out = x.kind === 'REFUND';
  const decide = async (approve: boolean) => {
    const url = x.source === 'COMPANY' ? `/v1/ar/receipts/${x.id}/verify` : `/v1/properties/${x.branch!.id}/payments/${x.id}/verify`;
    if (await a.run(() => api('POST', url, { approve, ...(note.trim() ? { note: note.trim() } : {}), ...(!approve && dup ? { duplicate: true } : {}) }))) onDone();
  };
  const kind = x.kind === 'RECEIPT' ? t('tv.company') : t(`pay.k.${x.kind}` as Key);
  const method = x.source === 'COMPANY' ? t(`ar.m.${x.method}` as Key) : t(`pay.m.${x.method}` as Key);
  return (
    <li className={`tv-item${out ? ' out' : ''}`}>
      <div className="tv-line">
        <span className="tv-date">{shortDate(x.date, locale)}</span>
        <span className="tv-who">
          <strong>{x.counterparty ? t(out ? 'tv.to' : 'tv.from', { n: x.counterparty }) : x.company ?? x.guest ?? '—'}</strong>
          {x.senderBank ? <span className="muted"> · {t('tv.senderBank', { n: x.senderBank })}</span> : null}
          <span className="muted small tv-ref">{t('tv.ref')} <span dir="ltr">{x.reference ?? '—'}</span></span>
        </span>
        <strong className="tv-amt" dir="ltr">{out ? '− ' : ''}{money(x.amount)}</strong>
      </div>
      <span className="muted small">
        {kind} · {method} · {x.source === 'COMPANY' ? x.company : [x.guest, x.confirmationNo ?? x.folioNo].filter(Boolean).join(' · ')}{x.branch ? ` · ${x.branch.name}` : ''}
        {x.withheld ? ` · ${t('ar.withheldAmount', { amount: money(x.withheld) })}` : ''}{x.enteredBy ? ` · ${t('tv.enteredBy', { n: x.enteredBy })}` : ''}
      </span>
      {x.cheque && <ChequeLine c={x.cheque} />}
      {/* the hotel account the desk recorded: the one whose statement must show this money, not the guest's own bank on the slip */}
      {x.cheque?.stage !== 'IN_HAND' && <span className="small tv-into">{t(out ? 'tv.paidFrom' : 'pay.paidInto')}: {account ? <AccountName a={{ ...account, title: account.accountTitle }} /> : <strong>{t('tv.noAccount')}</strong>}</span>}
      {x.guestAccount && <p className="warnbox small" role="note">{t('tv.guestSaid', { n: accountText(x.guestAccount) })}</p>}
      {x.note && <span className="small">{x.note}</span>}
      {x.sameRef?.length ? <p className="warnbox small" role="note">{t('tv.sameRef', { n: x.sameRef.join(', ') })}</p> : null}
      {x.source === 'COMPANY' && <ReceiptFiles id={x.id} count={x.slipCount} />}
      {x.cheque ? <ChequeSteps id={x.id} method={x.method} cheque={x.cheque} accountId={account?.id ?? null} mine={x.mine} paidInByMe={x.paidInByMe} onDone={onDone} /> : <div className="row">
        {x.source === 'GUEST' && <SlipLinks paymentId={x.id} count={x.slipCount} propertyId={x.branch?.id} />}
        {x.mine ? <span className="muted small">{t('tv.yours')}</span> : !rejecting ? (<>
          <button className="primary" disabled={a.busy} onClick={() => decide(true)}>{out ? t('tv.approveOut') : t('tv.approve')}</button>
          <button disabled={a.busy} onClick={() => setRejecting(true)}>{t('cash.reject')}</button>
        </>) : (<>
          <input className="tv-note" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('tv.why')} aria-label={t('tv.why')} />
          <button className="danger" disabled={a.busy || (!dup && note.trim().length < 3)} onClick={() => decide(false)}>{t('tv.rejectNow')}</button>
          <button disabled={a.busy} onClick={() => { setRejecting(false); setNote(''); setDup(false); }}>{t('common.cancel')}</button>
        </>)}
      </div>}
      {rejecting && x.source === 'GUEST' && !out && <label className="check"><input type="checkbox" checked={dup} onChange={(e) => setDup(e.target.checked)} /> <span>{t('tv.duplicate')}</span></label>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </li>
  );
}
