import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import type { CashAccount } from '../finance/Books.js';
import { payFrom } from './from.js';
import { clean, money } from './Payroll.js';

interface Item { employeeId: string; number: string; name: string; jobTitle: string; branch: string; left: boolean; monthly: string | null; given: string; back: string; planned: string; owed: string }
interface List { currency: string; total: string; items: Item[] }
interface Move { id: string | null; kind: 'GIVEN' | 'OPENING' | 'REPAID' | 'TAKEN' | 'PLANNED'; number: string; date: string; amount: string; entry: string | null; note: string | null; by: string | null; undone: boolean; reason: string | null; waiting: boolean }
interface Person { id: string; number: string; fullName: string; jobTitle: string; branch: string; left: boolean }
interface Bank { id: string; label: string; currency: string; closed: boolean }

/** Who was given money ahead of their pay, and what each still owes. */
export function Advances() {
  const { t } = useT(); const { can } = useAuth(); const { problem, run } = useAction();
  const [d, setD] = useState<List | null>(null); const [sheet, setSheet] = useState<{ give: string } | { back: Item } | { open: Item } | null>(null);
  const load = async () => { const r = await run(() => api<List>('GET', '/v1/payroll/advances')); if (r) setD(r); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  if (!d) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  const prep = can('payroll.prepare'); const done = () => { setSheet(null); void load(); };
  return (
    <section className="stack">
      <div className="row between wrap"><h2>{t('pr.advances')}</h2>{prep && <button className="primary" onClick={() => setSheet({ give: '' })}>{t('pr.giveAdvance')}</button>}</div>
      <p className="muted">{t('pr.advancesHelp')}</p><p>{t('pr.owedAll')} <strong dir="ltr">{d.currency} {money(d.total)}</strong></p>
      {d.items.length === 0 ? <p className="muted">{t('pr.noAdvances')}</p> : <div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('pr.name')}</th><th scope="col">{t('pr.branch')}</th><th scope="col" className="num">{t('pr.given')}</th><th scope="col" className="num">{t('pr.gotBack')}</th><th scope="col" className="num">{t('pr.stillOwes')}</th><th scope="col" className="num">{t('pr.eachMonth')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
        <tbody>{d.items.map((x) => { const open = Number(x.owed) > 0; return (
          <tr key={x.employeeId}><th scope="row"><bdi>{x.name}</bdi><br /><span className="muted"><bdi>{x.jobTitle}</bdi></span>{x.left && open && <> <Badge tone="urgent">{t('pr.leftOwes')}</Badge></>}</th><td><bdi>{x.branch}</bdi></td><td className="num" dir="ltr">{money(x.given)}</td><td className="num" dir="ltr">{money(x.back)}</td>
            <td className="num"><strong dir="ltr">{money(x.owed)}</strong>{Number(x.planned) > 0 && <><br /><span className="muted">{t('pr.inRun', { a: money(x.planned) })}</span></>}</td><td className="num" dir="ltr">{x.monthly ? money(x.monthly) : '—'}</td>
            <td><button className="link" aria-label={t('pr.advancesOf', { name: x.name })} onClick={() => setSheet({ open: x })}>{t('pr.details')}</button>{prep && open && can('books.record') && <> <button className="link" aria-label={t('pr.paidBackBy', { name: x.name })} onClick={() => setSheet({ back: x })}>{t('pr.paidBack')}</button></>}</td></tr>); })}</tbody></table></div>}
      {sheet && 'give' in sheet && <MoneySheet currency={d.currency} plans={d.items} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && 'back' in sheet && <MoneySheet currency={d.currency} plans={d.items} of={sheet.back} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && 'open' in sheet && <HistorySheet of={sheet.open} currency={d.currency} onClose={() => setSheet(null)} onChanged={() => void load()} />}
    </section>
  );
}

/** An advance given, or (with a person) money they hand back. */
function MoneySheet({ currency, plans, of, onClose, onDone }: { currency: string; plans: Item[]; of?: Item; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction(); const mayBook = can('books.record');
  const [people, setPeople] = useState<Person[]>([]); const [banks, setBanks] = useState<Bank[]>([]); const [kept, setKept] = useState<CashAccount[]>([]);
  const [f, setF] = useState({ employeeId: of?.employeeId ?? '', amount: '', date: property!.businessDate, where: mayBook ? 'CASH' : 'BEFORE', monthly: '', reference: '', note: '' });
  useEffect(() => {
    if (!of) void run(() => api<{ items: Person[] }>('GET', '/v1/payroll/employees')).then((r) => r && setPeople(r.items.filter((p) => !p.left)));
    if (mayBook) void run(() => api<{ banks: Bank[]; cashAccounts: CashAccount[] }>('GET', '/v1/books')).then((r) => { if (!r) return; setBanks(r.banks.filter((b) => !b.closed && b.currency.trim() === currency.trim())); setKept(r.cashAccounts.filter((a) => !a.closed && a.currency === currency.trim())); });
  /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: k === 'amount' || k === 'monthly' ? clean(e.target.value) : e.target.value });
  const pick = (id: string) => setF({ ...f, employeeId: id, monthly: (plans.find((p) => p.employeeId === id)?.monthly ?? '').replace(/\.00$/, '') });
  const save = async () => {
    const book = payFrom(f.where);
    const body = { employeeId: f.employeeId, amount: f.amount, date: f.date, ...(f.note.trim() ? { note: f.note } : {}), ...(f.reference.trim() ? { reference: f.reference } : {}) };
    if (await run(() => (of ? api('POST', '/v1/payroll/advances/repayments', { ...body, into: book }) : api('POST', '/v1/payroll/advances', { ...body, monthly: f.monthly || null, ...(f.where === 'BEFORE' ? {} : { from: book }) })))) onDone();
  };
  return (
    <Sheet sticky title={of ? t('pr.paidBackBy', { name: of.name }) : t('pr.giveAdvance')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {of ? <p>{t('pr.stillOwes')}: <strong dir="ltr">{currency} {money(of.owed)}</strong></p> : <label>{t('pr.whoTo')}<select value={f.employeeId} onChange={(e) => pick(e.target.value)}><option value="" disabled>{t('pr.pick')}</option>{people.map((p) => <option key={p.id} value={p.id}>{p.fullName} · {p.jobTitle} · {p.branch}</option>)}</select></label>}
        <div className="grid2"><label>{t('pr.amount')} ({currency})<input inputMode="decimal" value={f.amount} onChange={set('amount')} dir="ltr" /></label><label>{t('pr.date')}<input type="date" value={f.date} max={property!.businessDate} onChange={set('date')} dir="ltr" /></label></div>
        <label>{t(of ? 'pr.paidInto' : 'pr.paidFrom')}<select value={f.where} onChange={set('where')}>{mayBook && <option value="CASH">{t('pr.branchCash')}</option>}{kept.map((a) => <option key={a.id} value={`KEPT:${a.id}`}>{a.name}</option>)}{banks.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}{!of && <option value="BEFORE">{t('pr.givenBefore')}</option>}</select></label>
        {f.where === 'BEFORE' ? <p className="muted small">{t('pr.beforeHelp')}</p> : <p className="muted small">{t('pr.advanceBookHelp')}</p>}
        {!of && <><label>{t('pr.takeEach')}<input inputMode="decimal" value={f.monthly} onChange={set('monthly')} dir="ltr" /></label><p className="muted small">{t('pr.takeEachHelp')}</p></>}
        <div className="grid2">{f.where !== 'BEFORE' && <label>{t('pr.reference')}<input value={f.reference} onChange={set('reference')} maxLength={80} dir="ltr" /></label>}<label>{t('pr.note')}<input value={f.note} onChange={set('note')} maxLength={200} /></label></div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !f.employeeId || !(Number(f.amount) > 0) || !f.date}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

const SIGN: Record<Move['kind'], string> = { GIVEN: '+', OPENING: '+', REPAID: '−', TAKEN: '−', PLANNED: '−' };
/** One person's advances line by line, how much each month takes off, and undoing a mistake. */
function HistorySheet({ of, currency, onClose, onChanged }: { of: Item; currency: string; onClose: () => void; onChanged: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const prep = can('payroll.prepare');
  const [rows, setRows] = useState<Move[] | null>(null); const [monthly, setMonthly] = useState((of.monthly ?? '').replace(/\.00$/, '')); const [saved, setSaved] = useState(false); const [undo, setUndo] = useState<{ row: Move; reason: string } | null>(null);
  const load = async () => { const r = await run(() => api<{ items: Move[] }>('GET', `/v1/payroll/advances/${of.employeeId}`)); if (r) setRows(r.items); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  return (
    <Sheet wide title={t('pr.advancesOf', { name: of.name })} onClose={onClose}>
      <div className="stack">
        {!rows ? !problem && <Spinner /> : <div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('pr.date')}</th><th scope="col">{t('pr.whatHappened')}</th><th scope="col">{t('pr.entry')}</th><th scope="col" className="num">{t('pr.amount')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
          <tbody>{rows.map((r) => <tr key={`${r.kind}${r.number}`} className={r.undone ? 'books-void' : ''}><td dir="ltr" className="nowrap">{r.date}</td><td>{t(`pr.mv.${r.kind}` as Key)}{r.note && <> · <bdi>{r.note}</bdi></>}{r.undone && <> · {t('pr.undone')}: <bdi>{r.reason}</bdi></>}{r.waiting && <> <Badge tone="warn">{t('pr.ledgerWaits')}</Badge></>}</td><td dir="ltr">{r.number}{r.entry && <> · {r.entry}</>}</td><td className="num" dir="ltr">{SIGN[r.kind]}{money(r.amount)}</td>
            <td>{prep && r.id && !r.undone && (r.kind === 'OPENING' || can('books.record')) && <button className="link" aria-label={t('pr.undoMove', { n: r.number })} onClick={() => setUndo({ row: r, reason: '' })}>{t('pr.undoShort')}</button>}</td></tr>)}</tbody></table></div>}
        {undo && <form className="card inner stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', `/v1/payroll/advances/${undo.row.id}/undo`, { reason: undo.reason }))) { setUndo(null); void load(); onChanged(); } }}>
          <h3>{t('pr.undoMove', { n: undo.row.number })}</h3><p className="muted small">{t('pr.undoMoveHelp')}</p><label>{t('pr.why')}<input value={undo.reason} onChange={(e) => setUndo({ ...undo, reason: e.target.value })} maxLength={300} /></label>
          <div className="actions"><button type="button" onClick={() => setUndo(null)}>{t('common.back')}</button><button className="danger" type="submit" disabled={busy || undo.reason.trim().length < 3}>{t('pr.undoGo')}</button></div></form>}
        {prep && !undo && <form className="card inner stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('PUT', `/v1/payroll/advances/${of.employeeId}/plan`, { monthly: monthly || null }))) { setSaved(true); onChanged(); } }}>
          <label>{t('pr.takeEach')} ({currency})<input inputMode="decimal" value={monthly} onChange={(e) => { setSaved(false); setMonthly(clean(e.target.value)); }} dir="ltr" /></label><p className="muted small">{t('pr.takeEachHelp')}</p>{saved && <p className="okbox" role="status">{t('pr.planSaved')}</p>}
          <div className="actions"><button className="primary" type="submit" disabled={busy}>{t('common.save')}</button></div></form>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
      </div>
    </Sheet>
  );
}
