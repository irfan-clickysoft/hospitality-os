import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useLive, useWork } from '../state.js';
import { navigate } from '../shell/router.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import { shortDate } from '../lib/format.js';

/** Phase 1 A8: the day's tasks shared out by credits, floor and skill; and rooms where housekeeping and the front desk disagree. */
const TYPES = ['CHECKOUT_CLEAN', 'STAYOVER', 'ARRIVAL_PREP', 'DEEP_CLEAN', 'ON_DEMAND'] as const;
interface Member { id: string; name: string; skills: string[]; floorIds: string[]; maxCredits: number; onDuty: boolean; credits: number }
interface Team { businessDate: string; floors: Array<{ id: string; name: string }>; items: Member[] }
interface PlanRow { taskId: string; roomNumber: string; floor: string | null; type: string; priority: number; credit: number; assignee: { id: string; name: string }; previous: { id: string; name: string | null } | null; why: string }
interface Plan { target: number; applied: boolean; changed: number; attendants: Array<{ id: string; name: string; maxCredits: number; before: number; after: number; tasks: number }>; plan: PlanRow[]; leftover: Array<Omit<PlanRow, 'assignee' | 'previous' | 'why'> & { reason: string }> }

function Profile({ base, m, floors, onSaved }: { base: string; m: Member; floors: Team['floors']; onSaved: () => void }) {
  const { t } = useT();
  const [skills, setSkills] = useState(new Set(m.skills)); const [fl, setFl] = useState(new Set(m.floorIds)); const [max, setMax] = useState(String(m.maxCredits)); const [err, setErr] = useState<string>();
  const flip = (s: Set<string>, v: string) => { const n = new Set(s); n.has(v) ? n.delete(v) : n.add(v); return n; };
  const save = async () => {
    setErr(undefined);
    try { await api('PUT', `${base}/team/${m.id}`, { skills: [...skills], floorIds: [...fl], maxCredits: Number(max) }); onSaved(); } catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); }
  };
  return (
    <div className="card inner" role="group" aria-label={t('al.profileOf', { name: m.name })}>
      <fieldset><legend>{t('al.skills')}</legend><div className="chips">{TYPES.map((x) => <label key={x} className="check"><input type="checkbox" checked={skills.has(x)} onChange={() => setSkills(flip(skills, x))} /> {t(`task.${x}` as Key)}</label>)}</div></fieldset>
      {floors.length > 0 && <fieldset><legend>{t('al.floors')}</legend><div className="chips">{floors.map((f) => <label key={f.id} className="check"><input type="checkbox" checked={fl.has(f.id)} onChange={() => setFl(flip(fl, f.id))} /> {f.name}</label>)}</div></fieldset>}
      <label>{t('al.max')}<input type="number" min="0.5" max="40" step="0.5" value={max} onChange={(e) => setMax(e.target.value)} /></label>
      <ErrorLine code={err} />
      <div className="actions"><button className="primary" disabled={!skills.size || !(Number(max) > 0)} onClick={save}>{t('al.saveProfile')}</button></div>
    </div>
  );
}

