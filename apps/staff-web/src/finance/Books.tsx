import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { Link, useRoute } from '../shell/router.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { FinFiles } from './Finance.js';
import { HeadPicker, LedgerFacts, headDefault, headName, postsOn, type Ledger, type LedgerInfo } from './LedgerHead.js';

type Book = 'BANK' | 'CASH';
interface Amount { amount: string; currency: string }
interface Opening { asOf: string; amount: Amount }
interface BankAcct { id: string; kind: string; name: string; label: string; title: string | null; currency: string; closed: boolean; personal: string | null; branches: string[]; opening: Opening | null }
interface BranchRow { id: string; code: string; name: string; currency: string; businessDate: string; opening: Opening | null }
/** Cash a branch hands to somebody other than head office, who keeps it: a cash book of its own. */
export interface CashAccount { id: string; name: string; keeper: string; title: string | null; currency: string; closed: boolean; branches: string[]; opening: Opening | null }
interface Setup { banks: BankAcct[]; branches: BranchRow[]; categories: string[]; companyWide: boolean; ledger: Ledger | null; cashAccounts: CashAccount[]; headOffice: { currency: string; opening: Opening | null } | null }
interface Entry { id: string; number: string; category: string | null; purpose: string | null; files: number; by: string | null; voided: { at: string; reason: string } | null; transferWith: string | null; ledger?: LedgerInfo | null }
interface Line {
  key: string; source: string; id: string; date: string; branch: { id: string; name: string } | null; party: string | null; what: string; doc: string | null; receiptNo: string | null; reference: string | null; method: string | null;
  in: Amount | null; out: Amount | null; balance: Amount | null; entry: Entry | null; note: string | null;
  /** a card settlement: the branch's card payments leaving the card account, or the deposit arriving in the bank */
  settlement?: { id: string; number: string; gross: Amount; fee: Amount; received: Amount; by: string | null; undone: { at: string; reason: string } | null } | null;
}
interface Day { date: string; opening: Amount; in: Amount; out: Amount; closing: Amount }
interface Result {
  book: Book; currency: string; from: string; to: string; startsOn: string | null; partial: boolean; opening: Amount | null; closing: Amount | null; net: Amount; totals: { in: Amount; out: Amount };
  lines: Line[]; days: Day[]; pending?: { count: number; amount: Amount } | null; clearing?: { count: number; amount: Amount; by: string | null } | null; account?: { id: string; label: string; title: string | null }; branch?: { id: string; name: string };
}

const firstOfMonth = (d: string) => `${d.slice(0, 8)}01`;
/** Head office's own Cash Book (no branch) takes this place in the branch lists; only company-wide roles have it. */
const HO = 'HEAD_OFFICE';
/** A cash account's book takes its place there too, after this mark. */
const ACCT = 'ACCT_';
const cashWhere = (id: string) => (id === HO ? { headOffice: true } : id.startsWith(ACCT) ? { cashAccountId: id.slice(ACCT.length) } : { branchId: id });
type CashRow = BranchRow & { kept?: CashAccount };
/** The cash books a person keeps: head office's first (if they may), then the cash kept with somebody, then each branch's. */
const cashBooks = (s: Setup, bd: string, name: string): CashRow[] => [...(s.headOffice ? [{ id: HO, code: 'HO', name, currency: s.headOffice.currency, businessDate: bd, opening: s.headOffice.opening }] : []),
  ...s.cashAccounts.map((a) => ({ id: ACCT + a.id, code: 'CA', name: a.name, currency: a.currency, businessDate: bd, opening: a.opening, kept: a })), ...s.branches];
const amountRe = /^\d{1,13}(\.\d{1,2})?$/;
const clean = (v: string) => v.replace(/[^\d.-]/g, '');
/** The kinds of spending the hotels enter most; anything typed before is offered too. */
const COMMON = ['Utilities', 'Kitchen', 'Repairs', 'Salaries', 'Rent', 'Laundry', 'Fuel', 'Internet', 'Cleaning supplies', 'Bank charges', 'Taxes'];
const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** The Bank Book: one hotel account, every receipt with the guest or company and the branch, expenses entered straight in, and the balance after each line. */
export function BankBook() { return <BookScreen book="BANK" />; }
/** The Cash Book: one branch's cash, or head office's, from its opening balance, with a line per day and the closing balance. */
export function CashBook() { return <BookScreen book="CASH" />; }

