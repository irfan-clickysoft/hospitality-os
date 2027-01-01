import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useRoute, useSetQuery } from '../shell/router.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { clean, money } from './Payroll.js';
import { Payslips } from './Payslips.js';
import { saveFile, type FileOut } from './file.js';
import { payFrom } from './from.js';
import type { CashAccount } from '../finance/Books.js';

type Status = 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'CANCELLED' | 'REVERSED';
type Kind = 'MONTHLY' | 'EID' | 'BONUS';
interface Row { kind: Kind; title: string | null; id: string; number: string; month: string; branchId: string | null; branch: string | null; status: Status; currency: string; people: number; net: string; due: string | null; unpaid: number; note: string | null }
interface PayLine {
  id: string; number: string; name: string; jobTitle: string; branchId: string; branch: string; payMethod: 'CASH' | 'BANK'; bank: string | null; accountLast4: string | null; salary: string; outsideDays: number; unpaidDays: number;
  earned: string; overtime: string; bonus: string; salesBonus: string; advance: string; tax: string; net: string; note: string | null; paid: boolean; owes: string | null;
  typedByHand: boolean; incentives: string | null; attendance: Attendance | null;
}
/** What attendance makes of a person's month (monthly pay runs only). */
interface Attendance { markedDays: number; absent: number; halfDays: number; unpaidLeave: number; unpaidDays: number; overtimeMinutes: number; overtimePay: string }
const hours = (m: number) => (m / 60).toFixed(m % 60 ? 2 : 0).replace(/0$/, '');
interface Payment { id: string; branch: string; entry: string; book: 'BANK' | 'CASH'; account: string | null; date: string; amount: string; people: number; reference: string | null; by: string | null; undone: boolean; reason: string | null; waiting: boolean }
interface Run extends Omit<Row, 'people' | 'net' | 'due' | 'unpaid'> {
  bonusDate: string | null; preparedBy: string | null; submittedBy: string | null; decidedBy: string | null; closeReason: string | null; costDate: string | null; voucher: string | null; touchedByMe: boolean; outOfDate: number; notIncluded: number;
  totals: { salaries: string; bonus: string; deductions: string; net: string; due: string }; byBranch: Array<{ branchId: string; branch: string; people: number; net: string }>; lines: PayLine[]; payments: Payment[];
  overtimeSettings: { workDayMinutes: number | null; overtimePercent: number | null } | null;
}
const FIELDS = ['overtime', 'bonus', 'salesBonus', 'advance', 'tax'] as const;
const zero = (v: string) => Number(v) === 0;
const TONE = { DRAFT: 'neutral', SUBMITTED: 'warn', APPROVED: 'clean', CANCELLED: 'neutral', REVERSED: 'urgent' } as const;

export function PayRuns() {
  const route = useRoute(); const setQuery = useSetQuery(); const id = route.query.get('run');
  return id ? <RunView key={id} id={id} onBack={() => setQuery({ run: null })} /> : <RunList onOpen={(run) => setQuery({ run })} />;
}

function StatusBadge({ r }: { r: { status: Status; paid: boolean } }) { const { t } = useT(); return <Badge tone={TONE[r.status]}>{t(r.status === 'APPROVED' && r.paid ? 'pr.rs.PAID' : `pr.rs.${r.status}`)}</Badge>; }

