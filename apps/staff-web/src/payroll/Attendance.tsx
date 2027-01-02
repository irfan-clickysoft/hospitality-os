import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Status = 'PRESENT' | 'HALF_DAY' | 'ABSENT' | 'OFF' | 'HOLIDAY' | 'PAID_LEAVE' | 'UNPAID_LEAVE';
const STATUSES: Status[] = ['PRESENT', 'HALF_DAY', 'ABSENT', 'OFF', 'HOLIDAY', 'PAID_LEAVE', 'UNPAID_LEAVE'];
const WORKED: Status[] = ['PRESENT', 'HALF_DAY'];
const TONE: Record<Status, 'clean' | 'warn' | 'urgent' | 'neutral' | 'inspected'> = { PRESENT: 'clean', HALF_DAY: 'warn', ABSENT: 'urgent', OFF: 'neutral', HOLIDAY: 'neutral', PAID_LEAVE: 'inspected', UNPAID_LEAVE: 'warn' };
interface Day { status: Status; timeIn: string | null; timeOut: string | null; breakMinutes: number; overtimeMinutes: number; source: 'DESK' | 'CLOCK' | 'DEVICE' | 'LEAVE'; note: string | null; leave: { number: string; kind: string } | null }
interface Totals { present: number; half: number; absent: number; off: number; holiday: number; paidLeave: number; unpaidLeave: number; unmarked: number; overtimeMinutes: number; unpaidDays: number }
interface Person { employeeId: string; number: string; name: string; jobTitle: string; joinedOn: string; leftOn: string | null; deviceCode: string | null; payRun: { number: string; status: string } | null; locked: boolean; days: Record<string, Day>; totals: Totals }
interface Month { month: string; today: string; days: string[]; settings: { workDayMinutes: number | null; overtimePercent: number | null }; leaveByRequest: boolean; people: Person[] }
interface Loaded { punches: number; skippedLines: number; people: number; days: number; keptByHand: number; locked: number; outsideEmployment: number; unknownNumbers: string[]; unknownCount: number }

const shift = (m: string, n: number) => { const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + n); return d.toISOString().slice(0, 7); };
const employed = (p: Person, d: string) => p.joinedOn <= d && (!p.leftOn || p.leftOn >= d);
const hours = (m: number) => (m / 60).toFixed(m % 60 ? 2 : 0).replace(/(\.\d)0$/, '$1');