function BookScreen({ book }: { book: Book }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction(); const { query } = useRoute();
  const bd = property!.businessDate;
  const [setup, setSetup] = useState<Setup | null>(null);
  const [sel, setSel] = useState(''); const [branch, setBranch] = useState('');
  const [from, setFrom] = useState(firstOfMonth(bd)); const [to, setTo] = useState(bd);
  const [res, setRes] = useState<Result | null>(null);
  const [sheet, setSheet] = useState<null | { kind: 'EXPENSE' | 'RECEIPT' } | 'move' | 'opening' | Line>(null);
  const loadSetup = () => run(() => api<Setup>('GET', '/v1/books')).then((s) => {
    if (!s) return; setSetup(s);
    const asked = book === 'CASH' ? s.cashAccounts.find((a) => a.id === query.get('account')) : undefined;      // opened from the account's own card
    setSel((cur) => cur || (asked ? ACCT + asked.id : book === 'BANK' ? (s.banks.find((b) => b.kind === 'BANK' && !b.closed) ?? s.banks[0])?.id : (s.branches.find((b) => b.id === property?.id) ?? s.branches[0])?.id) || '');
  });
  useEffect(() => { void loadSetup(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [book]);
  const load = async () => {
    if (!sel || to < from) return; setRes(null);
    const q = book === 'BANK' ? `/v1/books/bank?accountId=${sel}&from=${from}&to=${to}${branch ? `&branchId=${branch}` : ''}` : `/v1/books/cash?${sel === HO ? 'headOffice=true' : sel.startsWith(ACCT) ? `cashAccountId=${sel.slice(ACCT.length)}` : `branchId=${sel}`}&from=${from}&to=${to}`;
    const r = await run(() => api<Result>('GET', q)); if (r) setRes(r);
  };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [sel, from, to, branch]);
  const done = () => { setSheet(null); void loadSetup(); void load(); };

  if (!setup) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  const cashes = cashBooks(setup, bd, t('bk.headOffice')); const ho = book === 'CASH' && sel === HO;
  const acct = setup.banks.find((b) => b.id === sel); const br = cashes.find((b) => b.id === sel); const kept = book === 'CASH' ? br?.kept : undefined; const off = !sel || !!kept?.closed;
  const record = can('books.record');
  const mayOpen = record && !kept?.closed && (book === 'CASH' || setup.companyWide);
  const title = book === 'BANK' ? t('bk.bankBook') : t('bk.cashBook');
  const heading = book === 'BANK' ? acct?.label ?? '' : br?.name ?? '';
  const showBranch = book === 'BANK' || ho || !!kept;           // head office's cash, and what somebody keeps, comes from the branches
  const cols = showBranch ? 9 : 8;
  const sharedBranches = book === 'BANK' && acct ? setup.branches.filter((b) => acct.branches.includes(b.id)) : [];

  const download = () => {
    if (!res) return;
    const br = (v: string) => (showBranch ? [v] : []);
    const head = [t('bk.date'), t('bk.no'), t('bk.party'), ...br(t('bk.branch')), t('bk.details'), t('bk.ref'), t('bk.in'), t('bk.out'), t('bk.balance')];
    const rows = res.lines.map((l) => [l.date, l.entry?.number ?? l.settlement?.number ?? l.receiptNo ?? '', l.party ?? '', ...br(l.branch?.name ?? t('bk.headOffice')), details(l, t) + (l.entry?.voided ? ` (${t('bk.voided')}: ${l.entry.voided.reason})` : l.settlement?.undone ? ` (${t('stl.undone')}: ${l.settlement.undone.reason})` : ''), l.reference ?? '', l.in?.amount ?? '', l.out?.amount ?? '', l.entry?.voided || l.settlement?.undone || res.partial ? '' : l.balance?.amount ?? '']);
    const top = res.opening ? [[res.startsOn && res.startsOn > res.from ? res.startsOn : res.from, '', t('bk.opening'), ...br(''), '', '', '', '', res.opening.amount]] : [];
    const end = [['', '', t('bk.total'), ...br(''), '', '', res.totals.in.amount, res.totals.out.amount, res.closing?.amount ?? res.net.amount]];
    const text = [[`${title} — ${heading}`], head, ...top, ...rows, ...end].map((r) => r.map(csvCell).join(',')).join('\r\n');
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv' })); a.download = `${book === 'BANK' ? 'bank-book' : 'cash-book'}-${heading.replace(/[^\w]+/g, '-')}-${from}-${to}.csv`; a.click(); URL.revokeObjectURL(a.href);
  };

  return (
    <section className="stack books">
      <div className="row between wrap"><h2>{title}</h2>
        <div className="row wrap no-print">
          {record && <button className="primary" onClick={() => setSheet({ kind: 'EXPENSE' })} disabled={off}>{t('bk.addExpense')}</button>}
          {record && <button onClick={() => setSheet({ kind: 'RECEIPT' })} disabled={off}>{t('bk.addReceipt')}</button>}
          {record && <button onClick={() => setSheet('move')}>{t('bk.move')}</button>}
        </div>
      </div>
      <p className="muted no-print">{book === 'BANK' ? t('bk.bankHelp') : ho ? t('bk.hoHelp') : kept ? <><bdi>{t('bk.keptBy', { n: kept.title ? `${kept.keeper} (${kept.title})` : kept.keeper })}</bdi> {t('bk.keptHelp')}</> : t('bk.cashHelp')}</p>
      <div className={`${sharedBranches.length > 1 ? 'grid2' : 'stack'} no-print`}>
        <label>{book === 'BANK' ? t('bk.account') : t('bk.branch')}
          <select value={sel} onChange={(e) => { setSel(e.target.value); setBranch(''); }}>
            {book === 'BANK' ? setup.banks.map((b) => <option key={b.id} value={b.id}>{b.label}{b.title ? ` · ${b.title}` : ''}{b.personal ? ` (${b.personal})` : ''}{b.closed ? ` — ${t('bk.closed')}` : ''}</option>)
              : cashes.map((b) => <option key={b.id} value={b.id}>{b.name}{b.kept?.closed ? ` — ${t('bk.closed')}` : ''}</option>)}
          </select></label>
        {book === 'BANK' && sharedBranches.length > 1 && <label>{t('bk.branch')}<select value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">{setup.companyWide ? t('bk.allBranches') : t('bk.myBranches')}</option>{sharedBranches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
      </div>
      <div className="grid2 no-print"><label>{t('bk.from')}<input type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} dir="ltr" /></label><label>{t('bk.to')}<input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} dir="ltr" /></label></div>
      {book === 'CASH' && setup.companyWide && can('finance.setup') && !setup.cashAccounts.some((a) => !a.closed) && <p className="muted small no-print">{t('ca.hint')} <Link to="/finance?tab=banks">{t('ca.add')}</Link></p>}
      {book === 'BANK' && setup.banks.length === 0 && <p className="warnbox">{t('bk.noBanks')} <Link to="/finance?tab=banks">{t('fin.banks')}</Link></p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {!res ? (sel ? <Spinner /> : null) : (<>
        <div className="print-title"><h3><bdi>{heading}</bdi>{book === 'BANK' && acct?.title ? <span className="muted"> · {acct.title}</span> : null}</h3><p className="muted"><span dir="ltr">{res.from}</span> – <span dir="ltr">{res.to}</span>{res.partial ? ` · ${t('bk.partialShort')}` : ''}</p></div>
        <div className="kpis" role="group" aria-label={t('bk.summary')}>
          {res.opening && <div className="kpi static"><strong dir="ltr">{money(res.opening)}</strong><span>{t('bk.opening')}</span></div>}
          <div className="kpi static"><strong dir="ltr">{money(res.totals.in)}</strong><span>{book === 'CASH' ? t('bk.cashIn') : t('bk.receipts')}</span></div>
          <div className="kpi static"><strong dir="ltr">{money(res.totals.out)}</strong><span>{book === 'CASH' ? t('bk.cashOut') : t('bk.payments')}</span></div>
          {res.closing ? <div className="kpi static"><strong dir="ltr">{money(res.closing)}</strong><span>{t('bk.closing')}</span></div> : <div className="kpi static"><strong dir="ltr">{money(res.net)}</strong><span>{t('bk.net')}</span></div>}
        </div>
        {res.partial && <p className="muted small">{t('bk.partial')}</p>}
        {book === 'CASH' && res.closing && res.closing.amount.startsWith('-') && <p className="warnbox" role="alert">{t('bk.negativeCash')}</p>}
        {!res.startsOn && !res.partial && <p className="warnbox no-print">{t('bk.noOpening')} {mayOpen && <button className="link" onClick={() => setSheet('opening')}>{t('bk.setOpening')}</button>}</p>}
        {res.startsOn && <p className="muted small">{t('bk.startsOn', { d: res.startsOn })} {mayOpen && <button className="link no-print" onClick={() => setSheet('opening')}>{t('bk.changeOpening')}</button>}</p>}
        {res.pending && <p className="warnbox no-print">{t('bk.pending', { n: res.pending.count, a: money(res.pending.amount) })} {can('payment.verify') && <Link to="/finance?tab=transfers">{t('tv.title')}</Link>}</p>}
        {res.clearing && <p className="warnbox no-print">{t('bk.clearing', { n: res.clearing.count, a: money(res.clearing.amount), d: res.clearing.by ? shortDate(res.clearing.by, locale) : '—' })} {can('ar.verify') && <Link to="/finance?tab=transfers">{t('tv.title')}</Link>}</p>}

        {book === 'CASH' && res.days.length > 0 && (
          <details className="card inner" open={res.days.length <= 7}>
            <summary><strong>{t('bk.byDay')}</strong></summary>
            <div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('bk.date')}</th><th scope="col" className="num">{t('bk.opening')}</th><th scope="col" className="num">{t('bk.cashIn')}</th><th scope="col" className="num">{t('bk.cashOut')}</th><th scope="col" className="num">{t('bk.closing')}</th></tr></thead>
              <tbody>{res.days.map((d) => <tr key={d.date}><th scope="row" dir="ltr">{d.date}</th><td className="num" dir="ltr">{money(d.opening)}</td><td className="num" dir="ltr">{money(d.in)}</td><td className="num" dir="ltr">{money(d.out)}</td><td className="num" dir="ltr"><strong>{money(d.closing)}</strong></td></tr>)}</tbody>
            </table></div>
          </details>)}

        <div className="tablewrap"><table className="nighttable small books-table">
          <thead><tr><th scope="col">{t('bk.date')}</th><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.party')}</th>{showBranch && <th scope="col">{t('bk.branch')}</th>}<th scope="col">{t('bk.details')}</th><th scope="col">{t('bk.ref')}</th><th scope="col" className="num">{t('bk.in')}</th><th scope="col" className="num">{t('bk.out')}</th><th scope="col" className="num">{t('bk.balance')}</th></tr></thead>
          <tbody>
            {res.opening && <tr className="books-open"><td dir="ltr" className="nowrap">{res.startsOn && res.startsOn > res.from ? res.startsOn : res.from}</td><td /><th scope="row" colSpan={cols - 3}>{t('bk.opening')}</th><td className="num" dir="ltr"><strong>{money(res.opening)}</strong></td></tr>}
            {res.lines.length === 0 && <tr><td colSpan={cols} className="muted">{t('bk.none')}</td></tr>}
            {res.lines.map((l) => {
              const off = !!l.entry?.voided || !!l.settlement?.undone;
              return (
                <tr key={l.key} className={off ? 'books-void' : undefined}>
                  <td dir="ltr" className="nowrap">{l.date}</td>
                  <td dir="ltr" className="nowrap">{l.entry ? <button className="link" onClick={() => setSheet(l)}>{l.entry.number}</button> : l.settlement ? <Link to="/finance?tab=cardsettle">{l.settlement.number}</Link> : l.receiptNo ?? ''}</td>
                  <td><bdi>{l.party ?? '—'}</bdi></td>
                  {showBranch && <td>{l.branch?.name ?? t('bk.headOffice')}</td>}
                  <td>{details(l, t)}{l.entry && l.entry.files > 0 && <span className="muted"> · 📎 {l.entry.files}</span>}{off && <span className="badge urgent"> {l.entry ? `${t('bk.voided')}: ${l.entry.voided!.reason}` : `${t('stl.undone')}: ${l.settlement!.undone!.reason}`}</span>}</td>
                  <td dir="ltr">{l.reference ?? ''}</td>
                  <td className="num" dir="ltr">{l.in ? money(l.in) : ''}</td>
                  <td className="num" dir="ltr">{l.out ? money(l.out) : ''}</td>
                  <td className="num" dir="ltr">{l.balance && !res.partial ? money(l.balance) : ''}</td>
                </tr>);
            })}
          </tbody>
          <tfoot><tr><th scope="row" colSpan={cols - 3}>{t('bk.total')}</th><td className="num" dir="ltr">{money(res.totals.in)}</td><td className="num" dir="ltr">{money(res.totals.out)}</td><td className="num" dir="ltr">{res.closing ? money(res.closing) : money(res.net)}</td></tr></tfoot>
        </table></div>
        <div className="row wrap no-print"><button onClick={() => window.print()}>{t('bk.print')}</button><button onClick={download}>{t('fin.download')}</button></div>
      </>)}

      {sheet && typeof sheet === 'object' && 'kind' in sheet && sheet.kind && (book === 'BANK' ? acct : br) && <EntrySheet book={book} kind={sheet.kind} setup={setup} acct={acct} branchRow={br} bd={bd} onClose={() => setSheet(null)} onDone={done} />}
      {sheet === 'move' && <MoveSheet setup={setup} book={book} sel={sel} bd={bd} onClose={() => setSheet(null)} onDone={done} />}
      {sheet === 'opening' && <OpeningSheet book={book} sel={sel} current={(book === 'BANK' ? acct?.opening : br?.opening) ?? null} name={heading} defaultDate={res?.from ?? from} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && typeof sheet === 'object' && 'key' in sheet && <LineSheet line={sheet} canRecord={record} ledger={setup.ledger} canSeeVouchers={can('finance.view')} onClose={() => setSheet(null)} onDone={done} />}
    </section>
  );
}

