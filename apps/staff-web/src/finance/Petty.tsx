import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useRoute, useSetQuery } from '../shell/router.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import type { CashAccount } from './Books.js';
import { FinFiles } from './Finance.js';
import { HeadPicker, LedgerFacts, headDefault, headName, postsOn, type Ledger, type LedgerInfo } from './LedgerHead.js';

interface Amount { amount: string; currency: string }
interface Fund {
  branchId: string; branch: string; businessDate: string; setUp: boolean; issueAmount?: Amount; refillPct?: number; keeper?: string | null; opening?: { date: string; amount: Amount };
  balance?: Amount; spentSinceSummary?: Amount; usedPct?: number; due?: boolean; openEntries?: number; withoutBills?: number; waiting?: { id: string; number: string } | null;
  toApply?: Array<{ id: string; number: string; approvedAt: string }>; requested?: Array<{ id: string; amount: Amount; after: string | null; requestedAt: string; mine: boolean }>; firstIssueDue?: boolean;
}
interface Claim {
  id: string; number: string; branchId: string; branch: string; status: 'SUBMITTED' | 'RETURNED' | 'APPROVED'; spent: Amount; count: number; from: string; to: string; balanceWhenSent: Amount; note: string | null;
  submittedBy: string | null; submittedAt: string; mine: boolean; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null; nextIssue: { status: string; amount: Amount; issuedAt: string | null } | null;
}
interface Bill { id: string; name: string; contentType: string }
interface Entry {
  id: string; number: string; date: string; kind: 'EXPENSE' | 'RECEIPT' | 'TRANSFER'; issue: boolean; issueId: string | null; party: string; category: string | null; purpose: string; reference: string | null; noBillReason: string | null;
  in: Amount | null; out: Amount | null; files: number; by: string | null; voided: { at: string; reason: string } | null; claim: { id: string; number: string; status: string } | null;
}
interface Line extends Entry { balance: Amount | null; bills: Bill[]; ledger?: LedgerInfo | null }
interface Cat { category: string | null; amount: Amount }
interface Book { fund: Fund; from: string; to: string; startsOn: string; currency: string; opening: Amount; issued: Amount; otherReceipts: Amount; paid: Amount; closing: Amount; lines: Line[]; categories: Cat[]; claims: Claim[] }
interface ClaimFull extends Claim { issueAmount: Amount; refillPct: number; usedPct: number; entries: Array<Entry & { files: Bill[] }>; categories: Cat[] }
interface Bank { id: string; kind: string; label: string; closed: boolean }

const firstOfMonth = (d: string) => `${d.slice(0, 8)}01`;
const amountRe = /^\d{1,13}(\.\d{1,2})?$/;
const clean = (v: string) => v.replace(/[^\d.]/g, '');
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
const CATS = ['Repairs', 'Cleaning supplies', 'Kitchen', 'Laundry', 'Fuel', 'Transport', 'Stationery', 'Guest supplies', 'Utilities', 'Staff meals', 'Postage & courier', 'Miscellaneous'];
const fileUrl = (entry: string, f: string) => `/v1/petty/entries/${entry}/files/${f}`;
const Fact = ({ k, children }: { k: string; children: ReactNode }) => <div><dt>{k}</dt><dd>{children}</dd></div>;

/** Finance → Petty Cash: the branch's fund, its expenses with their bills, the summary at 80%, and the approvals waiting on the CEO. */
export function PettyCash() { return <PettyScreen report={false} />; }
/** Reports → Petty Cash Report: the same book, every line with its bills and the balance after it, ready to print. */
export function PettyReport() { return <PettyScreen report />; }

