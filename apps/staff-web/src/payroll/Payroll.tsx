import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { homeCountry } from '../lib/home.js';
import { ibanValid, tidyIban } from '../lib/iban.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

interface Employee {
  id: string; number: string; fullName: string; jobTitle: string; branchId: string; branch: string; joinedOn: string; leftOn: string | null; left: boolean; phone: string | null;
  payMethod: 'CASH' | 'BANK'; bankName: string | null; accountTitle: string | null; accountLast4: string | null; note: string | null; userId: string | null; login: string | null; department: string | null; employmentType: Employment; contractEndsOn: string | null; cardExpired: boolean; /** the picture now kept: a new picture has a new id */ photo: string | null; salary: string | null; next: { fromMonth: string; amount: string } | null;
}
type Employment = 'PERMANENT' | 'CONTRACT' | 'PROBATION' | 'DAILY_WAGE';
const KINDS = ['PHOTO', 'CNIC_FRONT', 'CNIC_BACK'] as const; type Kind = (typeof KINDS)[number];
interface Contact { name: string; relationship: string; phone: string }
/** The rest of one person's record: read only when the form is opened, because it holds the identity card number in full. */
interface Detail {
  fatherName: string | null; dateOfBirth: string | null; gender: string | null; maritalStatus: string | null; bloodGroup: string | null; cnic: string | null; cnicExpiry: string | null; email: string | null;
  address: string | null; city: string | null; district: string | null; village: string | null; department: string | null; employmentType: Employment; contractEndsOn: string | null; workingDays: number | null;
  emergencyContacts: Array<{ name: string; relationship: string | null; phone: string }>; files: Kind[];
}
interface List { currency: string; items: Employee[]; active: number; monthly: string }
interface Salary { id: string; fromMonth: string; amount: string; reason: string; by: string | null; at: string; replaced: boolean }
interface Accounts { ready: boolean; items: Array<{ code: string; name: string; status: 'READY' | 'MISSING' | 'UNUSABLE' }> }

export const clean = (v: string) => v.replace(/[^\d.]/g, '');
export const money = (v: string) => { const [i, d] = v.split('.'); return `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${d && d !== '00' ? `.${d}` : ''}`; };
const DEPARTMENTS = ['Front office', 'Housekeeping', 'Kitchen', 'Restaurant', 'Security', 'Maintenance', 'Accounts', 'Sales', 'Management'];
const RELATIONS = ['Father', 'Mother', 'Brother', 'Sister', 'Husband', 'Wife', 'Son', 'Daughter', 'Friend'];
const EMPLOYMENT: Employment[] = ['PERMANENT', 'CONTRACT', 'PROBATION', 'DAILY_WAGE'];
const BLOOD = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];
const MAX_CONTACTS = 5; const blank = (): Contact => ({ name: '', relationship: '', phone: '' });
const fileUrl = (id: string, kind: Kind) => `/v1/payroll/employees/${id}/files/${kind}`;
/** A Pakistani card number the way it is printed: 35202-1234567-1. Anything else is left as typed. */
export const cardNumber = (v: string) => { const d = v.replace(/[\s-]/g, ''); return /^\d{13}$/.test(d) ? `${d.slice(0, 5)}-${d.slice(5, 12)}-${d.slice(12)}` : v; };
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
  const rows = d.items.filter((e) => (left || !e.left) && (!branch || e.branchId === branch) && (!find || `${e.fullName} ${e.jobTitle} ${e.department ?? ''} ${e.number}`.toLowerCase().includes(find)));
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
          <tr key={e.id}><td dir="ltr">{e.number}</td><th scope="row"><span className="pr-who">{e.photo && <img className="pr-face" src={`${fileUrl(e.id, 'PHOTO')}?size=small&v=${e.photo}`} alt="" loading="lazy" />}<span><bdi>{e.fullName}</bdi><br /><span className="muted"><bdi>{e.jobTitle}</bdi>{e.department && <> · <bdi>{e.department}</bdi></>}</span></span></span>{e.employmentType !== 'PERMANENT' && <> <Badge tone="neutral">{t(`pr.et.${e.employmentType}`)}</Badge></>}{e.cardExpired && !e.left && <> <Badge tone="warn">{t('pr.cardExpired', { id: homeCountry() === 'PK' ? 'CNIC' : t('pr.idCard') })}</Badge></>}{e.leftOn && <> <Badge tone={e.left ? 'neutral' : 'warn'}>{t(e.left ? 'pr.leftOn' : 'pr.leavesOn', { d: e.leftOn })}</Badge></>}</th><td><bdi>{e.branch}</bdi></td><td dir="ltr">{e.joinedOn}</td>
            <td>{e.payMethod === 'CASH' ? t('pr.CASH') : <><bdi>{e.bankName}</bdi> <span dir="ltr">••{e.accountLast4}</span></>}</td>
            <td><span dir="ltr">{e.salary ? money(e.salary) : '—'}</span>{e.next && <><br /><span className="muted">{t('pr.nextPay', { a: money(e.next.amount), m: e.next.fromMonth })}</span></>}</td>
            <td><button className="link" aria-label={t('pr.salaryOf', { name: e.fullName })} onClick={() => setPay(e)}>{t('pr.salary')}</button>{prep && <> <button className="link" aria-label={t('pr.editOf', { name: e.fullName })} onClick={() => setForm(e)}>{t('pr.edit')}</button></>}</td></tr>))}</tbody></table></div>
      {form && <EmployeeSheet of={form === 'new' ? null : form} currency={d.currency} onClose={() => setForm(null)} onDone={() => { setForm(null); void load(); }} />}
      {pay && <SalarySheet of={pay} currency={d.currency} onClose={() => setPay(null)} onDone={() => void load()} />}
    </section>
  );
}