/** What a line is, in words: the kind of money and the booking it belongs to, or the purpose typed with an entry. */
function details(l: Line, t: ReturnType<typeof useT>['t']): string {
  const kind = t(`bk.what.${l.what}` as Key);
  if (l.entry) return [l.what === 'TRANSFER' ? (l.out ? t('bk.movedOut') : t('bk.movedIn')) : l.entry.category ?? kind, l.entry.purpose].filter(Boolean).join(' · ');
  const method = l.method && l.method !== 'CASH' ? t(`pay.m.${l.method}` as Key) : null;
  if (l.what === 'HANDOVER_IN') return [kind, l.doc ? t('bk.receivedBy', { n: l.doc }) : null, l.note].filter(Boolean).join(' · ');
  if (l.settlement) return [kind, l.what === 'SETTLED_OUT' ? t('bk.settledArrived', { a: money(l.settlement.received) }) : t('bk.settledTaken', { a: money(l.settlement.gross) }), t('bk.settledFee', { a: money(l.settlement.fee) }), l.note].filter(Boolean).join(' · ');
  return [kind, l.doc, method, l.note].filter(Boolean).join(' · ');
}

function EntrySheet({ book, kind, setup, acct, branchRow, bd, onClose, onDone }: { book: Book; kind: 'EXPENSE' | 'RECEIPT'; setup: Setup; acct?: BankAcct; branchRow?: CashRow; bd: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run, setProblem } = useAction();
  const kept = book === 'CASH' ? branchRow?.kept : undefined;
  // money kept for one branch is that branch's unless somebody says otherwise; a payment from it can be for any branch
  const branches = kept ? setup.branches : book === 'BANK' && acct ? setup.branches.filter((b) => acct.branches.includes(b.id)) : [];
  const [f, setF] = useState({ date: bd, amount: '', party: '', category: '', purpose: '', reference: '', branchId: kept ? (kept.branches.length === 1 || !setup.companyWide ? kept.branches[0] ?? '' : '') : book === 'BANK' ? (setup.companyWide ? '' : branches[0]?.id ?? '') : branchRow?.id ?? '' });
  const [files, setFiles] = useState<File[]>([]);
  const [head, setHead] = useState(setup.ledger ? headDefault(setup.ledger, kind) : '');
  const posts = postsOn(setup.ledger, f.date);
  const cats = useMemo(() => [...new Set([...setup.categories, ...COMMON])].sort((a, b) => a.localeCompare(b)), [setup.categories]);
  const valid = amountRe.test(f.amount) && Number(f.amount) > 0 && f.party.trim().length >= 2 && f.purpose.trim().length >= 3 && ((book === 'CASH' && !kept) || setup.companyWide || f.branchId);
  const save = async () => {
    const r = await run(() => api<{ id: string; number: string }>('POST', '/v1/books/entries', {
      book, kind, date: f.date, amount: f.amount, party: f.party, purpose: f.purpose, reference: f.reference || undefined,
      ...(posts && head ? { ledgerAccountId: head, category: headName(setup.ledger!, head)?.slice(0, 60) } : { category: f.category || undefined }),
      ...(book === 'BANK' ? { accountId: acct!.id, ...(f.branchId ? { branchId: f.branchId } : {}) } : { ...cashWhere(branchRow!.id), ...(kept && f.branchId ? { branchId: f.branchId } : {}) }),
    }));
    if (!r) return;
    for (const file of files) { const fd = new FormData(); fd.append('file', file); try { await api('POST', `/v1/books/entries/${r.id}/files`, fd); } catch { setProblem({ code: 'BILL_NOT_SAVED', detail: t('bk.billFailed', { n: r.number }) }); return; } }
    onDone();
  };
  return (
    <Sheet title={kind === 'EXPENSE' ? t('bk.addExpense') : t('bk.addReceipt')} onClose={onClose} sticky>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (valid) void save(); }}>
        <p className="muted">{book === 'BANK' ? acct?.label : `${t('bk.cashBook')} · ${branchRow?.name}`}</p>
        <div className="grid2"><label>{t('bk.date')}<input type="date" value={f.date} max={bd} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" required /></label>
          <label>{t('bk.amount')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" required placeholder="15000" /></label></div>
        <label>{kind === 'EXPENSE' ? t('bk.paidTo') : t('bk.receivedFrom')}<input value={f.party} onChange={(e) => setF({ ...f, party: e.target.value })} maxLength={120} required placeholder={kind === 'EXPENSE' ? 'K-Electric' : ''} /></label>
        {posts ? <HeadPicker ledger={setup.ledger!} kind={kind} value={head} onChange={setHead} /> : kind === 'EXPENSE' && <label>{t('bk.category')}<input list="bk-cats" value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })} maxLength={60} /><datalist id="bk-cats">{cats.map((c) => <option key={c} value={c} />)}</datalist></label>}
        <label>{t('bk.purpose')}<input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} maxLength={300} required placeholder={kind === 'EXPENSE' ? t('bk.purposeEg') : ''} /></label>
        <label>{t('bk.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" placeholder={t('bk.referenceEg')} /></label>
        {(book === 'BANK' || kept) && branches.length > 0 && <label>{t('bk.forBranch')}<select value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>{setup.companyWide && <option value="">{t('bk.headOffice')}</option>}{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}
        <label>{kind === 'EXPENSE' ? t('bk.bills') : t('bk.proof')}<input type="file" multiple accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 10))} /></label>
        {files.length > 0 && <p className="muted small">{files.map((x) => x.name).join(', ')}</p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** Money moved between books: cash taken to the bank, cash drawn from it, or one account to another. */
function MoveSheet({ setup, book, sel, bd, onClose, onDone }: { setup: Setup; book: Book; sel: string; bd: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const opts = [...cashBooks(setup, bd, t('bk.headOffice')).filter((b) => !b.kept?.closed).map((b) => ({ v: `CASH:${b.id}`, label: b.kept ? b.name : `${t('bk.cashAt')} ${b.name}` })), ...setup.banks.filter((b) => !b.closed).map((b) => ({ v: `BANK:${b.id}`, label: b.label }))];
  const here = `${book}:${sel}`;
  const [f, setF] = useState({ from: book === 'CASH' ? here : opts.find((o) => o.v.startsWith('CASH:'))?.v ?? '', to: book === 'BANK' ? here : opts.find((o) => o.v.startsWith('BANK:'))?.v ?? '', date: bd, amount: '', purpose: '', reference: '' });
  const side = (v: string) => { const [b, id] = v.split(':') as [Book, string]; return b === 'BANK' ? { book: b, accountId: id } : { book: b, ...cashWhere(id) }; };
  const valid = f.from && f.to && f.from !== f.to && amountRe.test(f.amount) && Number(f.amount) > 0 && f.purpose.trim().length >= 3;
  return (
    <Sheet title={t('bk.move')} onClose={onClose} sticky>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (valid && (await run(() => api('POST', '/v1/books/transfers', { from: side(f.from), to: side(f.to), date: f.date, amount: f.amount, purpose: f.purpose, reference: f.reference || undefined })))) onDone(); }}>
        <p className="muted">{t('bk.moveHelp')}</p>
        <label>{t('bk.moveFrom')}<select value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>{opts.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select></label>
        <label>{t('bk.moveTo')}<select value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })}>{opts.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}</select></label>
        <div className="grid2"><label>{t('bk.date')}<input type="date" value={f.date} max={bd} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label><label>{t('bk.amount')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label></div>
        <label>{t('bk.purpose')}<input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} maxLength={300} placeholder={t('bk.moveEg')} /></label>
        <label>{t('bk.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" placeholder={t('bk.slipEg')} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function OpeningSheet({ book, sel, current, name, defaultDate, onClose, onDone }: { book: Book; sel: string; current: Opening | null; name: string; defaultDate: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ asOf: current?.asOf ?? defaultDate, amount: current?.amount.amount.replace(/\.00$/, '') ?? '' });
  const valid = /^-?\d{1,13}(\.\d{1,2})?$/.test(f.amount);
  return (
    <Sheet title={t('bk.setOpening')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (valid && (await run(() => api('PUT', '/v1/books/openings', { book, ...(book === 'BANK' ? { accountId: sel } : cashWhere(sel)), asOf: f.asOf, amount: f.amount })))) onDone(); }}>
        <p><bdi>{name}</bdi></p>
        <p className="muted">{book === 'BANK' ? t('bk.openingBankHelp') : t('bk.openingCashHelp')}</p>
        <div className="grid2"><label>{t('bk.asOf')}<input type="date" value={f.asOf} onChange={(e) => setF({ ...f, asOf: e.target.value })} dir="ltr" /></label><label>{t('bk.amount')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label></div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

const Fact = ({ k, children }: { k: string; children: ReactNode }) => <div><dt>{k}</dt><dd>{children}</dd></div>;

/** One entry: what it was, its bills, and voiding it (with a reason) if it was wrong. */
function LineSheet({ line, canRecord, ledger, canSeeVouchers, onClose, onDone }: { line: Line; canRecord: boolean; ledger: Ledger | null; canSeeVouchers: boolean; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [reason, setReason] = useState('');
  const e = line.entry!;
  return (
    <Sheet title={e.number} onClose={onClose}>
      <div className="stack">
        <dl className="summary">
          <Fact k={t('bk.date')}><span dir="ltr">{line.date}</span></Fact>
          <Fact k={line.out ? t('bk.paidTo') : t('bk.receivedFrom')}><bdi>{line.party}</bdi></Fact>
          <Fact k={t('bk.amount')}><strong dir="ltr">{money((line.out ?? line.in)!)}</strong></Fact>
          {e.category && e.category !== e.ledger?.account?.name && <Fact k={t('bk.category')}>{e.category}</Fact>}
          <Fact k={t('bk.purpose')}>{e.purpose}</Fact>
          {line.reference && <Fact k={t('bk.reference')}><span dir="ltr">{line.reference}</span></Fact>}
          {line.branch && <Fact k={t('bk.branch')}>{line.branch.name}</Fact>}
          {e.transferWith && <Fact k={line.out ? t('bk.moveTo') : t('bk.moveFrom')}>{e.transferWith}</Fact>}
          {e.by && <Fact k={t('bk.by')}>{e.by}</Fact>}
        </dl>
        {e.voided && <p className="warnbox">{t('bk.voided')}: {e.voided.reason}</p>}
        <LedgerFacts info={e.ledger} ledger={ledger} kind={e.transferWith ? 'TRANSFER' : line.out ? 'EXPENSE' : 'RECEIPT'} entryId={e.id} canFix={canRecord && !e.voided} canSeeVouchers={canSeeVouchers} onDone={onDone} />
        <FinFiles kind="books" id={e.id} />
        {canRecord && !e.voided && (
          <form className="card inner stack" onSubmit={async (ev) => { ev.preventDefault(); if (await run(() => api('POST', `/v1/books/entries/${e.id}/void`, { reason }))) onDone(); }}>
            <h3>{t('bk.void')}</h3><p className="muted small">{e.transferWith ? t('bk.voidMoveHelp') : t('bk.voidHelp')}</p>
            <label>{t('bk.voidReason')}<input value={reason} onChange={(x) => setReason(x.target.value)} maxLength={300} /></label>
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button className="danger" type="submit" disabled={busy || reason.trim().length < 3}>{t('bk.void')}</button></div>
          </form>)}
      </div>
    </Sheet>
  );
}
