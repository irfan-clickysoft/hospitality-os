import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { ibanValid, tidyIban } from '../lib/iban.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

interface Employee {
  id: string; number: string; fullName: string; jobTitle: string; branchId: string; branch: string; joinedOn: string; leftOn: string | null; left: boolean; phone: string | null;
  payMethod: 'CASH' | 'BANK'; bankName: string | null; accountTitle: string | null; accountLast4: string | null; note: string | null; userId: string | null; login: string | null; salary: string | null; next: { fromMonth: string; amount: string } | null;
}
interface List { currency: string; items: Employee[]; active: number; monthly: string }
interface Salary { id: string; fromMonth: string; amount: string; reason: string; by: string | null; at: string; replaced: boolean }
interface Accounts { ready: boolean; items: Array<{ code: string; name: string; status: 'READY' | 'MISSING' | 'UNUSABLE' }> }

export const clean = (v: string) => v.replace(/[^\d.]/g, '');
export const money = (v: string) => { const [i, d] = v.split('.'); return `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${d && d !== '00' ? `.${d}` : ''}`; };
const JOBS = ['Manager', 'Front desk', 'Housekeeper', 'Cook', 'Waiter', 'Security guard', 'Driver', 'Maintenance', 'Accountant', 'Sales'];

/** The people the hotels pay: who they are, where they work and what they are paid. They need no login. */
export function Employees() {
  const { t } = useT(); const { can, properties } = useAuth(); const { problem, run } = useAction();
  const [d, setD] = useState<List | null>(null); const [branch, setBranch] = useState(''); const [q, setQ] = useState(''); const [left, setLeft] = useState(false);
  const [form, setForm] = useState<Employee | 'new' | null>(null); const [pay, setPay] = useState<Employee | null>(null);
  const load = async () => { const r = await run(() => api<List>('GET', '/v1/payroll/employees')); if (r) setD(r); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  if (!d) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  const prep = can('payroll.prepare'); const find = q.trim().toLowerCase(); const gone = d.items.filter((e) => e.left).length;
  const rows = d.items.filter((e) => (left || !e.left) && (!branch || e.branchId === branch) && (!find || `${e.fullName} ${e.jobTitle} ${e.number}`.toLowerCase().includes(find)));
  return (
    <section className="stack">
      <div className="row between wrap"><h2>{t('pr.employees')}</h2>{prep && <button className="primary" onClick={() => setForm('new')}>{t('pr.add')}</button>}</div>
      <p className="muted">{t('pr.help')}</p>
      <p>{t('pr.total', { n: d.active })} <strong dir="ltr">{d.currency} {money(d.monthly)}</strong></p>
      <div className="row wrap">
        <input type="search" aria-label={t('pr.search')} placeholder={t('pr.search')} value={q} onChange={(e) => setQ(e.target.value)} />
        {properties.length > 1 && <select aria-label={t('pr.branch')} value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">{t('pr.allBranches')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>}
        {gone > 0 && <label className="check"><input type="checkbox" checked={left} onChange={(e) => setLeft(e.target.checked)} /> {t('pr.showLeft', { n: gone })}</label>}
      </div>
      <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('pr.no')}</th><th scope="col">{t('pr.name')}</th><th scope="col">{t('pr.branch')}</th><th scope="col">{t('pr.joined')}</th><th scope="col">{t('pr.paidBy')}</th><th scope="col">{t('pr.salary')}</th><th scope="col"><span className="sr-only">{t('fin.actions')}</span></th></tr></thead>
        <tbody>{rows.length === 0 && <tr><td colSpan={7} className="muted">{d.items.length ? t('pr.noMatch') : t('pr.none')}</td></tr>}{rows.map((e) => (
          <tr key={e.id}><td dir="ltr">{e.number}</td><th scope="row"><bdi>{e.fullName}</bdi><br /><span className="muted"><bdi>{e.jobTitle}</bdi></span>{e.leftOn && <> <Badge tone={e.left ? 'neutral' : 'warn'}>{t(e.left ? 'pr.leftOn' : 'pr.leavesOn', { d: e.leftOn })}</Badge></>}</th><td><bdi>{e.branch}</bdi></td><td dir="ltr">{e.joinedOn}</td>
            <td>{e.payMethod === 'CASH' ? t('pr.CASH') : <><bdi>{e.bankName}</bdi> <span dir="ltr">••{e.accountLast4}</span></>}</td>
            <td><span dir="ltr">{e.salary ? money(e.salary) : '—'}</span>{e.next && <><br /><span className="muted">{t('pr.nextPay', { a: money(e.next.amount), m: e.next.fromMonth })}</span></>}</td>
            <td><button className="link" aria-label={t('pr.salaryOf', { name: e.fullName })} onClick={() => setPay(e)}>{t('pr.salary')}</button>{prep && <> <button className="link" aria-label={t('pr.editOf', { name: e.fullName })} onClick={() => setForm(e)}>{t('pr.edit')}</button></>}</td></tr>))}</tbody></table></div>
      {form && <EmployeeSheet of={form === 'new' ? null : form} currency={d.currency} onClose={() => setForm(null)} onDone={() => { setForm(null); void load(); }} />}
      {pay && <SalarySheet of={pay} currency={d.currency} onClose={() => setPay(null)} onDone={() => void load()} />}
    </section>
  );
}

function EmployeeSheet({ of, currency, onClose, onDone }: { of: Employee | null; currency: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { property, properties } = useAuth(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ fullName: of?.fullName ?? '', jobTitle: of?.jobTitle ?? '', branchId: of?.branchId ?? property!.id, joinedOn: of?.joinedOn ?? property!.businessDate, leftOn: of?.leftOn ?? '', phone: of?.phone ?? '', payMethod: of?.payMethod ?? 'CASH', bankName: of?.bankName ?? '', accountTitle: of?.accountTitle ?? '', accountNumber: '', note: of?.note ?? '', userId: of?.userId ?? '', salary: '' });
  const [logins, setLogins] = useState<Array<{ id: string; name: string; employeeId: string | null }> | null>(null);
  useEffect(() => { void api<{ items: Array<{ id: string; name: string; employeeId: string | null }> }>('GET', '/v1/payroll/logins').then((r) => setLogins(r.items), () => undefined); }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const bank = f.payMethod === 'BANK'; const tidy = tidyIban(f.accountNumber); const badIban = /^PK/.test(tidy) && !ibanValid(tidy);
  const ok = f.fullName.trim().length >= 2 && f.jobTitle.trim().length >= 2 && !!f.joinedOn && (of || Number(f.salary) > 0) && (!bank || (f.bankName.trim() && (f.accountNumber.trim() || of?.accountLast4) && !badIban));
  const save = async () => {
    const { salary, leftOn, accountNumber, userId, ...rest } = f; const body = { ...rest, ...(logins ? { userId: userId || null } : {}), ...(bank && accountNumber.trim() ? { accountNumber } : {}) };
    if (await run(() => (of ? api('PUT', `/v1/payroll/employees/${of.id}`, { ...body, leftOn: leftOn || null }) : api('POST', '/v1/payroll/employees', { ...body, salary })))) onDone();
  };
  return (
    <Sheet sticky title={of ? `${of.number} · ${of.fullName}` : t('pr.add')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok) void save(); }}>
        <label>{t('pr.fullName')}<input value={f.fullName} onChange={set('fullName')} maxLength={120} autoComplete="off" /></label>
        <div className="grid2"><label>{t('pr.job')}<input value={f.jobTitle} onChange={set('jobTitle')} maxLength={80} list="pr-jobs" autoComplete="off" /></label><datalist id="pr-jobs">{JOBS.map((j) => <option key={j} value={j} />)}</datalist>
          <label>{t('pr.branch')}<select value={f.branchId} onChange={set('branchId')}>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}{!properties.some((p) => p.id === f.branchId) && <option value={f.branchId}>{of?.branch}</option>}</select></label></div>
        <div className="grid2"><label>{t('pr.joined')}<input type="date" value={f.joinedOn} onChange={set('joinedOn')} dir="ltr" /></label><label>{t('pr.phone')}<input value={f.phone} onChange={set('phone')} maxLength={30} inputMode="tel" autoComplete="off" dir="ltr" /></label></div>
        {logins && <><label>{t('pr.login')}<select value={f.userId} onChange={set('userId')}><option value="">{t('pr.noLogin')}</option>{logins.map((u) => { const other = !!u.employeeId && u.employeeId !== of?.id; return <option key={u.id} value={u.id} disabled={other}>{other ? t('pr.loginOf', { n: u.name }) : u.name}</option>; })}</select></label><p className="muted small">{t('pr.loginHelp')}</p></>}
        {!of && <label>{t('pr.monthlySalary', { c: currency })}<input inputMode="decimal" value={f.salary} onChange={(e) => setF({ ...f, salary: clean(e.target.value) })} dir="ltr" /></label>}
        <label>{t('pr.paidBy')}<select value={f.payMethod} onChange={(e) => setF({ ...f, payMethod: e.target.value as 'CASH' | 'BANK' })}><option value="CASH">{t('pr.CASH')}</option><option value="BANK">{t('pr.BANK')}</option></select></label>
        {bank && <><div className="grid2"><label>{t('pr.bank')}<input value={f.bankName} onChange={set('bankName')} maxLength={80} autoComplete="off" /></label><label>{t('pr.accTitle')}<input value={f.accountTitle} onChange={set('accountTitle')} maxLength={120} autoComplete="off" /></label></div>
          <label>{t('pr.accNo')}<input value={f.accountNumber} onChange={set('accountNumber')} maxLength={44} autoComplete="off" dir="ltr" placeholder={of?.accountLast4 ? `••••${of.accountLast4}` : ''} /></label>
          {of?.accountLast4 && <p className="muted small">{t('pr.accKeep')}</p>}{badIban && <p className="error" role="alert">{t('pr.badIban')}</p>}</>}
        <label>{t('pr.note')}<input value={f.note} onChange={set('note')} maxLength={300} /></label>
        {of && <><label>{t('pr.lastDay')}<input type="date" value={f.leftOn} min={f.joinedOn} onChange={set('leftOn')} dir="ltr" /></label><p className="muted small">{t('pr.lastDayHelp')}</p></>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('pr.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** What someone is paid, month by month, and a new salary from a chosen month. Old lines are never changed. */
function SalarySheet({ of, currency, onClose, onDone }: { of: Employee; currency: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction();
  const [rows, setRows] = useState<Salary[] | null>(null); const [f, setF] = useState({ fromMonth: property!.businessDate.slice(0, 7), amount: '', reason: '' });
  const load = async () => { const r = await run(() => api<{ items: Salary[] }>('GET', `/v1/payroll/employees/${of.id}/salaries`)); if (r) setRows(r.items); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  return (
    <Sheet title={t('pr.salaryOf', { name: of.fullName })} onClose={onClose}>
      <div className="stack">
        {!rows ? !problem && <Spinner /> : <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('pr.from')}</th><th scope="col">{t('pr.salary')}</th><th scope="col">{t('pr.why')}</th><th scope="col">{t('pr.by')}</th></tr></thead>
          <tbody>{rows.map((s) => <tr key={s.id} className={s.replaced ? 'muted' : ''}><th scope="row" dir="ltr">{s.fromMonth}</th><td dir="ltr">{s.replaced ? <s>{money(s.amount)}</s> : money(s.amount)}</td><td><bdi>{s.reason}</bdi>{s.replaced && <> <Badge tone="neutral">{t('pr.replaced')}</Badge></>}</td><td><bdi>{s.by}</bdi></td></tr>)}</tbody></table></div>}
        {can('payroll.prepare') && !of.left && <form className="card inner stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', `/v1/payroll/employees/${of.id}/salaries`, f))) { setF({ ...f, amount: '', reason: '' }); void load(); onDone(); } }}>
          <h3>{t('pr.change')}</h3><p className="muted small">{t('pr.changeHelp')}</p>
          <div className="grid2"><label>{t('pr.monthlySalary', { c: currency })}<input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: clean(e.target.value) })} dir="ltr" /></label><label>{t('pr.from')}<input type="month" value={f.fromMonth} onChange={(e) => setF({ ...f, fromMonth: e.target.value })} dir="ltr" /></label></div>
          <label>{t('pr.why')}<input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} maxLength={200} placeholder={t('pr.whyPh')} /></label>
          <div className="actions"><button className="primary" type="submit" disabled={busy || !(Number(f.amount) > 0) || !f.fromMonth || f.reason.trim().length < 3}>{t('pr.saveSalary')}</button></div>
        </form>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
      </div>
    </Sheet>
  );
}

/** The ledger accounts payroll needs, and one button that adds the ones that are missing. */
export function PayrollAccounts() {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const [d, setD] = useState<Accounts | null>(null);
  const load = async () => { const r = await run(() => api<Accounts>('GET', '/v1/payroll/accounts')); if (r) setD(r); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  const missing = d?.items.some((a) => a.status === 'MISSING');
  return (
    <section className="stack">
      <h2>{t('pr.accounts')}</h2><p className="muted">{t('pr.accountsHelp')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!d ? !problem && <Spinner /> : <>
        {d.ready && <p className="okbox" role="status">{t('pr.accountsReady')}</p>}
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('pr.code')}</th><th scope="col">{t('pr.account')}</th><th scope="col">{t('pr.status')}</th></tr></thead>
          <tbody>{d.items.map((a) => <tr key={a.code}><th scope="row" dir="ltr">{a.code}</th><td><bdi>{a.name}</bdi></td><td><Badge tone={a.status === 'READY' ? 'clean' : a.status === 'MISSING' ? 'warn' : 'urgent'}>{t(`pr.as.${a.status}`)}</Badge></td></tr>)}</tbody></table></div>
        {missing && (can('finance.setup') ? <div className="actions"><button className="primary" disabled={busy} onClick={async () => { if (await run(() => withStepUp(() => api('POST', '/v1/payroll/accounts')))) void load(); }}>{t('pr.addAccounts')}</button></div> : <p className="muted">{t('pr.askSetup')}</p>)}
      </>}
      <PayrollRules />
    </section>
  );
}

/** The owner's rules for turning attendance into pay: the normal working day and the overtime rate. Empty: overtime is counted, not paid. */
function PayrollRules() {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const edit = can('payroll.approve');
  const [f, setF] = useState<{ hours: string; percent: string } | null>(null); const [saved, setSaved] = useState(false);
  useEffect(() => { void run(() => api<{ workDayMinutes: number | null; overtimePercent: number | null }>('GET', '/v1/payroll/settings')).then((r) => { if (r) setF({ hours: r.workDayMinutes ? String(r.workDayMinutes / 60) : '', percent: r.overtimePercent ? String(r.overtimePercent) : '' }); }); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  if (!f) return null;
  const h = f.hours.trim() === '' ? null : Number(f.hours); const p = f.percent.trim() === '' ? null : Number(f.percent);
  const ok = (h === null || (h >= 1 && h <= 16 && Number.isInteger(h * 4))) && (p === null || (Number.isInteger(p) && p >= 50 && p <= 400));
  const save = async () => { setSaved(false); if (await run(() => withStepUp(() => api('PUT', '/v1/payroll/settings', { workDayMinutes: h === null ? null : Math.round(h * 60), overtimePercent: p })))) setSaved(true); };
  return (
    <>
      <h3>{t('pr.rules')}</h3><p className="muted">{t('pr.rulesHelp')}</p>
      <div className="grid2">
        <label>{t('pr.workDay')}<input inputMode="decimal" value={f.hours} placeholder="8" disabled={!edit} onChange={(e) => { setSaved(false); setF({ ...f, hours: clean(e.target.value) }); }} dir="ltr" /></label>
        <label>{t('pr.otRate')}<input inputMode="numeric" value={f.percent} placeholder="200" disabled={!edit} onChange={(e) => { setSaved(false); setF({ ...f, percent: e.target.value.replace(/\D/g, '') }); }} dir="ltr" /><span className="muted small">{t('pr.otExample')}</span></label>
      </div>
      {h !== null && p === null && <p className="muted small">{t('pr.otNotPaid')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {edit ? <div className="actions"><button className="primary" disabled={busy || !ok} onClick={() => void save()}>{saved ? `✓ ${t('bg.saved')}` : t('pr.rulesSave')}</button></div> : <p className="muted small">{t('pr.rulesOnlyApprover')}</p>}
    </>
  );
}