/** Every pay run, newest first, and the form that prepares the next one. */
function RunList({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useT(); const { can, property, properties } = useAuth(); const { busy, problem, run } = useAction();
  const [rows, setRows] = useState<Row[] | null>(null); const [f, setF] = useState({ kind: 'MONTHLY' as Kind, month: property!.businessDate.slice(0, 7), branchId: '', title: '', date: property!.businessDate, joinedBy: '', by: 'percent' as 'percent' | 'amount', percent: '100', amount: '' });
  const bonus = f.kind !== 'MONTHLY'; const pct = Number(f.percent); const ready = bonus ? f.title.trim().length >= 3 && !!f.date && (f.by === 'percent' ? Number.isInteger(pct) && pct >= 1 && pct <= 500 : Number(f.amount) > 0) : !!f.month;
  const body = () => (bonus ? { kind: f.kind, title: f.title.trim(), date: f.date, branchId: f.branchId || null, joinedBy: f.joinedBy || null, ...(f.by === 'percent' ? { percent: pct } : { amount: f.amount }) } : { month: f.month, branchId: f.branchId || null });
  useEffect(() => { void run(() => api<{ items: Row[] }>('GET', '/v1/payroll/runs')).then((r) => r && setRows(r.items)); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  return (
    <section className="stack">
      <h2>{t('pr.runs')}</h2><p className="muted">{t('pr.runsHelp')}</p>
      {can('payroll.prepare') && <form className="card inner stack" onSubmit={async (e) => { e.preventDefault(); const r = await run(() => api<{ id: string }>('POST', '/v1/payroll/runs', body())); if (r) onOpen(r.id); }}>
        <h3>{t('pr.prepare')}</h3>
        <div className="grid2"><label>{t('pr.whatFor')}<select value={f.kind} onChange={(e) => { const kind = e.target.value as Kind; setF({ ...f, kind, title: kind === 'EID' ? t('pr.kind.EID') : '' }); }}>{(['MONTHLY', 'EID', 'BONUS'] as const).map((k) => <option key={k} value={k}>{t(`pr.kind.${k}`)}</option>)}</select></label>
          {!bonus && <label>{t('pr.month')}<input type="month" value={f.month} max={property!.businessDate.slice(0, 7)} onChange={(e) => setF({ ...f, month: e.target.value })} dir="ltr" /></label>}
          <label>{t('pr.branch')}<select value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}><option value="">{t('pr.allBranches')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
          {bonus && <><label>{t('pr.bonusName')}<input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={60} /></label>
            <label>{t(f.kind === 'EID' ? 'pr.eidDay' : 'pr.bonusDay')}<input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label>
            <label>{t('pr.howMuch')}<select value={f.by} onChange={(e) => setF({ ...f, by: e.target.value as 'percent' | 'amount' })}><option value="percent">{t('pr.byPercent')}</option><option value="amount">{t('pr.byAmount')}</option></select></label>
            {f.by === 'percent' ? <label>{t('pr.percent')}<input inputMode="numeric" value={f.percent} onChange={(e) => setF({ ...f, percent: e.target.value.replace(/\D/g, '').slice(0, 3) })} dir="ltr" /></label> : <label>{t('pr.eachGets')}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label>}
            <label>{t('pr.joinedBy')}<input type="date" value={f.joinedBy} onChange={(e) => setF({ ...f, joinedBy: e.target.value })} dir="ltr" /></label></>}</div>
        {bonus && <p className="muted small">{t('pr.bonusHelp')}</p>}
        {can('payroll.approve') && <p className="muted small">{t('pr.preparerCannot')}</p>}
        <div className="actions"><button className="primary" type="submit" disabled={busy || !ready}>{t(bonus ? 'pr.prepareBonus' : 'pr.prepareGo')}</button></div>
      </form>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!rows ? !problem && <Spinner /> : rows.length === 0 ? <p className="muted">{t('pr.noRuns')}</p> : <div className="tablewrap"><table className="nighttable small books-table">
        <thead><tr><th scope="col">{t('pr.no')}</th><th scope="col">{t('pr.month')}</th><th scope="col">{t('pr.whatFor')}</th><th scope="col">{t('pr.branch')}</th><th scope="col" className="num">{t('pr.people')}</th><th scope="col" className="num">{t('pr.toPay')}</th><th scope="col" className="num">{t('pr.stillOwed')}</th><th scope="col">{t('pr.status')}</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}><th scope="row"><button className="link" onClick={() => onOpen(r.id)}><span dir="ltr">{r.number}</span></button></th><td dir="ltr">{r.month}</td><td><bdi>{r.title ?? t('pr.kind.MONTHLY')}</bdi></td><td><bdi>{r.branch ?? t('pr.allBranches')}</bdi></td><td className="num">{r.people}</td><td className="num" dir="ltr">{money(r.net)}</td><td className="num" dir="ltr">{r.due === null ? '—' : money(r.due)}</td><td><StatusBadge r={{ status: r.status, paid: r.unpaid === 0 }} />{r.note && <> <span className="muted">{t('pr.sentBack')}</span></>}</td></tr>)}</tbody></table></div>}
    </section>
  );
}