function PettyScreen({ report }: { report: boolean }) {
  const { t } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction();
  const route = useRoute(); const setQuery = useSetQuery();
  const bd = property!.businessDate;
  const [ov, setOv] = useState<{ funds: Fund[]; waiting: Claim[]; ledger: Ledger | null } | null>(null);
  const [sel, setSel] = useState('');
  const [from, setFrom] = useState(firstOfMonth(bd)); const [to, setTo] = useState(bd);
  const [book, setBook] = useState<Book | null>(null);
  const [sheet, setSheet] = useState<null | 'EXPENSE' | 'RECEIPT' | 'fund' | 'submit' | { pay: string | null; amount: Amount | null } | Line>(null);
  const claimId = route.query.get('claim');
  const keep = can('pettycash.keep'); const record = can('books.record'); const approve = can('pettycash.approve');

  const loadOv = () => run(() => api<{ funds: Fund[]; waiting: Claim[]; ledger: Ledger | null }>('GET', '/v1/petty')).then((r) => {
    if (!r) return; setOv(r);
    setSel((cur) => cur || (r.funds.find((f) => f.branchId === property?.id) ?? r.funds.find((f) => f.setUp) ?? r.funds[0])?.branchId || '');
  });
  useEffect(() => { void loadOv(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const fund = ov?.funds.find((f) => f.branchId === sel);
  const load = async () => {
    if (!sel || !fund?.setUp || to < from) { setBook(null); return; }
    setBook(null); const r = await run(() => api<Book>('GET', `/v1/petty/funds/${sel}?from=${from}&to=${to}`)); if (r) setBook(r);
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [sel, from, to, fund?.setUp]);
  const done = () => { setSheet(null); void loadOv(); void load(); };
  const closeClaim = () => setQuery({ claim: null });

  if (!ov) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  const f = book && fund ? { ...fund, ...book.fund } : fund;
  const toReview = ov.waiting.filter((c) => !c.mine);
  const returned = book?.claims.find((c) => c.status === 'RETURNED' && book.claims[0]?.id === c.id);
  const title = report ? t('pc.report') : t('pc.title');

  const download = () => {
    if (!book) return;
    const head = [t('bk.date'), t('bk.no'), t('bk.party'), t('bk.category'), t('bk.purpose'), t('pc.bills'), t('pc.summaryCol'), t('bk.in'), t('bk.out'), t('bk.balance')];
    const rows = book.lines.map((l) => [l.date, l.number, l.party, l.issue ? t('pc.issue') : l.category ?? '', l.purpose + (l.voided ? ` (${t('bk.voided')}: ${l.voided.reason})` : ''), l.bills.map((b) => b.name).join('; ') || l.noBillReason || '', l.claim?.number ?? '', l.in?.amount ?? '', l.out?.amount ?? '', l.balance?.amount ?? '']);
    const text = [[`${t('pc.report')} — ${book.fund.branch}`], head, [book.from, '', t('bk.opening'), '', '', '', '', '', '', book.opening.amount], ...rows, ['', '', t('bk.total'), '', '', '', '', String(Number(book.issued.amount) + Number(book.otherReceipts.amount)), book.paid.amount, book.closing.amount]]
      .map((r) => r.map(csvCell).join(',')).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv' })); a.download = `petty-cash-${book.fund.branch.replace(/[^\w]+/g, '-')}-${from}-${to}.csv`; a.click(); URL.revokeObjectURL(a.href);
  };

  return (
    <section className="stack books">
      <div className="row between wrap"><h2>{title}</h2>
        {!report && f?.setUp && <div className="row wrap no-print">
          {keep && <button className="primary" onClick={() => setSheet('EXPENSE')}>{t('bk.addExpense')}</button>}
          {keep && <button onClick={() => setSheet('RECEIPT')}>{t('pc.addReceipt')}</button>}
        </div>}
      </div>
      <p className="muted no-print">{report ? t('pc.reportHelp') : t('pc.help')}</p>

      {!report && toReview.length > 0 && (
        <div className="card inner stack no-print">
          <h3>{approve ? t('pc.toApprove') : t('pc.waitingAll')}</h3>
          <ul className="plain">{toReview.map((c) => (
            <li key={c.id}><button className="link" onClick={() => setQuery({ claim: c.id })}><strong>{c.number}</strong> · {c.branch} · <span dir="ltr">{money(c.spent)}</span></button>
              <span className="muted small"> · {t('pc.sentBy', { who: c.submittedBy ?? '', d: c.submittedAt.slice(0, 10) })}</span></li>))}</ul>
        </div>)}

      <div className="grid2 no-print">
        <label>{t('bk.branch')}<select value={sel} onChange={(e) => setSel(e.target.value)}>{ov.funds.map((x) => <option key={x.branchId} value={x.branchId}>{x.branch}{x.setUp ? '' : ` — ${t('pc.notSetUp')}`}</option>)}</select></label>
        <div className="grid2"><label>{t('bk.from')}<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} dir="ltr" /></label><label>{t('bk.to')}<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} dir="ltr" /></label></div>
      </div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {fund && !fund.setUp && <p className="warnbox">{t('pc.noFund')} {record && <button className="link" onClick={() => setSheet('fund')}>{t('pc.setUp')}</button>}</p>}

      {f?.setUp && !book && <Spinner />}
      {f?.setUp && book && (<>
        <div className="print-title"><h3>{t('pc.report')} — <bdi>{f.branch}</bdi></h3><p className="muted"><span dir="ltr">{book.from}</span> – <span dir="ltr">{book.to}</span>{f.keeper ? ` · ${t('pc.keeper')}: ${f.keeper}` : ''}</p></div>
        {!report && (
          <div className="card inner stack no-print" aria-label={t('pc.fund')}>
            <div className="row between wrap"><strong>{t('pc.inHand')}: <span dir="ltr">{money(f.balance!)}</span></strong>
              <span className="muted small">{t('pc.issueEach', { a: money(f.issueAmount!), p: f.refillPct! })}{f.keeper ? ` · ${t('pc.keeper')}: ${f.keeper}` : ''} {record && <button className="link" onClick={() => setSheet('fund')}>{t('pc.change')}</button>}</span></div>
            <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, f.usedPct!)} aria-label={t('pc.used', { p: f.usedPct!, a: money(f.spentSinceSummary!) })}>
              <span style={{ width: `${Math.min(100, f.usedPct!)}%` }} className={f.due ? 'due' : undefined} /><i style={{ insetInlineStart: `${f.refillPct}%` }} />
            </div>
            <p className="small">{t('pc.used', { p: f.usedPct!, a: money(f.spentSinceSummary!) })}</p>
            {f.firstIssueDue && <p className="warnbox">{t('pc.firstIssue', { a: money(f.issueAmount!) })} {record && <button className="link" onClick={() => setSheet({ pay: null, amount: f.issueAmount! })}>{t('pc.recordIssue')}</button>}</p>}
            {returned && !f.waiting && <p className="warnbox" role="alert">{t('pc.returned', { n: returned.number, why: returned.decisionNote ?? '' })}</p>}
            {f.waiting && <p className="okbox">{t('pc.waiting', { n: f.waiting.number })} <button className="link" onClick={() => setQuery({ claim: f.waiting!.id })}>{t('pc.open')}</button></p>}
            {!f.waiting && f.due && <p className="warnbox">{t('pc.due', { p: f.usedPct! })} {keep && <button className="link" onClick={() => setSheet('submit')}>{t('pc.send')}</button>}</p>}
            {!f.waiting && !f.due && f.openEntries! > 0 && <p className="muted small">{t('pc.notYet', { p: f.refillPct! })}</p>}
            {f.toApply!.map((c) => <p key={c.id} className="okbox">{t('pc.approvedApply', { n: c.number, a: money(f.issueAmount!) })} {keep && <ApplyButton id={c.id} onDone={done} />}</p>)}
            {f.requested!.map((r) => <p key={r.id} className="okbox">{t('pc.requested', { a: money(r.amount), d: r.requestedAt.slice(0, 10) })} {record && !r.mine && <button className="link" onClick={() => setSheet({ pay: r.id, amount: r.amount })}>{t('pc.recordIssue')}</button>}</p>)}
          </div>)}

        <div className="kpis" role="group" aria-label={t('bk.summary')}>
          <div className="kpi static"><strong dir="ltr">{money(book.opening)}</strong><span>{t('bk.opening')}</span></div>
          <div className="kpi static"><strong dir="ltr">{money(book.issued)}</strong><span>{t('pc.issued')}</span></div>
          <div className="kpi static"><strong dir="ltr">{money(book.paid)}</strong><span>{t('pc.paid')}</span></div>
          <div className="kpi static"><strong dir="ltr">{money(book.closing)}</strong><span>{t('bk.closing')}</span></div>
        </div>
        {Number(book.otherReceipts.amount) > 0 && <p className="muted small">{t('pc.otherIn', { a: money(book.otherReceipts) })}</p>}

        <div className="tablewrap"><table className="nighttable small books-table">
          <thead><tr><th scope="col">{t('bk.date')}</th><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.party')}</th><th scope="col">{t('bk.details')}</th><th scope="col">{t('pc.bills')}</th><th scope="col" className="num">{t('bk.in')}</th><th scope="col" className="num">{t('bk.out')}</th><th scope="col" className="num">{t('bk.balance')}</th></tr></thead>
          <tbody>
            <tr className="books-open"><td dir="ltr" className="nowrap">{book.startsOn > book.from ? book.startsOn : book.from}</td><td /><th scope="row" colSpan={5}>{t('bk.opening')}</th><td className="num" dir="ltr"><strong>{money(book.opening)}</strong></td></tr>
            {book.lines.length === 0 && <tr><td colSpan={8} className="muted">{t('bk.none')}</td></tr>}
            {book.lines.map((l) => (
              <tr key={l.id} className={l.voided ? 'books-void' : undefined}>
                <td dir="ltr" className="nowrap">{l.date}</td>
                <td dir="ltr" className="nowrap">{report ? l.number : <button className="link" onClick={() => setSheet(l)}>{l.number}</button>}</td>
                <td><bdi>{l.party}</bdi></td>
                <td>{[l.issue ? t('pc.issue') : l.category, l.purpose].filter(Boolean).join(' · ')}{l.claim && <span className="muted"> · {l.claim.number}</span>}{l.voided && <span className="badge urgent"> {t('bk.voided')}: {l.voided.reason}</span>}</td>
                <td>{l.bills.length > 0 ? l.bills.map((b) => <a key={b.id} href={fileUrl(l.id, b.id)} target="_blank" rel="noreferrer" className="nowrap">📎 {b.name} </a>) : l.noBillReason ? <span className="muted">{t('pc.noBill')}: {l.noBillReason}</span> : l.kind === 'EXPENSE' && !l.voided ? <span className="badge urgent">{t('pc.billMissing')}</span> : ''}</td>
                <td className="num" dir="ltr">{l.in ? money(l.in) : ''}</td>
                <td className="num" dir="ltr">{l.out ? money(l.out) : ''}</td>
                <td className="num" dir="ltr">{l.balance ? money(l.balance) : ''}</td>
              </tr>))}
          </tbody>
          <tfoot><tr><th scope="row" colSpan={5}>{t('bk.total')}</th><td className="num" dir="ltr">{money({ amount: (Number(book.issued.amount) + Number(book.otherReceipts.amount)).toFixed(2), currency: book.currency })}</td><td className="num" dir="ltr">{money(book.paid)}</td><td className="num" dir="ltr">{money(book.closing)}</td></tr></tfoot>
        </table></div>

        {book.categories.length > 0 && (
          <div className="card inner"><h3>{t('pc.byCategory')}</h3>
            <table className="nighttable small books-table"><tbody>{book.categories.map((c) => <tr key={c.category ?? '-'}><th scope="row">{c.category ?? t('pc.uncategorised')}</th><td className="num" dir="ltr">{money(c.amount)}</td></tr>)}</tbody></table>
          </div>)}

        {book.claims.length > 0 && (
          <div className="card inner"><h3>{t('pc.summaries')}</h3>
            <div className="tablewrap"><table className="nighttable small books-table">
              <thead><tr><th scope="col">{t('bk.no')}</th><th scope="col">{t('pc.period')}</th><th scope="col" className="num">{t('pc.spent')}</th><th scope="col">{t('pc.status')}</th><th scope="col">{t('pc.decision')}</th></tr></thead>
              <tbody>{book.claims.map((c) => (
                <tr key={c.id}><td className="nowrap">{report ? c.number : <button className="link" onClick={() => setQuery({ claim: c.id })}>{c.number}</button>}</td><td dir="ltr" className="nowrap">{c.from} – {c.to}</td><td className="num" dir="ltr">{money(c.spent)}</td>
                  <td><span className={`badge${c.status === 'RETURNED' ? ' urgent' : ''}`}>{t(`pc.st.${c.status}` as Key)}</span>{c.nextIssue && <span className="muted small"> · {c.nextIssue.status === 'ISSUED' ? t('pc.nextIssued', { a: money(c.nextIssue.amount) }) : t('pc.nextAsked')}</span>}</td>
                  <td className="small">{c.decidedBy ? `${c.decidedBy}${c.decisionNote ? `: ${c.decisionNote}` : ''}` : ''}</td></tr>))}</tbody>
            </table></div>
          </div>)}
        <div className="row wrap no-print"><button onClick={() => window.print()}>{t('bk.print')}</button><button onClick={download}>{t('fin.download')}</button></div>
      </>)}

      {(sheet === 'EXPENSE' || sheet === 'RECEIPT') && f && <EntrySheet kind={sheet} fund={f} bd={bd} ledger={ov?.ledger ?? null} onClose={() => setSheet(null)} onDone={done} />}
      {sheet === 'fund' && fund && <FundSheet fund={fund} bd={bd} onClose={() => setSheet(null)} onDone={done} />}
      {sheet === 'submit' && f && <SubmitSheet fund={f} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && typeof sheet === 'object' && 'pay' in sheet && f && <IssueSheet fund={f} issueId={sheet.pay} amount={sheet.amount} bd={bd} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && typeof sheet === 'object' && 'number' in sheet && <LineSheet line={sheet} keep={keep} record={record} ledger={ov?.ledger ?? null} canSeeVouchers={can('finance.view')} onClose={() => setSheet(null)} onDone={done} />}
      {claimId && <ClaimSheet id={claimId} onClose={closeClaim} onDone={() => { closeClaim(); void loadOv(); void load(); }} />}
    </section>
  );
}

