import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth } from '../state.js';
import { ErrorLine, Spinner } from '../ui/kit.js';
import { saveFile, type FileOut } from './file.js';
import { money } from './Payroll.js';
import './payslips.css';

const COLS = ['salaries', 'bonus', 'eid', 'sales', 'cost', 'advance', 'tax', 'net', 'due'] as const;
type Sums = Record<(typeof COLS)[number], string>;
interface Report { currency: string; from: string; to: string; total: Sums; people: number; months: Array<Sums & { month: string; branch: string; people: number }>; persons: Array<Sums & { id: string; number: string; name: string; jobTitle: string; branch: string }> }

/** What the salaries came to: by month and branch, and by person. */
export function PayrollReports() {
  const { t } = useT(); const { property, properties } = useAuth(); const { busy, problem, run } = useAction(); const now = property!.businessDate.slice(0, 7);
  // Pakistan's tax year starts in July, and that is what a yearly salary statement is for
  const [from, setFrom] = useState(`${Number(now.slice(0, 4)) - (now.slice(5) < '07' ? 1 : 0)}-07`); const [to, setTo] = useState(now); const [branch, setBranch] = useState(''); const [d, setD] = useState<Report | null>(null);
  const q = new URLSearchParams({ from, to, ...(branch ? { branchId: branch } : {}) }).toString(); const ok = !!from && !!to && from <= to;
  useEffect(() => { if (!ok) return; let live = true; void run(() => api<Report>('GET', `/v1/payroll/reports?${q}`)).then((r) => { if (live && r) setD(r); }); return () => { live = false; }; /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [q]);
  const cols = d ? COLS.filter((k) => k === 'cost' || k === 'net' || Number(d.total[k]) !== 0) : [];       // a column nobody has anything in is left out
  const heads = cols.map((k) => <th key={k} scope="col" className="num">{t(`pr.r.${k}` as Key)}</th>); const cells = (s: Sums) => cols.map((k) => <td key={k} className="num" dir="ltr">{k === 'cost' || k === 'net' ? <strong>{money(s[k])}</strong> : money(s[k])}</td>);
  return (
    <section className="stack books pr-report">
      <div className="row between wrap"><h2>{t('pr.reports')}</h2><div className="row wrap no-print"><button disabled={!d?.months.length} onClick={() => window.print()}>{t('bk.print')}</button><button disabled={busy || !ok || !d?.months.length} onClick={async () => { const r = await run(() => api<FileOut>('GET', `/v1/payroll/reports/file?${q}`)); if (r) saveFile(r); }}>{t('pr.excel')}</button></div></div>
      <p className="muted">{t('pr.reportsHelp')}</p>
      <div className="grid2"><label>{t('pr.fromMonth')}<input type="month" value={from} max={to} onChange={(e) => setFrom(e.target.value)} dir="ltr" /></label><label>{t('pr.toMonth')}<input type="month" value={to} min={from} onChange={(e) => setTo(e.target.value)} dir="ltr" /></label>
        <label>{t('pr.branch')}<select value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">{t('pr.allBranches')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label></div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!d ? !problem && <Spinner /> : !d.months.length ? <p className="muted">{t('pr.nothingYet')}</p> : <>
        <div className="kpis">{([['pr.r.cost', d.total.cost], ['pr.r.net', d.total.net], ['pr.r.due', d.total.due]] as Array<[Key, string]>).map(([k, v]) => <div key={k} className="kpi static"><strong dir="ltr">{money(v)}</strong><span>{t(k)}</span></div>)}</div>
        <h3>{t('pr.byMonth')}</h3><div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('pr.month')}</th><th scope="col">{t('pr.branch')}</th><th scope="col" className="num">{t('pr.people')}</th>{heads}</tr></thead>
          <tbody>{d.months.map((m) => <tr key={m.month + m.branch}><th scope="row" className="nowrap" dir="ltr">{m.month}</th><td><bdi>{m.branch}</bdi></td><td className="num">{m.people}</td>{cells(m)}</tr>)}</tbody><tfoot><tr><th scope="row" colSpan={2}>{t('pr.allTotal')}</th><td className="num">{d.people}</td>{cells(d.total)}</tr></tfoot></table></div>
        <h3>{t('pr.byPerson')}</h3><div className="tablewrap"><table className="nighttable small books-table"><thead><tr><th scope="col">{t('pr.name')}</th><th scope="col">{t('pr.branch')}</th>{heads}</tr></thead>
          <tbody>{d.persons.map((p) => <tr key={p.id}><th scope="row"><bdi>{p.name}</bdi><br /><span className="muted"><bdi>{p.jobTitle}</bdi></span></th><td><bdi>{p.branch}</bdi></td>{cells(p)}</tr>)}</tbody><tfoot><tr><th scope="row" colSpan={2}>{t('pr.allTotal')}</th>{cells(d.total)}</tr></tfoot></table></div></>}
    </section>
  );
}