type Ask = { kind: 'return' | 'reverse' } | { kind: 'undo'; payment: Payment };

function RunView({ id, onBack }: { id: string; onBack: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp();
  const [d, setD] = useState<Run | null>(null); const [edit, setEdit] = useState<PayLine | null>(null); const [ask, setAsk] = useState<Ask | null>(null); const [sure, setSure] = useState<'approve' | 'cancel' | null>(null);
  const [slips, setSlips] = useState<string | null>(null); const [picked, setPicked] = useState<string[]>([]); const [paying, setPaying] = useState(false);
  const load = async () => { const r = await run(() => api<Run>('GET', `/v1/payroll/runs/${id}`)); if (r) { setD(r); setPicked([]); } };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  const act = async (what: string, body?: object) => { const go = () => api('POST', `/v1/payroll/runs/${id}/${what}`, body); if (await run(() => (what === 'decide' || what === 'reverse' ? withStepUp(go) : go()))) { setSure(null); setAsk(null); await load(); } };
  if (!d) return <section className="stack"><div><button className="link" onClick={onBack}>{t('pr.backToRuns')}</button></div>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  if (slips) return <Payslips runId={id} only={slips === 'all' ? null : slips} onBack={() => setSlips(null)} />;
  const prep = can('payroll.prepare'); const draft = d.status === 'DRAFT'; const approved = d.status === 'APPROVED'; const owed = d.lines.filter((l) => !l.paid && !zero(l.net)); const pay = approved && prep && can('books.record') && owed.length > 0;
  const decide = d.status === 'SUBMITTED' && can('payroll.approve'); const paidSome = d.payments.some((p) => !p.undone); const total = owed.filter((l) => picked.includes(l.id)).reduce((s, l) => s + Math.round(Number(l.net) * 100), 0);
  const bonus = d.kind !== 'MONTHLY'; const next: Key = draft ? (bonus ? 'pr.next.BONUS' : 'pr.next.DRAFT') : d.status === 'SUBMITTED' ? 'pr.next.SUBMITTED' : approved ? (owed.length ? 'pr.next.APPROVED' : 'pr.next.PAID') : d.status === 'REVERSED' ? 'pr.next.REVERSED' : 'pr.next.CANCELLED';
  const byBank = approved && prep && can('finance.bank_details') ? owed.filter((l) => l.payMethod === 'BANK') : []; const some = byBank.filter((l) => picked.includes(l.id));
  // the people ticked, or everyone still to be paid by bank
  const bankList = async () => { const r = await run(() => withStepUp(() => api<FileOut>('POST', `/v1/payroll/runs/${id}/bank-list`, some.length ? { lineIds: some.map((l) => l.id) } : {}))); if (r) saveFile(r); };
  return (
    <section className="stack">
      <div className="no-print"><button className="link" onClick={onBack}>{t('pr.backToRuns')}</button></div>
      <div className="row wrap"><h2>{bonus ? t('pr.bonusTitle', { b: d.title!, d: d.bonusDate!, n: d.number }) : t('pr.runTitle', { m: d.month, n: d.number })}</h2><StatusBadge r={{ status: d.status, paid: !owed.length }} /></div>
      <p className="muted"><bdi>{d.branch ?? t('pr.allBranches')}</bdi> · {t('pr.preparedBy', { n: d.preparedBy ?? '' })}{approved && d.decidedBy && <> · {t('pr.approvedBy', { n: d.decidedBy })}</>}{d.voucher && <> · <span dir="ltr">{d.voucher}</span></>}</p>
      <p>{t(next)}</p>
      {draft && d.note && <p className="warnbox">{t('pr.sentBackNote', { n: d.note })}</p>}{d.closeReason && <p className="warnbox">{d.closeReason}</p>}
      {approved && !d.voucher && <p className="warnbox">{t('pr.notPosted')}</p>}
      {d.overtimeSettings && !(d.overtimeSettings.workDayMinutes && d.overtimeSettings.overtimePercent) && d.lines.some((l) => !l.typedByHand && (l.attendance?.overtimeMinutes ?? 0) > 0) && <p className="warnbox">{t('pr.att.notPaid')}</p>}
      {d.outOfDate + d.notIncluded > 0 && <div className="warnbox stack"><p>{d.outOfDate > 0 && t('pr.changed', { n: d.outOfDate })} {d.notIncluded > 0 && t(bonus ? 'pr.missingBonus' : 'pr.missing', { n: d.notIncluded })}</p>{draft && prep && <div><button disabled={busy} onClick={() => void act('refresh')}>{t('pr.update')}</button></div>}</div>}
      <div className="kpis">{([...(bonus ? [] : [['pr.k.salaries', d.totals.salaries]]), ['pr.k.bonus', d.totals.bonus], ['pr.k.deductions', d.totals.deductions], ['pr.toPay', d.totals.net], ...(approved ? [['pr.stillOwed', d.totals.due]] : [])] as Array<[Key, string]>).map(([k, v]) => <div key={k} className="kpi static"><strong dir="ltr">{money(v)}</strong><span>{t(k)}</span></div>)}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {approved && <div className="row wrap no-print"><button onClick={() => setSlips('all')}>{t('pr.slipsAll')}</button>{byBank.length > 0 && <button disabled={busy} onClick={() => void bankList()}>{t('pr.bankList', { n: some.length || byBank.length })}</button>}</div>}
      {byBank.length > 0 && <p className="muted small no-print">{t('pr.bankListHelp')}</p>}
      {pay && <div className="row wrap"><button onClick={() => setPicked(owed.filter((l) => l.payMethod === 'BANK').map((l) => l.id))}>{t('pr.pickBank')}</button><button onClick={() => setPicked(owed.filter((l) => l.payMethod === 'CASH').map((l) => l.id))}>{t('pr.pickCash')}</button>
        <button className="primary" disabled={!picked.length} onClick={() => setPaying(true)}>{picked.length ? t('pr.markPaidN', { n: picked.length, a: money((total / 100).toFixed(2)) }) : t('pr.markPaid')}</button></div>}
      <div className="tablewrap"><table className="nighttable small books-table"><thead><tr>{pay && <th scope="col"><span className="sr-only">{t('pr.pick')}</span></th>}<th scope="col">{t('pr.name')}</th><th scope="col">{t('pr.branch')}</th><th scope="col">{t('pr.paidBy')}</th><th scope="col" className="num">{t('pr.salary')}</th><th scope="col">{t('pr.changes')}</th><th scope="col" className="num">{t('pr.toPay')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
        <tbody>{d.lines.map((l) => (
          <tr key={l.id}>{pay && <td>{!l.paid && !zero(l.net) && <input type="checkbox" aria-label={t('pr.pickOne', { name: l.name })} checked={picked.includes(l.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, l.id] : picked.filter((x) => x !== l.id))} />}</td>}
            <th scope="row"><bdi>{l.name}</bdi><br /><span className="muted"><bdi>{l.jobTitle}</bdi></span></th><td><bdi>{l.branch}</bdi></td><td>{l.payMethod === 'CASH' ? t('pr.CASH') : <><bdi>{l.bank}</bdi> <span dir="ltr">••{l.accountLast4}</span></>}</td><td className="num" dir="ltr">{money(l.salary)}</td>
            <td>{l.outsideDays > 0 && <div>{t('pr.partMonth', { n: 30 - l.outsideDays })}</div>}{l.unpaidDays > 0 && <div>{t('pr.unpaidN', { n: l.unpaidDays })}</div>}{l.attendance && (l.typedByHand ? (l.attendance.unpaidDays !== l.unpaidDays || l.attendance.overtimePay !== l.overtime) && <div className="muted small">{t('pr.att.typed', { u: l.attendance.unpaidDays, h: hours(l.attendance.overtimeMinutes) })}</div> : l.attendance.markedDays > 0 && <div className="muted small">{t('pr.att.from', { n: l.attendance.markedDays })}</div>)}{l.incentives && (l.typedByHand ? l.incentives !== l.salesBonus && !zero(l.incentives) && <div className="muted small">{t('pr.inc.typed', { a: money(l.incentives) })}</div> : !zero(l.incentives) && <div className="muted small">{t('pr.inc.from')}</div>)}{FIELDS.filter((k) => !zero(l[k])).map((k) => <div key={k}>{t(`pr.f.${k}`)} <span dir="ltr">{k === 'advance' || k === 'tax' ? '−' : '+'}{money(l[k])}</span></div>)}{l.note && <div className="muted"><bdi>{l.note}</bdi></div>}</td>
            <td className="num" dir="ltr"><strong>{money(l.net)}</strong></td><td>{approved && !(zero(l.net) && zero(l.earned) && zero(l.bonus)) && <><button className="link" aria-label={t('pr.slipOf', { name: l.name })} onClick={() => setSlips(l.id)}>{t('pr.slip')}</button> </>}{l.paid ? <Badge tone="clean">{t('pr.paid')}</Badge> : draft && prep && <button className="link" aria-label={t('pr.changeOf', { name: l.name })} onClick={() => setEdit(l)}>{t('pr.edit')}</button>}</td></tr>))}</tbody>
        {d.byBranch.length > 1 && <tfoot>{d.byBranch.map((b) => <tr key={b.branchId}>{pay && <td />}<th scope="row" colSpan={5}><bdi>{b.branch}</bdi> ({b.people})</th><td className="num" dir="ltr">{money(b.net)}</td><td /></tr>)}</tfoot>}</table></div>

      {d.payments.length > 0 && <><h3>{t('pr.payments')}</h3><div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('pr.entry')}</th><th scope="col">{t('pr.date')}</th><th scope="col">{t('pr.branch')}</th><th scope="col">{t('pr.paidFrom')}</th><th scope="col" className="num">{t('pr.people')}</th><th scope="col" className="num">{t('pr.amount')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
        <tbody>{d.payments.map((p) => <tr key={p.id} className={p.undone ? 'books-void' : ''}><th scope="row" dir="ltr">{p.entry}</th><td dir="ltr">{p.date}</td><td><bdi>{p.branch}</bdi></td><td><bdi>{p.book === 'CASH' ? t('pr.CASH') : p.account}</bdi>{p.reference && <> · <bdi>{p.reference}</bdi></>}{p.waiting && <><br /><Badge tone="warn">{t('pr.ledgerWaits')}</Badge></>}</td><td className="num">{p.undone ? '' : p.people}</td><td className="num" dir="ltr">{money(p.amount)}</td><td>{p.undone ? <>{t('pr.undone')}: <bdi>{p.reason}</bdi></> : approved && prep && can('books.record') && <button className="link" aria-label={t('pr.undoOf', { n: p.entry })} onClick={() => setAsk({ kind: 'undo', payment: p })}>{t('pr.undo')}</button>}</td></tr>)}</tbody></table></div></>}

      {decide && d.touchedByMe && <p className="warnbox">{t('pr.notYou')}</p>}
      {sure ? <div className="inlineconfirm stack" role="alertdialog" aria-label={t(sure === 'approve' ? 'pr.approve' : 'pr.cancelRun')}><p>{sure === 'approve' ? t('pr.sureApprove', { a: `${d.currency} ${money(d.totals.net)}`, n: d.lines.length }) : t('pr.sureCancel')}</p>
        <div className="actions"><button onClick={() => setSure(null)}>{t('common.back')}</button><button className={sure === 'approve' ? 'primary' : 'danger'} disabled={busy} onClick={() => void (sure === 'approve' ? act('decide', { approve: true }) : act('cancel'))}>{t(sure === 'approve' ? 'pr.approveGo' : 'pr.cancelGo')}</button></div></div>
        : <div className="actions">
          {draft && prep && <><button disabled={busy} onClick={() => setSure('cancel')}>{t('pr.cancelRun')}</button><button className="primary" disabled={busy || d.outOfDate > 0} onClick={() => void act('submit')}>{t('pr.submit')}</button></>}
          {decide && !d.touchedByMe && <><button disabled={busy} onClick={() => setAsk({ kind: 'return' })}>{t('pr.return')}</button><button className="primary" disabled={busy || d.outOfDate > 0} onClick={() => setSure('approve')}>{t('pr.approve')}</button></>}
          {approved && can('payroll.approve') && !paidSome && <button disabled={busy} onClick={() => setAsk({ kind: 'reverse' })}>{t('pr.reverse')}</button>}
        </div>}
      {edit && <LineSheet runId={id} bonus={bonus} of={edit} currency={d.currency} onClose={() => setEdit(null)} onDone={() => { setEdit(null); void load(); }} />}
      {paying && <PaySheet run={d} lines={owed.filter((l) => picked.includes(l.id))} onClose={() => setPaying(false)} onDone={() => { setPaying(false); void load(); }} />}
      {ask && <ReasonSheet ask={ask} busy={busy} problem={problem} onClose={() => setAsk(null)} onGo={(reason) => void ('payment' in ask ? act(`payments/${ask.payment.id}/undo`, { reason }) : ask.kind === 'return' ? act('decide', { approve: false, note: reason }) : act('reverse', { reason }))} />}
    </section>
  );
}

/** One person's changes for the month. */
function LineSheet({ runId, bonus, of, currency, onClose, onDone }: { runId: string; bonus: boolean; of: PayLine; currency: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const show = (v: string) => (zero(v) ? '' : v.replace(/\.00$/, ''));
  const [f, setF] = useState({ unpaidDays: of.unpaidDays ? String(of.unpaidDays) : '', overtime: show(of.overtime), bonus: show(of.bonus), salesBonus: show(of.salesBonus), advance: show(of.advance), tax: show(of.tax), note: of.note ?? '' });
  const days = Number(f.unpaidDays || 0); const ok = Number.isInteger(days * 2) && days >= 0 && days <= 30 - of.outsideDays;
  const field = (k: (typeof FIELDS)[number]) => <label key={k}>{t(`pr.f.${k}`)}<input inputMode="decimal" value={f[k]} placeholder="0" onChange={(e) => setF({ ...f, [k]: clean(e.target.value) })} dir="ltr" /></label>;
  return (
    <Sheet sticky title={t('pr.changeOf', { name: of.name })} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (!ok) return; const amounts = Object.fromEntries(FIELDS.map((k) => [k, f[k] || '0'])); if (await run(() => api('PUT', `/v1/payroll/runs/${runId}/lines/${of.id}`, { ...amounts, unpaidDays: days, note: f.note || null }))) onDone(); }}>
        <p className="muted">{t('pr.salary')}: <span dir="ltr">{currency} {money(of.salary)}</span></p>
        {of.attendance && <p className="muted small">{t('pr.att.sheet', { a: of.attendance.absent, h: of.attendance.halfDays, u: of.attendance.unpaidLeave, d: of.attendance.unpaidDays, o: hours(of.attendance.overtimeMinutes), p: money(of.attendance.overtimePay) })}</p>}
        {bonus ? <div className="grid2">{field('bonus')}{field('tax')}</div> : <><label>{t('pr.unpaidDays')}<input inputMode="decimal" value={f.unpaidDays} placeholder="0" onChange={(e) => setF({ ...f, unpaidDays: clean(e.target.value) })} dir="ltr" /></label><p className="muted small">{t('pr.unpaidHelp')}</p>
        {of.incentives && !zero(of.incentives) && <p className="muted small">{t('pr.inc.sheet', { a: money(of.incentives) })}</p>}<h3>{t('pr.addTo')}</h3><div className="grid2">{field('overtime')}{field('bonus')}{field('salesBonus')}</div>
        <h3>{t('pr.takeOff')}</h3><div className="grid2">{field('advance')}{field('tax')}</div>{of.owes && <p className="muted small">{zero(of.owes) ? t('pr.owesNone') : <>{t('pr.owesNow')} <span dir="ltr">{money(of.owes)}</span></>}</p>}</>}
        <label>{t('pr.note')}<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={200} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

interface Books { banks: Array<{ id: string; label: string; currency: string; closed: boolean }>; cashAccounts: CashAccount[] }
/** The people chosen are marked as paid, from a bank account, from each branch's cash, or from cash somebody keeps. */
function PaySheet({ run: r, lines, onClose, onDone }: { run: Run; lines: PayLine[]; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction(); const today = property!.businessDate;
  const [banks, setBanks] = useState<Books['banks'] | null>(null); const [kept, setKept] = useState<CashAccount[]>([]); const byBank = lines.every((l) => l.payMethod === 'BANK');
  const [f, setF] = useState({ from: byBank ? '' : 'CASH', date: today < r.costDate! ? r.costDate! : today, reference: '' }); const total = lines.reduce((s, l) => s + Math.round(Number(l.net) * 100), 0) / 100;
  useEffect(() => { void run(() => api<Books>('GET', '/v1/books')).then((b) => { if (!b) return; const open = b.banks.filter((x) => !x.closed && x.currency.trim() === r.currency.trim()); setBanks(open); setKept(b.cashAccounts.filter((x) => !x.closed && x.currency === r.currency.trim())); if (byBank && open.length === 1) setF((x) => ({ ...x, from: open[0]!.id })); }); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  return (
    <Sheet sticky title={t('pr.markPaid')} onClose={onClose}>
      <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', `/v1/payroll/runs/${r.id}/pay`, { lineIds: lines.map((l) => l.id), date: f.date, from: payFrom(f.from), ...(f.reference.trim() ? { reference: f.reference } : {}) }))) onDone(); }}>
        <p>{t('pr.payTotal', { n: lines.length })} <strong dir="ltr">{r.currency} {money(total.toFixed(2))}</strong></p>
        <label>{t('pr.paidFrom')}<select value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}><option value="" disabled>{t('pr.choose')}</option><option value="CASH">{t('pr.branchCash')}</option>{kept.map((a) => <option key={a.id} value={`KEPT:${a.id}`}>{a.name}</option>)}{banks?.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</select></label>
        <div className="grid2"><label>{t('pr.date')}<input type="date" value={f.date} min={r.costDate!} max={today < r.costDate! ? r.costDate! : today} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label><label>{t('pr.reference')}<input value={f.reference} onChange={(e) => setF({ ...f, reference: e.target.value })} maxLength={80} dir="ltr" /></label></div>
        <p className="muted small">{t('pr.payHelp')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !f.from || !f.date}>{t('pr.paySave')}</button></div>
      </form>
    </Sheet>
  );
}

function ReasonSheet({ ask, busy, problem, onClose, onGo }: { ask: Ask; busy: boolean; problem: { code: string; detail?: string } | null; onClose: () => void; onGo: (reason: string) => void }) {
  const { t } = useT(); const [v, setV] = useState(''); const title = t(ask.kind === 'undo' ? 'pr.undo' : ask.kind === 'reverse' ? 'pr.reverse' : 'pr.return');
  return (
    <Sheet title={title} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (v.trim().length >= 3) onGo(v.trim()); }}>
        <p>{t(`pr.ask.${ask.kind}`)}</p><label>{t('pr.why')}<input value={v} onChange={(e) => setV(e.target.value)} maxLength={300} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.back')}</button><button className={ask.kind === 'return' ? 'primary' : 'danger'} type="submit" disabled={busy || v.trim().length < 3}>{title}</button></div>
      </form>
    </Sheet>
  );
}