/** One picture slot: what is kept now, a new one to keep, or the wish to take the kept one away. Nothing is sent until the form is saved. */
function Picture({ label, kind, id, has, value, onChange }: { label: string; kind: Kind; id: string | null; has: boolean; value: File | 'remove' | null; onChange: (v: File | 'remove' | null) => void }) {
  const { t } = useT(); const [broken, setBroken] = useState(false);
  const fresh = useMemo(() => (value instanceof File && value.type.startsWith('image/') ? URL.createObjectURL(value) : null), [value]);
  useEffect(() => () => { if (fresh) URL.revokeObjectURL(fresh); }, [fresh]);
  const kept = id && has && value === null ? fileUrl(id, kind) : null; const src = fresh ?? (broken ? null : kept);
  return (
    <div className="pr-pic">
      <span className="pr-pic-frame">{src ? <img src={src} alt="" onError={() => setBroken(true)} /> : <span className="muted small" aria-hidden="true">{value instanceof File ? 'PDF' : '—'}</span>}</span>
      <label>{label}<input type="file" accept={kind === 'PHOTO' ? 'image/jpeg,image/png,image/webp' : 'image/jpeg,image/png,image/webp,application/pdf'} onChange={(e) => { const x = e.target.files?.[0]; e.target.value = ''; if (x) { setBroken(false); onChange(x); } }} /></label>
      <span className="row wrap small">
        {value instanceof File && <span className="muted"><bdi>{value.name}</bdi></span>}
        {kept && <a href={kept} target="_blank" rel="noreferrer">{t('pr.picView')}</a>}
        {value === 'remove' ? <><span className="muted">{t('pr.picGoes')}</span> <button type="button" className="link" onClick={() => onChange(null)}>{t('pr.picKeep')}</button></>
          : (value || has) && <button type="button" className="link" aria-label={`${t('pr.picRemove')}: ${label}`} onClick={() => onChange(value instanceof File ? null : 'remove')}>{t('pr.picRemove')}</button>}
      </span>
    </div>
  );
}