function ApplyButton({ id, onDone }: { id: string; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  return <><button className="link" disabled={busy} onClick={async () => { if (await run(() => api('POST', `/v1/petty/claims/${id}/apply`))) onDone(); }}>{t('pc.apply')}</button><ErrorLine code={problem?.code} detail={problem?.detail} /></>;
}

function EntrySheet({ kind, fund, bd, ledger, onClose, onDone }: { kind: 'EXPENSE' | 'RECEIPT'; fund: Fund; bd: string; ledger: Ledger | null; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run, setProblem } = useAction();
  const [f, setF] = useState({ date: bd, amount: '', party: '', category: '', purpose: '', reference: '', noBill: false, noBillReason: '' });
  const [files, setFiles] = useState<File[]>([]);
  const [head, setHead] = useState(ledger ? headDefault(ledger, kind) : '');
  const posts = postsOn(ledger, f.date);
  const valid = amountRe.test(f.amount) && Number(f.amount) > 0 && f.party.trim().length >= 2 && f.purpose.trim().length >= 3 && (!f.noBill || f.noBillReason.trim().length >= 3);
  const save = async () => {
    const r = await run(() => api<{ id: string; number: string }>('POST', '/v1/petty/entries', {
      branchId: fund.branchId, kind, date: f.date, amount: f.amount, party: f.party, purpose: f.purpose, reference: f.reference || undefined,
      ...(posts && head ? { ledgerAccountId: head, category: headName(ledger!, head)?.slice(0, 60) } : { category: f.category || undefined }), ...(kind === 'EXPENSE' && f.noBill ? { noBillReason: f.noBillReason } : {}),
    }));
    if (!r) return;
    for (const file of files) { const fd = new FormData(); fd.append('file', file); try { await api('POST', `/v1/petty/entries/${r.id}/files`, fd); } catch { setProblem({ code: 'BILL_NOT_SAVED', detail: t('bk.billFailed', { n: r.number }) }); return; } }
    onDone();
  };
  return (
    <Sheet title={kind === 'EXPENSE' ? t('bk.addExpense') : t('pc.addReceipt')} onClose={onClose} sticky>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid) void save(); }}>
        <p className="muted">{t('pc.title')} · {fund.branch} · {t('pc.inHand')} <span dir="ltr">{money(fund.balance!)}</span></p>
        <div className="grid2"><label>{t('bk.date')}<input type="date" value={f.date} max={bd} min={fund.opening?.date} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" required /></label>
          <label>{t('bk.amount')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" required placeholder="1500" /></label></div>
        <label>{kind === 'EXPENSE' ? t('bk.paidTo') : t('bk.receivedFrom')}<input value={f.party} onChange={(e) => setF({ ...f, party: e.target.value })} maxLength={120} required /></label>
        {posts ? <HeadPicker ledger={ledger!} kind={kind} value={head} onChange={setHead} /> : kind === 'EXPENSE' && <label>{t('bk.category')}<input list="pc-cats" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} maxLength={60} /><datalist id="pc-cats">{CATS.map((c) => <option key={c} value={c} />)}</datalist></label>}
        <label>{t('bk.purpose')}<input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} maxLength={300} required placeholder={kind === 'EXPENSE' ? t('pc.purposeEg') : t('pc.receiptEg')} /></label>
        <label>{t('bk.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" placeholder={t('pc.billNoEg')} /></label>
        {!f.noBill && <label>{kind === 'EXPENSE' ? t('bk.bills') : t('bk.proof')}<input type="file" multiple accept="application/pdf,image/jpeg,image/png,image/webp" capture="environment" onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 10))} /></label>}
        {files.length > 0 && !f.noBill && <p className="muted small">{files.map((x) => x.name).join(', ')}</p>}
        {kind === 'EXPENSE' && <label className="check"><input type="checkbox" checked={f.noBill} onChange={(e) => setF({ ...f, noBill: e.target.checked })} /> {t('pc.noBillBox')}</label>}
        {kind === 'EXPENSE' && f.noBill && <label>{t('pc.noBillWhy')}<input value={f.noBillReason} onChange={(e) => setF({ ...f, noBillReason: e.target.value })} maxLength={200} placeholder={t('pc.noBillEg')} /></label>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function FundSheet({ fund, bd, onClose, onDone }: { fund: Fund; bd: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ issueAmount: fund.issueAmount?.amount.replace(/\.00$/, '') ?? '100000', refillPct: String(fund.refillPct ?? 80), keeper: fund.keeper ?? '', openingBalance: fund.opening?.amount.amount.replace(/\.00$/, '') ?? '0', openingDate: fund.opening?.date ?? firstOfMonth(bd) });
  const pct = Number(f.refillPct);
  const valid = amountRe.test(f.issueAmount) && Number(f.issueAmount) > 0 && Number.isInteger(pct) && pct >= 10 && pct <= 100 && amountRe.test(f.openingBalance);
  return (
    <Sheet title={fund.setUp ? t('pc.change') : t('pc.setUp')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (valid && (await run(() => api('PUT', `/v1/petty/funds/${fund.branchId}`, { issueAmount: f.issueAmount, refillPct: pct, keeper: f.keeper || undefined, openingBalance: f.openingBalance, openingDate: f.openingDate })))) onDone(); }}>
        <p><bdi>{fund.branch}</bdi></p>
        <p className="muted">{t('pc.fundHelp')}</p>
        <div className="grid2"><label>{t('pc.issueAmount')}<input inputMode="decimal" value={f.issueAmount} onChange={(e) => setF({ ...f, issueAmount: clean(e.target.value) })} dir="ltr" /></label>
          <label>{t('pc.refillAt')}<input inputMode="numeric" value={f.refillPct} onChange={(e) => setF({ ...f, refillPct: e.target.value.replace(/\D/g, '') })} dir="ltr" /></label></div>
        <label>{t('pc.keeper')}<input value={f.keeper} onChange={(e) => setF({ ...f, keeper: e.target.value })} maxLength={80} /></label>
        <div className="grid2"><label>{t('pc.inHandNow')}<input inputMode="decimal" value={f.openingBalance} onChange={(e) => setF({ ...f, openingBalance: clean(e.target.value) })} dir="ltr" /></label>
          <label>{t('bk.asOf')}<input type="date" value={f.openingDate} max={bd} onChange={(e) => setF({ ...f, openingDate: e.target.value })} dir="ltr" /></label></div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function SubmitSheet({ fund, onClose, onDone }: { fund: Fund; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [note, setNote] = useState('');
  return (
    <Sheet title={t('pc.send')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', '/v1/petty/claims', { branchId: fund.branchId, note: note || undefined }))) onDone(); }}>
        <dl className="summary">
          <Fact k={t('bk.branch')}>{fund.branch}</Fact>
          <Fact k={t('pc.entries')}>{fund.openEntries}</Fact>
          <Fact k={t('pc.spent')}><strong dir="ltr">{money(fund.spentSinceSummary!)}</strong> ({fund.usedPct}%)</Fact>
          <Fact k={t('pc.inHand')}><span dir="ltr">{money(fund.balance!)}</span></Fact>
        </dl>
        {fund.withoutBills! > 0 && <p className="warnbox">{t('pc.billsMissing', { n: fund.withoutBills! })}</p>}
        <p className="muted small">{t('pc.sendHelp')}</p>
        <label>{t('pc.note')}<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy}>{t('pc.send')}</button></div>
      </form>
    </Sheet>
  );
}

/** Finance pays the petty cash: the first issue, or the next one the branch applied for. From a bank account, the branch's own cash, cash from head office, or the cash somebody keeps. */
function IssueSheet({ fund, issueId, amount, bd, onClose, onDone }: { fund: Fund; issueId: string | null; amount: Amount | null; bd: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [setup, setSetup] = useState<{ banks: Bank[]; companyWide: boolean; cashAccounts: CashAccount[] } | null>(null);
  const [f, setF] = useState({ source: 'BANK' as 'BANK' | 'BRANCH_CASH' | 'HEAD_OFFICE_CASH' | 'CASH_ACCOUNT', accountId: '', cashAccountId: '', date: bd, amount: amount?.amount.replace(/\.00$/, '') ?? '', reference: '' });
  useEffect(() => { void run(() => api<{ banks: Bank[]; companyWide: boolean; cashAccounts: CashAccount[] }>('GET', '/v1/books')).then((s) => { if (s) { setSetup(s); setF((x) => ({ ...x, accountId: s.banks.find((b) => b.kind === 'BANK' && !b.closed)?.id ?? '' })); } }); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const valid = amountRe.test(f.amount) && Number(f.amount) > 0 && (f.source !== 'BANK' || f.accountId);
  return (
    <Sheet title={t('pc.recordIssue')} onClose={onClose} sticky>
      {!setup ? <Spinner /> : (
        <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (valid && (await run(() => api('POST', '/v1/petty/issues', { branchId: fund.branchId, ...(issueId ? { issueId } : {}), source: f.source, ...(f.source === 'BANK' ? { accountId: f.accountId } : f.source === 'CASH_ACCOUNT' ? { cashAccountId: f.cashAccountId } : {}), date: f.date, amount: f.amount, reference: f.reference || undefined })))) onDone(); }}>
          <p><bdi>{t('pc.title')} · {fund.branch}</bdi></p>
          <fieldset className="stack"><legend>{t('pc.paidFrom')}</legend>
            <label className="check"><input type="radio" name="src" checked={f.source === 'BANK'} onChange={() => setF({ ...f, source: 'BANK' })} /> {t('pc.src.BANK')}</label>
            <label className="check"><input type="radio" name="src" checked={f.source === 'BRANCH_CASH'} onChange={() => setF({ ...f, source: 'BRANCH_CASH' })} /> {t('pc.src.BRANCH_CASH', { b: fund.branch })}</label>
            {setup.companyWide && <label className="check"><input type="radio" name="src" checked={f.source === 'HEAD_OFFICE_CASH'} onChange={() => setF({ ...f, source: 'HEAD_OFFICE_CASH' })} /> {t('pc.src.HEAD_OFFICE_CASH')}</label>}
            {setup.cashAccounts.filter((a) => !a.closed).map((a) => <label key={a.id} className="check"><input type="radio" name="src" checked={f.source === 'CASH_ACCOUNT' && f.cashAccountId === a.id} onChange={() => setF({ ...f, source: 'CASH_ACCOUNT', cashAccountId: a.id })} /> <bdi>{t('pc.src.CASH_ACCOUNT', { n: a.name })}</bdi></label>)}
          </fieldset>
          {f.source === 'BANK' && <label>{t('bk.account')}<select value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}>{setup.banks.filter((b) => !b.closed).map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</select></label>}
          <p className="muted small">{f.source === 'BANK' ? t('pc.srcHelpBank') : f.source === 'BRANCH_CASH' ? t('pc.srcHelpCash') : f.source === 'CASH_ACCOUNT' ? t('pc.srcHelpKept') : t('pc.srcHelpHo')}</p>
          <div className="grid2"><label>{t('bk.date')}<input type="date" value={f.date} max={bd} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label><label>{t('bk.amount')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label></div>
          <label>{t('bk.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" placeholder={t('bk.slipEg')} /></label>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
        </form>)}
    </Sheet>
  );
}

/** One petty cash entry: what it was, its bills, and voiding it while it is still open (or undoing an issue, for finance). */
function LineSheet({ line, keep, record, ledger, canSeeVouchers, onClose, onDone }: { line: Line; keep: boolean; record: boolean; ledger: Ledger | null; canSeeVouchers: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [reason, setReason] = useState('');
  const mayVoid = !line.voided && !line.claim && (line.issue ? record && !!line.issueId : keep);
  return (
    <Sheet title={line.number} onClose={onClose}>
      <div className="stack">
        <dl className="summary">
          <Fact k={t('bk.date')}><span dir="ltr">{line.date}</span></Fact>
          <Fact k={line.out ? t('bk.paidTo') : t('bk.receivedFrom')}><bdi>{line.party}</bdi></Fact>
          <Fact k={t('bk.amount')}><strong dir="ltr">{money((line.out ?? line.in)!)}</strong></Fact>
          {line.category && line.category !== line.ledger?.account?.name && <Fact k={t('bk.category')}>{line.category}</Fact>}
          <Fact k={t('bk.purpose')}>{line.purpose}</Fact>
          {line.reference && <Fact k={t('bk.reference')}><span dir="ltr">{line.reference}</span></Fact>}
          {line.noBillReason && <Fact k={t('pc.noBill')}>{line.noBillReason}</Fact>}
          {line.claim && <Fact k={t('pc.summaryCol')}>{line.claim.number} · {t(`pc.st.${line.claim.status}` as Key)}</Fact>}
          {line.by && <Fact k={t('bk.by')}>{line.by}</Fact>}
        </dl>
        {line.voided && <p className="warnbox">{t('bk.voided')}: {line.voided.reason}</p>}
        <LedgerFacts info={line.ledger} ledger={ledger} kind={line.kind} entryId={line.id} canFix={record && !line.voided} canSeeVouchers={canSeeVouchers} onDone={onDone} />
        {!line.issue && <FinFiles kind="petty" id={line.id} />}
        {line.claim && line.claim.status !== 'RETURNED' && <p className="muted small">{t('pc.lockedHelp')}</p>}
        {mayVoid && (
          <form className="card inner stack" onSubmit={async (ev) => { ev.preventDefault(); if (await run(() => api('POST', line.issue ? `/v1/petty/issues/${line.issueId}/undo` : `/v1/petty/entries/${line.id}/void`, { reason }))) onDone(); }}>
            <h3>{line.issue ? t('pc.undoIssue') : t('bk.void')}</h3><p className="muted small">{line.issue ? t('pc.undoHelp') : t('bk.voidHelp')}</p>
            <label>{t('bk.voidReason')}<input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} /></label>
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button className="danger" type="submit" disabled={busy || reason.trim().length < 3}>{line.issue ? t('pc.undoIssue') : t('bk.void')}</button></div>
          </form>)}
      </div>
    </Sheet>
  );
}

/** A summary as the CEO reviews it: every expense with its bills open on the page, the totals by category, and the decision. */
function ClaimSheet({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction();
  const [c, setC] = useState<ClaimFull | null>(null); const [note, setNote] = useState('');
  useEffect(() => { void run(() => api<ClaimFull>('GET', `/v1/petty/claims/${id}`)).then((r) => r && setC(r)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [id]);
  const decide = async (approve: boolean) => { if (await run(() => api('POST', `/v1/petty/claims/${id}/decide`, { approve, note: note || undefined }))) onDone(); };
  const mayDecide = !!c && c.status === 'SUBMITTED' && !c.mine && can('pettycash.approve');
  return (
    <Sheet title={c ? `${t('pc.summary')} ${c.number}` : t('pc.summary')} onClose={onClose} wide>
      {!c ? (problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />) : (
        <div className="stack">
          <dl className="summary">
            <Fact k={t('bk.branch')}>{c.branch}</Fact>
            <Fact k={t('pc.period')}><span dir="ltr">{c.from} – {c.to}</span></Fact>
            <Fact k={t('pc.spent')}><strong dir="ltr">{money(c.spent)}</strong> · {t('pc.ofIssue', { p: c.usedPct, a: money(c.issueAmount) })}</Fact>
            <Fact k={t('pc.leftWhenSent')}><span dir="ltr">{money(c.balanceWhenSent)}</span></Fact>
            <Fact k={t('pc.sentByK')}>{c.submittedBy} · <span dir="ltr">{c.submittedAt.slice(0, 10)}</span></Fact>
            {c.note && <Fact k={t('pc.note')}>{c.note}</Fact>}
            <Fact k={t('pc.status')}><span className={`badge${c.status === 'RETURNED' ? ' urgent' : ''}`}>{t(`pc.st.${c.status}` as Key)}</span></Fact>
            {c.decidedBy && <Fact k={t('pc.decision')}>{c.decidedBy}{c.decisionNote ? `: ${c.decisionNote}` : ''}</Fact>}
          </dl>
          {c.categories.length > 0 && <p className="small">{c.categories.map((x) => `${x.category ?? t('pc.uncategorised')} ${money(x.amount)}`).join(' · ')}</p>}
          <div className="tablewrap"><table className="nighttable small books-table">
            <thead><tr><th scope="col">{t('bk.date')}</th><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.party')}</th><th scope="col">{t('bk.details')}</th><th scope="col" className="num">{t('bk.amount')}</th><th scope="col">{t('pc.bills')}</th></tr></thead>
            <tbody>{c.entries.map((e) => (
              <tr key={e.id} className={e.voided ? 'books-void' : undefined}>
                <td dir="ltr" className="nowrap">{e.date}</td><td className="nowrap">{e.number}</td><td><bdi>{e.party}</bdi></td>
                <td>{[e.category, e.purpose].filter(Boolean).join(' · ')}{e.reference && <span className="muted"> · {e.reference}</span>}{e.voided && <span className="badge urgent"> {t('bk.voided')}</span>}</td>
                <td className="num" dir="ltr">{e.out ? money(e.out) : <span className="muted">+{money(e.in!)}</span>}</td>
                <td><div className="bill-thumbs">{e.files.map((b) => (
                  <a key={b.id} href={fileUrl(e.id, b.id)} target="_blank" rel="noreferrer" title={b.name}>{b.contentType.startsWith('image/') ? <img src={fileUrl(e.id, b.id)} alt={b.name} loading="lazy" /> : <span className="nowrap">📄 {b.name}</span>}</a>))}
                  {e.files.length === 0 && (e.noBillReason ? <span className="muted">{t('pc.noBill')}: {e.noBillReason}</span> : e.kind === 'EXPENSE' ? <span className="muted">—</span> : null)}</div></td>
              </tr>))}</tbody>
          </table></div>
          {mayDecide && (
            <div className="card inner stack">
              <h3>{t('pc.decide')}</h3>
              <label>{t('pc.decisionNote')}<input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder={t('pc.decisionEg')} /></label>
              <ErrorLine code={problem?.code} detail={problem?.detail} />
              <div className="actions"><button className="danger" disabled={busy || note.trim().length < 3} onClick={() => void decide(false)}>{t('pc.sendBack')}</button><button className="primary" disabled={busy} onClick={() => void decide(true)}>{t('pc.approve')}</button></div>
              {note.trim().length < 3 && <p className="muted small">{t('pc.sendBackHelp')}</p>}
            </div>)}
          {c.status === 'SUBMITTED' && c.mine && <p className="muted small">{t('pc.notYours')}</p>}
        </div>)}
    </Sheet>
  );
}