/** Staff attendance at the branch: today's clocking, the month's sheet, and the attendance machine's file. The pay run takes unpaid days and overtime from it. */
export function Attendance() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction();
  const pid = property!.id; const mark = can('attendance.mark');
  const [month, setMonth] = useState(property!.businessDate.slice(0, 7)); const [d, setD] = useState<Month | null>(null);
  const [edit, setEdit] = useState<{ p: Person; day: string } | null>(null); const [loaded, setLoaded] = useState<Loaded | null>(null); const [done, setDone] = useState<string | null>(null);
  const load = async () => { const r = await run(() => api<Month>('GET', `/v1/properties/${pid}/attendance?month=${month}`)); if (r) setD(r); };
  useEffect(() => { setD(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [pid, month]);
  const dayName = (x: string, o: Intl.DateTimeFormatOptions) => new Date(`${x}T00:00:00Z`).toLocaleDateString(intlTag(locale), { ...o, timeZone: 'UTC' });
  const clock = async (p: Person, action: 'IN' | 'OUT') => { setDone(null); const r = await run(() => api<{ timeIn: string; timeOut: string | null }>('POST', `/v1/properties/${pid}/attendance/clock`, { employeeId: p.employeeId, action })); if (r) { setDone(t(action === 'IN' ? 'at.clockedIn' : 'at.clockedOut', { name: p.name, t: action === 'IN' ? r.timeIn : r.timeOut ?? '' })); void load(); } };
  const all = async (status: 'PRESENT' | 'OFF' | 'HOLIDAY', date: string) => { setDone(null); const r = await run(() => api<{ marked: number; locked: number }>('POST', `/v1/properties/${pid}/attendance/mark-all`, { date, status })); if (r) { setDone(t('at.markedAll', { n: r.marked })); void load(); } };
  if (!d) return <section className="stack"><h2>{t('at.title')}</h2>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  const today = d.days.includes(d.today) ? d.today : null; const here = today ? d.people.filter((p) => employed(p, today)) : [];
  const s = d.settings;
  return (
    <section className="stack">
      <h2>{t('at.title')}</h2><p className="muted">{t('at.help')}</p>
      <p className="muted small">{s.workDayMinutes ? (s.overtimePercent ? t('at.rules', { h: hours(s.workDayMinutes), p: s.overtimePercent }) : t('at.rulesNoPay', { h: hours(s.workDayMinutes) })) : t('at.noRules')}</p>
      {done && <p className="okbox" role="status">{done}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {today && here.length > 0 && <>
        <h3>{t('at.today', { d: dayName(today, { weekday: 'long', day: 'numeric', month: 'long' }) })}</h3>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('at.person')}</th><th scope="col">{t('at.status')}</th><th scope="col">{t('at.times')}</th>{mark && <th scope="col"><span className="sr-only">{t('at.actions')}</span></th>}</tr></thead>
          <tbody>{here.map((p) => { const x = p.days[today]; const inNow = !!x?.timeIn && !x.timeOut; return (
            <tr key={p.employeeId}><th scope="row"><bdi>{p.name}</bdi><br /><span className="muted"><bdi>{p.jobTitle}</bdi></span></th>
              <td>{x ? <Badge tone={TONE[x.status]}>{t(`at.s.${x.status}` as Key)}</Badge> : <span className="muted">{t('at.notMarked')}</span>}</td>
              <td dir="ltr">{x?.timeIn ? `${x.timeIn}–${x.timeOut ?? ''}` : ''}{x?.breakMinutes ? <span className="muted small"> ({t('at.breakOf', { h: hours(x.breakMinutes) })})</span> : null}</td>
              {mark && <td>{x?.leave ? <span className="muted small">{t('at.leaveLocked', { n: x.leave.number })}</span> : <div className="row wrap">{!x?.timeIn && <button disabled={busy || p.locked} onClick={() => void clock(p, 'IN')}>{t('at.clockIn')}</button>}{inNow && <button disabled={busy || p.locked} onClick={() => void clock(p, 'OUT')}>{t('at.clockOut')}</button>}<button className="link" disabled={p.locked} onClick={() => setEdit({ p, day: today })}>{t('at.edit')}</button></div>}</td>}
            </tr>); })}</tbody></table></div>
        {mark && here.some((p) => !p.days[today]) && <div className="row wrap"><span>{t('at.everyoneElse')}</span>{(['PRESENT', 'OFF', 'HOLIDAY'] as const).map((st) => <button key={st} disabled={busy} onClick={() => void all(st, today)}>{t(`at.s.${st}` as Key)}</button>)}</div>}
      </>}

      <div className="row"><button type="button" onClick={() => setMonth(shift(month, -1))} aria-label={t('at.prev')}>‹</button><h3 style={{ margin: 0 }}>{dayName(`${month}-01`, { month: 'long', year: 'numeric' })}</h3><button type="button" onClick={() => setMonth(shift(month, 1))} aria-label={t('at.next')}>›</button></div>
      {d.people.length === 0 ? <p className="muted">{t('at.nobody')}</p> : <>
        <p className="muted small">{STATUSES.map((st) => `${t(`at.l.${st}` as Key)} ${t(`at.s.${st}` as Key)}`).join(' · ')}</p>
        <div className="tablewrap att-wrap"><table className="nighttable small att-sheet"><thead><tr><th scope="col">{t('at.person')}</th>{d.days.map((x) => <th key={x} scope="col" className={x === d.today ? 'today' : ''} title={dayName(x, { weekday: 'long', day: 'numeric' })}>{Number(x.slice(8))}</th>)}
          <th scope="col" className="num">{t('at.t.present')}</th><th scope="col" className="num">{t('at.t.absent')}</th><th scope="col" className="num">{t('at.t.leave')}</th><th scope="col" className="num">{t('at.t.unmarked')}</th><th scope="col" className="num">{t('at.t.overtime')}</th><th scope="col" className="num">{t('at.t.unpaid')}</th></tr></thead>
          <tbody>{d.people.map((p) => (
            <tr key={p.employeeId}><th scope="row"><bdi>{p.name}</bdi>{p.payRun && <><br /><span className="muted small">{t(p.locked ? 'at.locked' : 'at.inRun', { n: p.payRun.number })}</span></>}</th>
              {d.days.map((x) => { const v = p.days[x]; const inJob = employed(p, x); const tip = v?.leave ? t('at.fromLeave', { kind: v.leave.kind, n: v.leave.number }) : v?.timeIn ? `${v.timeIn}–${v.timeOut ?? ''}${v.breakMinutes ? `, ${t('at.breakOf', { h: hours(v.breakMinutes) })}` : ''}` : undefined; const label = `${p.name}, ${dayName(x, { day: 'numeric', month: 'long' })}: ${v ? t(`at.s.${v.status}` as Key) : t('at.notMarked')}${v?.leave ? ` (${tip})` : ''}`; return (
                <td key={x} className={x === d.today ? 'today' : ''}>{!inJob ? '' : mark && !p.locked && !v?.leave && (x <= d.today || !v || !WORKED.includes(v.status)) ? <button className={`link att-cell ${v ? `att-${v.status}` : ''}`} aria-label={label} title={tip} onClick={() => setEdit({ p, day: x })}>{v ? t(`at.l.${v.status}` as Key) : '·'}</button> : <span className={`att-cell ${v ? `att-${v.status}` : ''}${v?.leave ? ' att-leave' : ''}`} aria-label={label} title={tip}>{v ? t(`at.l.${v.status}` as Key) : x <= d.today ? '·' : ''}</span>}</td>); })}
              <td className="num">{p.totals.present + p.totals.half / 2}</td><td className="num">{p.totals.absent}</td><td className="num">{p.totals.paidLeave + p.totals.unpaidLeave}</td>
              <td className="num">{p.totals.unmarked ? <Badge tone="warn">{p.totals.unmarked}</Badge> : 0}</td><td className="num" dir="ltr">{hours(p.totals.overtimeMinutes)}</td><td className="num"><strong>{p.totals.unpaidDays}</strong></td>
            </tr>))}</tbody></table></div>
        <p className="muted small">{t('at.sheetHelp')}{d.leaveByRequest ? ` ${t('at.leaveOnScreen')}` : ''}</p>
      </>}

      {mark && d.people.length > 0 && <Machine pid={pid} people={d.people} busy={busy} run={run} onLoaded={(r) => { setDone(null); setLoaded(r); void load(); }} onSaved={() => { setDone(null); void load(); }} loaded={loaded} />}
      {edit && <DayEditor pid={pid} p={edit.p} day={edit.day} today={d.today} byRequest={d.leaveByRequest} onClose={() => setEdit(null)} onDone={() => { setEdit(null); setDone(null); void load(); }} />}
    </section>
  );
}

function DayEditor({ pid, p, day, today, byRequest, onClose, onDone }: { pid: string; p: Person; day: string; today: string; byRequest: boolean; onClose: () => void; onDone: () => void }) {
  const { t, locale } = useT(); const { busy, problem, run } = useAction(); const v = p.days[day];
  const [f, setF] = useState({ status: v?.status ?? (day > today ? 'OFF' : 'PRESENT') as Status, timeIn: v?.timeIn ?? '', timeOut: v?.timeOut ?? '', overtime: v && v.overtimeMinutes ? String(v.overtimeMinutes) : '', note: v?.note ?? '' });
  const worked = WORKED.includes(f.status); const ahead = day > today;
  const save = async () => { const body = { status: f.status, ...(worked ? { timeIn: f.timeIn || null, timeOut: f.timeIn && f.timeOut ? f.timeOut : null, ...(f.overtime ? { overtimeMinutes: Number(f.overtime) } : {}) } : {}), note: f.note.trim() || null };
    if (await run(() => api('PUT', `/v1/properties/${pid}/attendance/days/${p.employeeId}/${day}`, body))) onDone(); };
  const clear = async () => { if (await run(() => api('DELETE', `/v1/properties/${pid}/attendance/days/${p.employeeId}/${day}`))) onDone(); };
  const when = new Date(`${day}T00:00:00Z`).toLocaleDateString(intlTag(locale), { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return (
    <Sheet sticky title={t('at.editOf', { name: p.name, d: when })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <fieldset><legend>{t('at.status')}</legend><div className="row wrap">{STATUSES.filter((st) => (!ahead || !['PRESENT', 'HALF_DAY', 'ABSENT'].includes(st)) && (st !== 'PAID_LEAVE' || !byRequest || v?.status === 'PAID_LEAVE')).map((st) => <label key={st} className="row"><input type="radio" name="status" checked={f.status === st} onChange={() => setF({ ...f, status: st })} />{t(`at.s.${st}` as Key)}</label>)}</div></fieldset>
        {worked && <div className="grid2">
          <label>{t('at.timeIn')}<input type="time" value={f.timeIn} onChange={(e) => setF({ ...f, timeIn: e.target.value })} dir="ltr" /></label>
          <label>{t('at.timeOut')}<input type="time" value={f.timeOut} onChange={(e) => setF({ ...f, timeOut: e.target.value })} dir="ltr" disabled={!f.timeIn} /></label>
          <label>{t('at.overtime')}<input inputMode="numeric" value={f.overtime} placeholder={t('at.overtimeAuto')} onChange={(e) => setF({ ...f, overtime: e.target.value.replace(/\D/g, '').slice(0, 3) })} dir="ltr" /></label>
        </div>}
        {worked && <p className="muted small">{t('at.overtimeHelp')}</p>}
        {v && <p className="muted small">{t(`at.src.${v.source}` as Key)}</p>}
        {byRequest && <p className="muted small">{t('at.leaveOnScreen')}</p>}
        <label>{t('at.note')}<input value={f.note} maxLength={200} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions">{v && <button type="button" disabled={busy} onClick={() => void clear()}>{t('at.clear')}</button>}<button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** The attendance machine: each person's number on it, and loading the file it exports. */
function Machine({ pid, people, busy, run, loaded, onLoaded, onSaved }: { pid: string; people: Person[]; busy: boolean; run: ReturnType<typeof useAction>['run']; loaded: Loaded | null; onLoaded: (r: Loaded) => void; onSaved: () => void }) {
  const { t } = useT(); const [codes, setCodes] = useState<Record<string, string>>({}); const [saved, setSaved] = useState<string | null>(null);
  const save = async (p: Person) => { const v = (codes[p.employeeId] ?? p.deviceCode ?? '').trim(); if (await run(() => api('PUT', `/v1/properties/${pid}/attendance/people/${p.employeeId}/device-code`, { code: v || null }))) { setSaved(p.employeeId); onSaved(); } };
  const file = async (f: File | undefined) => { if (!f) return; const text = await f.text(); const r = await run(() => api<Loaded>('POST', `/v1/properties/${pid}/attendance/device`, { text })); if (r) onLoaded(r); };
  return (
    <details>
      <summary><h3 style={{ display: 'inline' }}>{t('at.machine')}</h3></summary>
      <div className="stack">
        <p className="muted">{t('at.machineHelp')}</p>
        <label>{t('at.file')}<input type="file" accept=".txt,.csv,.dat,.log,text/plain,text/csv" disabled={busy} onChange={(e) => { void file(e.target.files?.[0]); e.target.value = ''; }} /></label>
        {loaded && <div className="okbox" role="status"><p>{t('at.loaded', { d: loaded.days, p: loaded.punches, n: loaded.people })}</p>
          {loaded.keptByHand > 0 && <p>{t('at.loadedKept', { n: loaded.keptByHand })}</p>}{loaded.locked > 0 && <p>{t('at.loadedLocked', { n: loaded.locked })}</p>}
          {loaded.unknownCount > 0 && <p>{t('at.loadedUnknown', { n: loaded.unknownCount })} <span dir="ltr">{loaded.unknownNumbers.join(', ')}</span></p>}{loaded.skippedLines > 0 && <p className="muted small">{t('at.loadedSkipped', { n: loaded.skippedLines })}</p>}</div>}
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('at.person')}</th><th scope="col">{t('at.number')}</th><th scope="col"><span className="sr-only">{t('common.save')}</span></th></tr></thead>
          <tbody>{people.map((p) => <tr key={p.employeeId}><th scope="row"><bdi>{p.name}</bdi> <span className="muted" dir="ltr">{p.number}</span></th>
            <td><input aria-label={t('at.numberOf', { name: p.name })} value={codes[p.employeeId] ?? p.deviceCode ?? ''} maxLength={20} dir="ltr" onChange={(e) => { setSaved(null); setCodes({ ...codes, [p.employeeId]: e.target.value.replace(/[^A-Za-z0-9-]/g, '') }); }} /></td>
            <td><button disabled={busy || (codes[p.employeeId] ?? p.deviceCode ?? '') === (p.deviceCode ?? '')} onClick={() => void save(p)}>{saved === p.employeeId ? `✓ ${t('bg.saved')}` : t('common.save')}</button></td></tr>)}</tbody></table></div>
      </div>
    </details>
  );
}