export function AllocateSheet({ base, onClose, onDone }: { base: string; onClose: () => void; onDone: (changed: number) => void }) {
  const { t } = useT();
  const team = useLive<Team>(`${base}/team`, 0, `team-${base}`);
  const [duty, setDuty] = useState<Set<string> | null>(null); const [rebalance, setRebalance] = useState(false); const [editing, setEditing] = useState<string | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null); const [moves, setMoves] = useState<Record<string, string>>({}); const [err, setErr] = useState<string>(); const [busy, setBusy] = useState(false);
  useEffect(() => { if (team.data && !duty) { const on = team.data.items.filter((m) => m.onDuty).map((m) => m.id); setDuty(new Set(on.length ? on : team.data.items.map((m) => m.id))); } }, [team.data, duty]);
  const floorNames = (ids: string[]) => ids.map((id) => team.data?.floors.find((f) => f.id === id)?.name).filter(Boolean).join(', ');
  const run = async (apply: boolean, mv = moves) => {
    setErr(undefined); setBusy(true);
    try {
      const r = await api<Plan>('POST', `${base}/allocate`, { attendantIds: [...(duty ?? [])], rebalance, apply, moves: Object.entries(mv).map(([taskId, assigneeId]) => ({ taskId, assigneeId })) });
      if (apply) onDone(r.changed); else setPlan(r);
    } catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); } finally { setBusy(false); }
  };
  const reset = () => { setPlan(null); setMoves({}); };
  const move = (taskId: string, to: string) => { const mv = { ...moves, [taskId]: to }; setMoves(mv); void run(false, mv); };

  return (
    <Sheet title={t('al.title')} onClose={onClose}>
      <p className="muted small">{t('al.help')}</p>
      {!team.data ? <p className="muted">{t('common.loading')}</p> : team.data.items.length === 0 ? <p className="muted">{t('al.noTeam')}</p> : (<>
        <fieldset><legend>{t('al.onDuty')}</legend>
          <ul className="plain">
            {team.data.items.map((m) => (
              <li key={m.id}>
                <div className="row between">
                  <label className="check"><input type="checkbox" checked={!!duty?.has(m.id)} onChange={() => { const n = new Set(duty); n.has(m.id) ? n.delete(m.id) : n.add(m.id); setDuty(n); reset(); }} /> {m.name}</label>
                  <button className="link" aria-expanded={editing === m.id} onClick={() => setEditing(editing === m.id ? null : m.id)}>{t('al.editProfile')}</button>
                </div>
                <p className="muted small">{[m.floorIds.length ? t('al.floorsOf', { floors: floorNames(m.floorIds) }) : null, m.skills.length < TYPES.length ? t('al.doesNot', { types: TYPES.filter((x) => !m.skills.includes(x)).map((x) => t(`task.${x}` as Key)).join(', ') }) : null,
                  t('al.shift', { n: m.maxCredits }), m.credits ? t('al.today', { n: m.credits }) : null].filter(Boolean).join(' · ')}</p>
                {editing === m.id && <Profile key={`${m.id}-${m.maxCredits}-${m.skills.join()}-${m.floorIds.join()}`} base={base} m={m} floors={team.data!.floors} onSaved={() => { setEditing(null); team.reload(); reset(); }} />}
              </li>
            ))}
          </ul>
        </fieldset>
        <label className="check"><input type="checkbox" checked={rebalance} onChange={(e) => { setRebalance(e.target.checked); reset(); }} /> {t('al.rebalance')}</label>
        <ErrorLine code={err} />
        {!plan && <div className="actions"><button className="primary" disabled={busy || !duty?.size} onClick={() => run(false)}>{t('al.preview')}</button></div>}
      </>)}
      {plan && (<>
        <h3>{t('al.planTitle')}</h3>
        <p className="muted small">{plan.plan.length === 0 && plan.leftover.length === 0 ? t('al.nothing') : t('al.fair', { n: plan.target })}</p>
        {plan.attendants.map((a) => {
          const mine = plan.plan.filter((x) => x.assignee.id === a.id);
          return (
            <div key={a.id} className="card inner" role="region" aria-label={a.name}>
              <div className="row between"><strong>{a.name}</strong><span className={a.after > a.maxCredits ? 'warn' : 'muted'}>{t('al.credits', { before: a.before, after: a.after, max: a.maxCredits })}</span></div>
              {mine.length === 0 ? <p className="muted small">{t('al.noRooms')}</p> : (
                <table className="tbl compact"><tbody>
                  {mine.map((x) => (
                    <tr key={x.taskId}>
                      <td><strong>{x.roomNumber}</strong>{x.floor ? <span className="muted"> · {x.floor}</span> : null}</td>
                      <td>{t(`task.${x.type}` as Key)}</td><td>{x.credit}</td>
                      <td><Badge tone={x.why === 'SUPERVISOR' ? 'warn' : 'neutral'}>{t(`al.why.${x.why}` as Key)}</Badge></td>
                      <td><select aria-label={t('al.moveRoom', { room: x.roomNumber })} value={x.assignee.id} onChange={(e) => move(x.taskId, e.target.value)}>
                        {plan.attendants.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                      </select></td>
                    </tr>
                  ))}
                </tbody></table>
              )}
            </div>
          );
        })}
        {plan.leftover.length > 0 && (
          <div className="warnbox" role="region" aria-label={t('al.leftTitle')}>
            <strong>{t('al.leftTitle')}</strong>
            <ul className="plain">{plan.leftover.map((x) => (
              <li key={x.taskId} className="row between"><span>{x.roomNumber} · {t(`task.${x.type}` as Key)} · {t(`al.reason.${x.reason}` as Key)}</span>
                <select aria-label={t('al.moveRoom', { room: x.roomNumber })} value="" onChange={(e) => e.target.value && move(x.taskId, e.target.value)}>
                  <option value="">{t('al.giveTo')}</option>{plan.attendants.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select></li>
            ))}</ul>
          </div>
        )}
        <div className="actions">
          <button className="primary" disabled={busy || plan.plan.length === 0} onClick={() => run(true)}>{t('al.apply', { n: plan.plan.length })}</button>
          <button onClick={reset}>{t('common.back')}</button>
        </div>
      </>)}
    </Sheet>
  );
}

interface Disc { id: string; roomId: string; roomNumber: string; floor: string | null; kind: 'SLEEP' | 'SKIP'; checkedAt: string; checkedBy: string | null; note: string | null; stay: { reservationId: string; confirmationNo: string; guest: string; departure: string } | null }

/** The supervisor's list of rooms where housekeeping and the front desk disagree. */
export function Discrepancies({ base, count, sup, onChange }: { base: string; count: number; sup: boolean; onChange: () => void }) {
  const { t, locale } = useT();
  const live = useLive<{ items: Disc[] }>(count > 0 ? `${base}/discrepancies` : null, 60_000, `disc-${base}-${count}`);
  const [open, setOpen] = useState<string | null>(null); const [note, setNote] = useState(''); const [err, setErr] = useState<string>();
  const items = live.data?.items ?? [];
  if (!count || !items.length) return null;
  const resolve = async (id: string) => {
    setErr(undefined);
    try { await api('POST', `${base}/discrepancies/${id}/resolve`, { note }); setOpen(null); setNote(''); live.reload(); onChange(); } catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); }
  };
  return (
    <div className="warnbox" role="region" aria-label={t('dc.title')}>
      <strong>{t('dc.title')}</strong>
      <p className="small">{t('dc.help')}</p>
      <ul className="plain">
        {items.map((d) => (
          <li key={d.id} className="stack">
            <div className="row between">
              <span><strong>{t('common.room')} {d.roomNumber}</strong> · <Badge tone="warn">{t(`dc.kind.${d.kind}` as Key)}</Badge></span>
              <span className="muted small">{t('dc.by', { name: d.checkedBy ?? '—', time: new Date(d.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) })}</span>
            </div>
            <span className="small">{d.kind === 'SKIP' && d.stay ? t('dc.skipText', { guest: d.stay.guest, date: shortDate(d.stay.departure, locale) }) : t('dc.sleepText')}{d.note ? ` · ${d.note}` : ''}</span>
            <div className="actions">
              {d.stay && <button className="link" onClick={() => navigate(`/reservations/${d.stay!.reservationId}`)}>{t('dc.openBooking', { no: d.stay.confirmationNo })}</button>}
              {sup && open !== d.id && <button onClick={() => { setOpen(d.id); setNote(''); setErr(undefined); }}>{t('dc.resolve')}</button>}
            </div>
            {sup && open === d.id && (
              <div className="stack">
                <label>{t('dc.what')}<input value={note} onChange={(e) => setNote(e.target.value)} autoFocus /></label>
                <ErrorLine code={err} />
                <div className="actions"><button className="primary" disabled={note.trim().length < 3} onClick={() => resolve(d.id)}>{t('dc.resolveBtn')}</button><button onClick={() => setOpen(null)}>{t('common.cancel')}</button></div>
              </div>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** "Is someone staying in this room?" — what housekeeping found, compared with the front desk. Works offline too. */
export function FoundButtons({ base, roomId, roomNumber, onDone }: { base: string; roomId: string; roomNumber: string; onDone?: () => void }) {
  const { t } = useT();
  const work = useWork();
  const [msg, setMsg] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null); const [err, setErr] = useState<string>();
  const record = async (found: 'OCCUPIED' | 'VACANT') => {
    setErr(undefined); setMsg(null);
    try {
      const r = await work.run<{ discrepancy: 'SLEEP' | 'SKIP' | null }>({ method: 'POST', path: `${base}/rooms/${roomId}/occupancy`, body: { found, at: new Date().toISOString() }, effect: { kind: 'found', roomId } });
      if (r.queued) setMsg({ tone: 'ok', text: t('dc.queued') });
      else if (r.data?.discrepancy) setMsg({ tone: 'warn', text: t(`dc.told.${r.data.discrepancy}` as Key) });
      else setMsg({ tone: 'ok', text: t('dc.matches') });
      onDone?.();
    } catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); }
  };
  return (
    <div role="group" aria-label={t('dc.ask', { room: roomNumber })}>
      <span className="small muted">{t('dc.askShort')}</span>
      <div className="actions"><button onClick={() => record('OCCUPIED')}>{t('dc.foundIn')}</button><button onClick={() => record('VACANT')}>{t('dc.foundEmpty')}</button></div>
      {msg && <p className={msg.tone === 'warn' ? 'warn small' : 'ok small'} role="status">{msg.text}</p>}
      <ErrorLine code={err} />
    </div>
  );
}
