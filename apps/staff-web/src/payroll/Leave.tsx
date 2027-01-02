import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Status = 'REQUESTED' | 'APPROVED' | 'REFUSED' | 'CANCELLED';
const TONE: Record<Status, 'clean' | 'warn' | 'urgent' | 'neutral'> = { REQUESTED: 'warn', APPROVED: 'clean', REFUSED: 'urgent', CANCELLED: 'neutral' };
interface Kind { id: string; name: string; paid: boolean; daysPerYear: number | null; active: boolean }
interface Balance { typeId: string; had: number; taken: number; left: number; waiting: number }
interface Person { employeeId: string; number: string; name: string; jobTitle: string; joinedOn: string; leftOn: string | null; balances: Balance[] }
interface Request { id: string; number: string; employeeId: string; name: string; jobTitle: string; typeId: string; type: string; paid: boolean; from: string; to: string; reason: string | null; status: Status; paidDays: number; unpaidDays: number; lockedBy: string | null; requestedBy: string | null; mine: boolean; decidedBy: string | null; note: string | null }
interface Year { year: string; today: string; types: Kind[]; people: Person[]; requests: Request[] }

/** Staff leave at the branch: what waits to be decided, asking for leave, each person's balance for the year, and the owner's kinds of leave. */
export function Leave() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction();
  const pid = property!.id; const ask = can('leave.request'); const approve = can('leave.approve');
  const [year, setYear] = useState(property!.businessDate.slice(0, 4)); const [d, setD] = useState<Year | null>(null); const [done, setDone] = useState<string | null>(null);
  const [refuse, setRefuse] = useState<Request | null>(null); const [end, setEnd] = useState<Request | null>(null);
  const load = async () => { const r = await run(() => api<Year>('GET', `/v1/properties/${pid}/leave?year=${year}`)); if (r) setD(r); };
  useEffect(() => { setD(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [pid, year]);
  const day = (x: string) => new Date(`${x}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', year: x.startsWith(year) ? undefined : 'numeric', timeZone: 'UTC' });
  const span = (r: Request) => (r.from === r.to ? day(r.from) : `${day(r.from)} – ${day(r.to)}`);
  const count = (r: Request) => (r.unpaidDays ? (r.paidDays ? t('lv.paidUnpaid', { p: r.paidDays, u: r.unpaidDays }) : t('lv.unpaidOnly', { u: r.unpaidDays })) : t('lv.paidOnly', { p: r.paidDays }));
  const act = async (r: Request, path: string, body: object | undefined, msg: Key) => { setDone(null); if (await run(() => api('POST', `/v1/properties/${pid}/leave/requests/${r.id}/${path}`, body))) { setDone(t(msg, { n: r.number, name: r.name })); void load(); } };
  if (!d) return <section className="stack"><h2>{t('lv.title')}</h2>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  const waiting = d.requests.filter((r) => r.status === 'REQUESTED'); const decided = d.requests.filter((r) => r.status !== 'REQUESTED');
  const offered = d.types.filter((k) => k.active); const paidKinds = d.types.filter((k) => k.paid && d.people.some((p) => p.balances.some((b) => b.typeId === k.id)));
  return (
    <section className="stack">
      <h2>{t('lv.title')}</h2><p className="muted">{t('lv.help')}</p>
      {done && <p className="okbox" role="status">{done}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {waiting.length > 0 && <>
        <h3>{t('lv.waiting', { n: waiting.length })}</h3>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('at.person')}</th><th scope="col">{t('lv.nav')}</th><th scope="col">{t('lv.wouldBe')}</th><th scope="col"><span className="sr-only">{t('at.actions')}</span></th></tr></thead>
          <tbody>{waiting.map((r) => (
            <tr key={r.id}><th scope="row"><bdi>{r.name}</bdi><br /><span className="muted" dir="ltr">{r.number}</span></th>
              <td><bdi>{r.type}</bdi><br />{span(r)}{r.reason && <><br /><span className="muted"><bdi>{r.reason}</bdi></span></>}</td>
              <td>{count(r)}{r.unpaidDays > 0 && r.paid && <><br /><span className="muted small">{t('lv.beyond')}</span></>}{r.lockedBy && <><br /><Badge tone="warn">{t('lv.lockedBy', { n: r.lockedBy })}</Badge></>}</td>
              <td>{r.requestedBy && !r.mine && <span className="muted small">{t('lv.askedBy', { name: r.requestedBy })}</span>}<div className="row wrap">
                {approve && !r.mine && <><button className="primary" disabled={busy || !!r.lockedBy} onClick={() => void act(r, 'decide', { approve: true }, 'lv.approved')}>{t('lv.approve')}</button><button disabled={busy} onClick={() => setRefuse(r)}>{t('lv.refuse')}</button></>}
                {r.mine && <span className="muted small">{t('lv.someoneElse')}</span>}
                {ask && (r.mine || !approve) && <button className="link" disabled={busy} onClick={() => void act(r, 'withdraw', undefined, 'lv.withdrawn')}>{t('lv.withdraw')}</button>}
              </div></td>
            </tr>))}</tbody></table></div>
      </>}

      {ask && (offered.length > 0 && d.people.length > 0 ? <AskForm pid={pid} people={d.people.filter((p) => !p.leftOn || p.leftOn >= d.today)} kinds={offered} today={d.today} onDone={(m) => { setDone(m); void load(); }} /> : offered.length === 0 && <p className="warnbox">{t('lv.noKinds')}</p>)}

      <div className="row"><button type="button" onClick={() => setYear(String(Number(year) - 1))} aria-label={t('lv.prevYear')}>‹</button><h3 style={{ margin: 0 }}>{t('lv.balances', { y: year })}</h3><button type="button" onClick={() => setYear(String(Number(year) + 1))} aria-label={t('lv.nextYear')}>›</button></div>
      {d.people.length === 0 ? <p className="muted">{t('at.nobody')}</p> : paidKinds.length === 0 ? <p className="muted">{t('lv.noPaidKinds')}</p> : <>
        <div className="tablewrap"><table className="nighttable small"><thead>
          <tr><th scope="col" rowSpan={2}>{t('at.person')}</th>{paidKinds.map((k) => <th key={k.id} scope="colgroup" colSpan={3}><bdi>{k.name}</bdi></th>)}</tr>
          <tr>{paidKinds.map((k) => [<th key={`${k.id}h`} scope="col" className="num">{t('lv.had')}</th>, <th key={`${k.id}t`} scope="col" className="num">{t('lv.took')}</th>, <th key={`${k.id}l`} scope="col" className="num">{t('lv.left')}</th>])}</tr></thead>
          <tbody>{d.people.map((p) => (
            <tr key={p.employeeId}><th scope="row"><bdi>{p.name}</bdi><br /><span className="muted"><bdi>{p.jobTitle}</bdi></span></th>
              {paidKinds.map((k) => { const b = p.balances.find((x) => x.typeId === k.id); return b ? [<td key={`${k.id}h`} className="num">{b.had}</td>, <td key={`${k.id}t`} className="num">{b.taken}</td>,
                <td key={`${k.id}l`} className="num"><strong>{b.left}</strong>{b.waiting > 0 && <><br /><span className="muted small">{t('lv.waitingDays', { n: b.waiting })}</span></>}</td>] : <td key={k.id} colSpan={3} />; })}
            </tr>))}</tbody></table></div>
        <p className="muted small">{t('lv.balanceHelp')}</p>
      </>}

      {decided.length > 0 && <>
        <h3>{t('lv.requests', { y: year })}</h3>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('lv.number')}</th><th scope="col">{t('at.person')}</th><th scope="col">{t('lv.nav')}</th><th scope="col">{t('at.status')}</th></tr></thead>
          <tbody>{decided.map((r) => (
            <tr key={r.id}><th scope="row" dir="ltr">{r.number}</th><td><bdi>{r.name}</bdi></td>
              <td><bdi>{r.type}</bdi><br />{span(r)}{r.status === 'APPROVED' && <><br /><span className="muted small">{count(r)}</span></>}</td>
              <td><Badge tone={TONE[r.status]}>{t(`lv.s.${r.status}` as Key)}</Badge>{r.decidedBy && r.status !== 'CANCELLED' && <><br /><span className="muted small"><bdi>{r.decidedBy}</bdi></span></>}{r.note && <><br /><span className="muted small"><bdi>{r.note}</bdi></span></>}
                {approve && r.status === 'APPROVED' && <><br /><button className="link" disabled={busy} onClick={() => setEnd(r)}>{t('lv.endOrCancel')}</button></>}</td>
            </tr>))}</tbody></table></div>
      </>}

      <Kinds kinds={d.types} onSaved={() => void load()} />
      {refuse && <RefuseSheet pid={pid} r={refuse} onClose={() => setRefuse(null)} onDone={() => { setDone(t('lv.refused', { n: refuse.number, name: refuse.name })); setRefuse(null); void load(); }} />}
      {end && <EndSheet pid={pid} r={end} when={span(end)} onClose={() => setEnd(null)} onDone={(whole, res) => { setDone([t(whole ? 'lv.cancelled' : 'lv.ended', { n: end.number, name: end.name }), res.markedAgain ? t('lv.markedAgain', { k: res.markedAgain }) : '', res.repaid.length ? t('lv.repaid', { list: res.repaid.map((x) => `${x.number} (${x.days})`).join(', ') }) : ''].filter(Boolean).join(' ')); setEnd(null); void load(); }} />}
    </section>
  );
}

function AskForm({ pid, people, kinds, today, onDone }: { pid: string; people: Person[]; kinds: Kind[]; today: string; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const blank = { employeeId: '', typeId: kinds.length === 1 ? kinds[0]!.id : '', from: today, to: today, reason: '' }; const [f, setF] = useState(blank);
  const p = people.find((x) => x.employeeId === f.employeeId); const k = kinds.find((x) => x.id === f.typeId); const b = p && k ? p.balances.find((x) => x.typeId === k.id) : undefined;
  const ok = !!p && !!k && !!f.from && !!f.to && f.to >= f.from;
  const send = async () => {
    const r = await run(() => api<{ number: string; paidDays: number; unpaidDays: number }>('POST', `/v1/properties/${pid}/leave/requests`, { employeeId: f.employeeId, typeId: f.typeId, from: f.from, to: f.to, reason: f.reason.trim() || null }));
    if (r) { setF(blank); onDone(t('lv.asked', { n: r.number, name: p!.name, p: r.paidDays, u: r.unpaidDays })); }
  };
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <h3>{t('lv.ask')}</h3>
      <div className="grid2">
        <label>{t('at.person')}<select value={f.employeeId} required onChange={(e) => setF({ ...f, employeeId: e.target.value })}><option value="">{t('lv.choose')}</option>{people.map((x) => <option key={x.employeeId} value={x.employeeId}>{x.name}</option>)}</select></label>
        <label>{t('lv.kind')}<select value={f.typeId} required onChange={(e) => setF({ ...f, typeId: e.target.value })}><option value="">{t('lv.choose')}</option>{kinds.map((x) => <option key={x.id} value={x.id}>{x.paid ? t('lv.kindPaid', { name: x.name, n: x.daysPerYear ?? 0 }) : t('lv.kindUnpaid', { name: x.name })}</option>)}</select></label>
        <label>{t('lv.from')}<input type="date" value={f.from} required dir="ltr" onChange={(e) => setF({ ...f, from: e.target.value, to: f.to < e.target.value ? e.target.value : f.to })} /></label>
        <label>{t('lv.to')}<input type="date" value={f.to} required min={f.from} dir="ltr" onChange={(e) => setF({ ...f, to: e.target.value })} /></label>
      </div>
      <label>{t('lv.reason')}<input value={f.reason} maxLength={200} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
      {b && f.from.slice(0, 4) === today.slice(0, 4) && <p className="muted small">{t('lv.hasLeft', { name: p!.name, left: b.left, had: b.had, kind: k!.name })}</p>}
      {k && !k.paid && <p className="muted small">{t('lv.unpaidKindHelp')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" type="submit" disabled={busy || !ok}>{t('lv.send')}</button></div>
      <p className="muted small">{t('lv.askHelp')}</p>
    </form>
  );
}

function RefuseSheet({ pid, r, onClose, onDone }: { pid: string; r: Request; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [note, setNote] = useState('');
  const send = async () => { if (await run(() => api('POST', `/v1/properties/${pid}/leave/requests/${r.id}/decide`, { approve: false, note: note.trim() }))) onDone(); };
  return (
    <Sheet sticky title={t('lv.refuseTitle', { n: r.number, name: r.name })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <label>{t('lv.refuseWhy')}<input value={note} maxLength={200} required autoFocus onChange={(e) => setNote(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !note.trim()}>{t('lv.refuse')}</button></div>
      </form>
    </Sheet>
  );
}

interface Ended { status: Status; markedAgain: number; repaid: Array<{ number: string; days: number }> }
function EndSheet({ pid, r, when, onClose, onDone }: { pid: string; r: Request; when: string; onClose: () => void; onDone: (whole: boolean, res: Ended) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const oneDay = r.from === r.to;
  const [whole, setWhole] = useState(true); const [back, setBack] = useState(r.to);
  const send = async () => { const res = await run(() => api<Ended>('POST', `/v1/properties/${pid}/leave/requests/${r.id}/cancel`, whole ? {} : { from: back })); if (res) onDone(res.status === 'CANCELLED', res); };
  return (
    <Sheet sticky title={t('lv.endTitle', { n: r.number, name: r.name })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <p className="muted"><bdi>{r.type}</bdi> · {when}</p>
        <fieldset><legend>{t('lv.endWhat')}</legend><div className="stack">
          <label className="row"><input type="radio" name="what" checked={whole} onChange={() => setWhole(true)} />{t('lv.cancelAll')}</label>
          {!oneDay && <label className="row"><input type="radio" name="what" checked={!whole} onChange={() => setWhole(false)} />{t('lv.endEarly')}</label>}
        </div></fieldset>
        {!whole && <label>{t('lv.backOn')}<input type="date" value={back} min={r.from} max={r.to} required dir="ltr" onChange={(e) => setBack(e.target.value)} /></label>}
        <p className="muted small">{t('lv.endHelp')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || (!whole && !back)}>{t(whole ? 'lv.cancelAllDo' : 'lv.endEarlyDo')}</button></div>
      </form>
    </Sheet>
  );
}

/** The business's kinds of leave: set by whoever approves payroll, with a fresh second factor. */
function Kinds({ kinds, onSaved }: { kinds: Kind[]; onSaved: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp(); const edit = can('payroll.approve');
  const blank = { id: '', name: '', paid: true, days: '', active: true }; const [f, setF] = useState<typeof blank | null>(null);
  const n = f && f.days.trim() !== '' ? Number(f.days) : null; const ok = !!f && f.name.trim().length > 0 && (f.paid ? n !== null && n >= 1 && n <= 365 : true);
  const save = async () => { if (!f) return; const body = { name: f.name.trim(), paid: f.paid, daysPerYear: f.paid ? n : null, active: f.active };
    if (await run(() => withStepUp(() => api(f.id ? 'PUT' : 'POST', f.id ? `/v1/leave/types/${f.id}` : '/v1/leave/types', body)))) { setF(null); onSaved(); } };
  return (
    <details open={kinds.length === 0}>
      <summary><h3 style={{ display: 'inline' }}>{t('lv.kinds')}</h3></summary>
      <div className="stack">
        <p className="muted">{t('lv.kindsHelp')}</p>
        {kinds.length > 0 && <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('lv.kind')}</th><th scope="col">{t('lv.pay')}</th><th scope="col" className="num">{t('lv.daysYear')}</th><th scope="col">{t('at.status')}</th>{edit && <th scope="col"><span className="sr-only">{t('at.actions')}</span></th>}</tr></thead>
          <tbody>{kinds.map((k) => <tr key={k.id}><th scope="row"><bdi>{k.name}</bdi></th><td>{t(k.paid ? 'lv.isPaid' : 'lv.isUnpaid')}</td><td className="num">{k.daysPerYear ?? '–'}</td><td>{k.active ? t('lv.offered') : <Badge tone="neutral">{t('lv.notOffered')}</Badge>}</td>
            {edit && <td><button className="link" onClick={() => setF({ id: k.id, name: k.name, paid: k.paid, days: k.daysPerYear ? String(k.daysPerYear) : '', active: k.active })}>{t('at.edit')}</button></td>}</tr>)}</tbody></table></div>}
        {!edit ? <p className="muted small">{t('lv.kindsOnlyApprover')}</p> : f ? (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <h4>{f.id ? t('lv.kindChange') : t('lv.kindAdd')}</h4>
            <div className="grid2">
              <label>{t('lv.kindName')}<input value={f.name} maxLength={40} required autoFocus placeholder={t('lv.kindNameEg')} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
              <label>{t('lv.pay')}<select value={f.paid ? 'paid' : 'unpaid'} onChange={(e) => setF({ ...f, paid: e.target.value === 'paid' })}><option value="paid">{t('lv.isPaid')}</option><option value="unpaid">{t('lv.isUnpaid')}</option></select></label>
              {f.paid && <label>{t('lv.daysYear')}<input inputMode="numeric" value={f.days} required dir="ltr" onChange={(e) => setF({ ...f, days: e.target.value.replace(/\D/g, '').slice(0, 3) })} /></label>}
              {f.id && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('lv.offered')}</label>}
            </div>
            <ErrorLine code={problem?.code} detail={problem?.detail} />
            <div className="actions"><button type="button" onClick={() => setF(null)}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
          </form>
        ) : <div className="actions"><button onClick={() => setF(blank)}>{t('lv.kindAdd')}</button></div>}
      </div>
    </details>
  );
}