function EmployeeSheet({ of, currency, onClose, onDone }: { of: Employee | null; currency: string; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { property, properties } = useAuth(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({
    fullName: of?.fullName ?? '', jobTitle: of?.jobTitle ?? '', branchId: of?.branchId ?? property!.id, joinedOn: of?.joinedOn ?? property!.businessDate, leftOn: of?.leftOn ?? '', phone: of?.phone ?? '', payMethod: of?.payMethod ?? 'CASH', bankName: of?.bankName ?? '', accountTitle: of?.accountTitle ?? '', accountNumber: '', note: of?.note ?? '', userId: of?.userId ?? '', salary: '',
    fatherName: '', dateOfBirth: '', gender: '', maritalStatus: '', bloodGroup: '', cnic: '', cnicExpiry: '', email: '', address: '', city: '', district: '', village: '', department: of?.department ?? '', employmentType: of?.employmentType ?? 'PERMANENT' as Employment, contractEndsOn: of?.contractEndsOn ?? '', workingDays: '',
  });
  const [logins, setLogins] = useState<Array<{ id: string; name: string; employeeId: string | null }> | null>(null);
  useEffect(() => { void api<{ items: Array<{ id: string; name: string; employeeId: string | null }> }>('GET', '/v1/payroll/logins').then((r) => setLogins(r.items), () => undefined); }, []);
  const [contacts, setContacts] = useState<Contact[]>([blank()]); const [has, setHas] = useState<Kind[]>([]); const [pics, setPics] = useState<Record<Kind, File | 'remove' | null>>({ PHOTO: null, CNIC_FRONT: null, CNIC_BACK: null });
  const [ready, setReady] = useState(!of); const [made, setMade] = useState<string | null>(null);        // a new person whose record is saved but whose pictures are not yet
  const [saved, setSaved] = useState(false); const [picFailed, setPicFailed] = useState(false); const close = saved ? onDone : onClose;        // once the record is saved, closing the form reads the list again
  useEffect(() => {
    if (!of) return;
    void run(() => api<Detail>('GET', `/v1/payroll/employees/${of.id}`)).then((d) => {
      if (!d) return;
      setF((x) => ({ ...x, fatherName: d.fatherName ?? '', dateOfBirth: d.dateOfBirth ?? '', gender: d.gender ?? '', maritalStatus: d.maritalStatus ?? '', bloodGroup: d.bloodGroup ?? '', cnic: d.cnic ? cardNumber(d.cnic) : '', cnicExpiry: d.cnicExpiry ?? '', email: d.email ?? '',
        address: d.address ?? '', city: d.city ?? '', district: d.district ?? '', village: d.village ?? '', department: d.department ?? '', employmentType: d.employmentType, contractEndsOn: d.contractEndsOn ?? '', workingDays: d.workingDays ? String(d.workingDays) : '' }));
      setContacts(d.emergencyContacts.length ? d.emergencyContacts.map((c) => ({ name: c.name, relationship: c.relationship ?? '', phone: c.phone })) : [blank()]); setHas(d.files); setReady(true);
    });
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, []);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const contact = (n: number, k: keyof Contact) => (e: { target: { value: string } }) => setContacts(contacts.map((c, i) => (i === n ? { ...c, [k]: e.target.value } : c)));
  const id = of?.id ?? made; const ID = homeCountry() === 'PK' ? 'CNIC' : t('pr.idCard'); const ends = f.employmentType === 'CONTRACT' || f.employmentType === 'PROBATION';
  const bank = f.payMethod === 'BANK'; const tidy = tidyIban(f.accountNumber); const badIban = /^PK/.test(tidy) && !ibanValid(tidy);
  const called = contacts.filter((c) => c.name.trim() || c.phone.trim() || c.relationship.trim()); const badContact = called.some((c) => c.name.trim().length < 2 || c.phone.trim().length < 5);
  const badCard = !!f.cnic.trim() && !/^[A-Za-z0-9]{5,20}$/.test(f.cnic.replace(/[\s-]/g, '')); const badBirth = !!f.dateOfBirth && !!f.joinedOn && f.dateOfBirth >= f.joinedOn;
  const ok = f.fullName.trim().length >= 2 && f.jobTitle.trim().length >= 2 && !!f.joinedOn && (id || Number(f.salary) > 0) && (!bank || (f.bankName.trim() && (f.accountNumber.trim() || of?.accountLast4 || made) && !badIban)) && !badContact && !badCard && !badBirth;
  const save = async () => {
    const { salary, leftOn, accountNumber, userId, workingDays, contractEndsOn, ...rest } = f;
    const body = { ...rest, ...(logins ? { userId: userId || null } : {}), ...(bank && accountNumber.trim() ? { accountNumber } : {}), workingDays: workingDays ? Number(workingDays) : null, contractEndsOn: ends ? contractEndsOn : '', emergencyContacts: called.map((c) => ({ name: c.name.trim(), relationship: c.relationship.trim() || null, phone: c.phone.trim() })) };
    let to = id; setPicFailed(false);
    if (to) { if (!(await run(() => api('PUT', `/v1/payroll/employees/${to}`, { ...body, leftOn: leftOn || null })))) return; }
    else { const r = await run(() => api<{ id: string }>('POST', '/v1/payroll/employees', { ...body, salary })); if (!r) return; to = r.id; setMade(r.id); }
    setSaved(true);
    // the pictures go after the record: if one fails, the record stays and the form says which
    for (const k of KINDS) {
      const p = pics[k]; if (!p) continue;
      const sent = await run(() => { if (p === 'remove') return api('DELETE', fileUrl(to!, k)); const fd = new FormData(); fd.append('file', p); return api('POST', fileUrl(to!, k), fd); });
      if (!sent) { setPicFailed(true); return; } setPics((x) => ({ ...x, [k]: null })); setHas((h) => (p === 'remove' ? h.filter((x) => x !== k) : [...new Set([...h, k])]));
    }
    onDone();
  };
  const pic = (k: Kind, label: string) => <Picture label={label} kind={k} id={id} has={has.includes(k)} value={pics[k]} onChange={(v) => setPics({ ...pics, [k]: v })} />;
  return (
    <Sheet sticky title={of ? `${of.number} · ${of.fullName}` : t('pr.add')} onClose={close}>
      {!ready ? (problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />) : <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok) void save(); }}>
        <fieldset className="guestcard"><legend>{t('pr.sec.person')}</legend>
          <div className="grid2"><label>{t('pr.fullName')}<input value={f.fullName} onChange={set('fullName')} maxLength={120} autoComplete="off" /></label><label>{t('pr.father')}<input value={f.fatherName} onChange={set('fatherName')} maxLength={120} autoComplete="off" /></label></div>
          <div className="grid2"><label>{t('pr.dob')}<input type="date" value={f.dateOfBirth} max={f.joinedOn} onChange={set('dateOfBirth')} dir="ltr" /></label>
            <label>{t('pr.gender')}<select value={f.gender} onChange={set('gender')}><option value="">—</option>{(['MALE', 'FEMALE', 'OTHER'] as const).map((g) => <option key={g} value={g}>{t(`pr.g.${g}`)}</option>)}</select></label></div>
          {badBirth && <p className="error" role="alert">{t('err.BIRTH_DATE_INVALID')}</p>}
          <div className="grid2"><label>{t('pr.marital')}<select value={f.maritalStatus} onChange={set('maritalStatus')}><option value="">—</option>{(['SINGLE', 'MARRIED', 'WIDOWED', 'DIVORCED'] as const).map((g) => <option key={g} value={g}>{t(`pr.ms.${g}`)}</option>)}</select></label>
            <label>{t('pr.blood')}<select value={f.bloodGroup} onChange={set('bloodGroup')} dir="ltr"><option value="">—</option>{BLOOD.map((g) => <option key={g} value={g}>{g}</option>)}</select></label></div>
          {pic('PHOTO', t('pr.photo'))}
        </fieldset>
        <fieldset className="guestcard"><legend>{t('pr.sec.card')}</legend>
          <div className="grid2"><label>{t('pr.cnic', { id: ID })}<input value={f.cnic} onChange={(e) => setF({ ...f, cnic: cardNumber(e.target.value) })} maxLength={26} autoComplete="off" dir="ltr" placeholder={homeCountry() === 'PK' ? '35202-1234567-1' : ''} /></label>
            <label>{t('pr.cnicExpiry', { id: ID })}<input type="date" value={f.cnicExpiry} onChange={set('cnicExpiry')} dir="ltr" /></label></div>
          {badCard && <p className="error" role="alert">{t('pr.badCard', { id: ID })}</p>}
          <div className="grid2">{pic('CNIC_FRONT', t('pr.cnicFront', { id: ID }))}{pic('CNIC_BACK', t('pr.cnicBack', { id: ID }))}</div>
          <p className="muted small">{t('pr.picHelp')}</p>
        </fieldset>
        <fieldset className="guestcard"><legend>{t('pr.sec.contact')}</legend>
          <div className="grid2"><label>{t('pr.phone')}<input value={f.phone} onChange={set('phone')} maxLength={30} inputMode="tel" autoComplete="off" dir="ltr" /></label><label>{t('pr.email')}<input type="email" value={f.email} onChange={set('email')} maxLength={160} autoComplete="off" dir="ltr" /></label></div>
          <label>{t('pr.address')}<input value={f.address} onChange={set('address')} maxLength={300} autoComplete="off" /></label>
          <div className="grid2"><label>{t('pr.city')}<input value={f.city} onChange={set('city')} maxLength={80} autoComplete="off" /></label><label>{t('pr.district')}<input value={f.district} onChange={set('district')} maxLength={80} autoComplete="off" /></label></div>
          <label>{t('pr.village')}<input value={f.village} onChange={set('village')} maxLength={80} autoComplete="off" /></label>
        </fieldset>
        <fieldset className="guestcard"><legend>{t('pr.sec.emergency')}</legend>
          <p className="muted small">{t('pr.ecHelp')}</p>
          {contacts.map((c, n) => <div key={n} className="pr-contact" role="group" aria-label={t('pr.ecN', { n: n + 1 })}>
            <label>{t('pr.ecName')}<input value={c.name} onChange={contact(n, 'name')} maxLength={120} autoComplete="off" /></label>
            <label>{t('pr.ecRel')}<input value={c.relationship} onChange={contact(n, 'relationship')} maxLength={60} list="pr-relations" autoComplete="off" /></label>
            <label>{t('pr.ecPhone')}<input value={c.phone} onChange={contact(n, 'phone')} maxLength={30} inputMode="tel" autoComplete="off" dir="ltr" /></label>
            {contacts.length > 1 && <button type="button" className="link" aria-label={t('pr.ecRemove', { n: n + 1 })} onClick={() => setContacts(contacts.filter((_, i) => i !== n))}>{t('pr.picRemove')}</button>}
          </div>)}
          <datalist id="pr-relations">{RELATIONS.map((r) => <option key={r} value={r} />)}</datalist>
          {badContact && <p className="error" role="alert">{t('pr.ecBad')}</p>}
          {contacts.length < MAX_CONTACTS && <div><button type="button" onClick={() => setContacts([...contacts, blank()])}>{t('pr.ecAdd')}</button></div>}
        </fieldset>
        <fieldset className="guestcard"><legend>{t('pr.sec.job')}</legend>
          <div className="grid2"><label>{t('pr.job')}<input value={f.jobTitle} onChange={set('jobTitle')} maxLength={80} list="pr-jobs" autoComplete="off" /></label><datalist id="pr-jobs">{JOBS.map((j) => <option key={j} value={j} />)}</datalist>
            <label>{t('pr.dept')}<input value={f.department} onChange={set('department')} maxLength={80} list="pr-depts" autoComplete="off" /></label><datalist id="pr-depts">{DEPARTMENTS.map((j) => <option key={j} value={j} />)}</datalist></div>
          <div className="grid2"><label>{t('pr.branch')}<select value={f.branchId} onChange={set('branchId')}>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}{!properties.some((p) => p.id === f.branchId) && <option value={f.branchId}>{of?.branch}</option>}</select></label>
            <label>{t('pr.joined')}<input type="date" value={f.joinedOn} onChange={set('joinedOn')} dir="ltr" /></label></div>
          <div className="grid2"><label>{t('pr.empType')}<select value={f.employmentType} onChange={(e) => setF({ ...f, employmentType: e.target.value as Employment })}>{EMPLOYMENT.map((x) => <option key={x} value={x}>{t(`pr.et.${x}`)}</option>)}</select></label>
            {ends ? <label>{t(f.employmentType === 'CONTRACT' ? 'pr.contractEnds' : 'pr.probationEnds')}<input type="date" value={f.contractEndsOn} min={f.joinedOn} onChange={set('contractEndsOn')} dir="ltr" /></label>
              : <label>{t('pr.workDays')}<select value={f.workingDays} onChange={set('workingDays')} dir="ltr"><option value="">—</option>{[1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>}</div>
          {ends && <label>{t('pr.workDays')}<select value={f.workingDays} onChange={set('workingDays')} dir="ltr"><option value="">—</option>{[1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>}
          {logins && <><label>{t('pr.login')}<select value={f.userId} onChange={set('userId')}><option value="">{t('pr.noLogin')}</option>{logins.map((u) => { const other = !!u.employeeId && u.employeeId !== id; return <option key={u.id} value={u.id} disabled={other}>{other ? t('pr.loginOf', { n: u.name }) : u.name}</option>; })}</select></label><p className="muted small">{t('pr.loginHelp')}</p></>}
          {of && <><label>{t('pr.lastDay')}<input type="date" value={f.leftOn} min={f.joinedOn} onChange={set('leftOn')} dir="ltr" /></label><p className="muted small">{t('pr.lastDayHelp')}</p></>}
        </fieldset>
        <fieldset className="guestcard"><legend>{t('pr.sec.pay')}</legend>
          {!id && <label>{t('pr.monthlySalary', { c: currency })}<input inputMode="decimal" value={f.salary} onChange={(e) => setF({ ...f, salary: clean(e.target.value) })} dir="ltr" /></label>}
          {of && <p className="muted small">{t('pr.salaryElsewhere')}</p>}
          <label>{t('pr.paidBy')}<select value={f.payMethod} onChange={(e) => setF({ ...f, payMethod: e.target.value as 'CASH' | 'BANK' })}><option value="CASH">{t('pr.CASH')}</option><option value="BANK">{t('pr.BANK')}</option></select></label>
          {bank && <><div className="grid2"><label>{t('pr.bank')}<input value={f.bankName} onChange={set('bankName')} maxLength={80} autoComplete="off" /></label><label>{t('pr.accTitle')}<input value={f.accountTitle} onChange={set('accountTitle')} maxLength={120} autoComplete="off" /></label></div>
            <label>{t('pr.accNo')}<input value={f.accountNumber} onChange={set('accountNumber')} maxLength={44} autoComplete="off" dir="ltr" placeholder={of?.accountLast4 ? `••••${of.accountLast4}` : ''} /></label>
            {of?.accountLast4 && <p className="muted small">{t('pr.accKeep')}</p>}{badIban && <p className="error" role="alert">{t('pr.badIban')}</p>}</>}
          <label>{t('pr.note')}<input value={f.note} onChange={set('note')} maxLength={300} /></label>
        </fieldset>
        {picFailed && <p className="muted" role="status">{t('pr.madeNoPics')}</p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={close}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('pr.save')}</button></div>
      </form>}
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
