import { useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, fromWallInput, money, shortDate, wallInput } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { navigate } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge, type Tone } from '../ui/ds.js';
import type { IconName } from '../ui/icons.js';
import { Chip, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

export interface Amount { amount: string; currency: string }
export interface Factor { factor: string; points: number; params?: Record<string, string | number> }
export interface Item {
  reservationId: string; confirmationNo: string; status: string; source: string; externalRef: string | null; guest: string; phone: string | null; hasEmail: boolean;
  arrival: string | null; departure: string | null; nights: number; rooms: number; value: Amount; required: Amount; paid: Amount; outstanding: Amount;
  deadline: string | null; requestFrom: string | null; confirmOnPayment: boolean; holdUntil: string | null; terms: { basis: string; responsibility: string; restrictions: string[] } | null;
  assurance: { status: string; tone: Tone }; /** null when risk levels are not in the plan */ risk: { level: string; score: number; factors: Factor[] } | null;
  /** The risk it carried when it was made (D8), which chose its terms and follow-up; null for older bookings. */ bookedRisk?: { level: string; score: number; factors: Factor[] } | null;
  request: { status: string; toldAt: string | null; startedAt: string | null; expiresAt: string | null } | null; lastContact: { at: string; outcome: string } | null;
  promisedUntil: string | null; lateArrivalUntil: string | null; exception: { kind: string; until: string | null } | null; openCases: number; nextTaskAt: string | null; tasksDue: number;
}
interface Task { id: string; stepKey: string; action: string; dueAt: string; forManager: boolean; status: string; doneHow: string | null; doneBy: string | null; doneAt: string | null; skipReason: string | null; note: string | null }
interface Detail extends Omit<Item, 'terms'> {
  segment: string | null; mayAsk: { ok: boolean; code?: string; from?: string | null };
  terms: Array<{ version: number; reason: string; basis: string; responsibility: string; required: Amount; dueAt: string | null; requestFrom: string | null; createdAt: string; createdBy: string | null;
    detail: { explanation: Array<{ code: string; params?: Record<string, string | number> }>; freeCancelUntil: string | null; refundability: string; maxNoShowFeeMinor: string } }>;
  tasks: Task[]; contacts: Array<{ id: string; how: string; outcome: string; promisedAt: string | null; arrivalAt: string | null; note: string | null; by: string | null; at: string }>;
  exceptions: Array<{ id: string; kind: string; untilAt: string | null; reasonCode: string; note: string; by: string | null; at: string }>;
  cases: CaseView[];
}
interface CaseView { id: string; seq: number; kind: string; status: string; cardFailure: string | null; validatedVia: string | null; evidence: string | null; reason: string | null; waitUntil: string | null; openedBy: string | null; openedAt: string;
  steps: Array<{ step: string; outcome: string | null; reference: string | null; note: string | null; by: string | null; at: string }> }

const RISK: Record<string, [Tone, IconName]> = { LOW: ['ok', 'check'], MEDIUM: ['info', 'info'], HIGH: ['warn', 'alert'], CRITICAL: ['danger', 'stop'] };
const AS_ICON: Record<Tone, IconName> = { ok: 'check', info: 'info', warn: 'alert', danger: 'stop', neutral: 'ring' };
const OUTCOMES = ['ARRIVAL_CONFIRMED', 'PAYMENT_PROMISED', 'PAYMENT_HELP', 'NO_ANSWER', 'WRONG_CONTACT', 'CANCELLATION_REQUESTED', 'LATE_ARRIVAL', 'MANAGER_FOLLOW_UP'];
const HOWS = ['PHONE', 'WHATSAPP', 'EMAIL', 'SMS', 'IN_PERSON'];

/** "12 Nov, 14:30" in the person's language. */
/** Moments on the branch's own clock, wherever the person looking is (a deadline, a promise, when a guest will arrive). */
export function useWhen() {
  const { locale } = useT(); const zone = useZone();
  return (iso: string | null) => (iso ? dateTime(iso, locale, zone) : '—');
}
/** The branch's time zone: times staff type and read here are the hotel's, which is what guests say and the night audit acts on. */
const useZone = () => useAuth().property?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
type T = (k: Key, v?: Record<string, string | number>) => string;
/** One line of why the booking's terms are what they are, with sources and methods named in the person's language. */
export function whyText(t: T, when: (iso: string | null) => string, e: { code: string; params?: Record<string, string | number> }): string {
  const p = e.params ?? {};
  return t(`rvp.why.${e.code}` as Key, { ...p, ...(p.source ? { source: t(`src.${p.source}` as Key) } : {}), ...(p.method ? { method: t(`rvp.m.${p.method}` as Key) } : {}), ...(p.until ? { until: when(String(p.until)) } : {}),
    ...(p.level ? { level: t(`rvp.risk.${p.level}` as Key) } : {}) });
}
/** One reason for a risk score, with the figures it rests on (the branch's own no-show rate for the source or lead time, the guest's stays) where it has them. */
export function factorText(t: T, f: Factor): string {
  if (!f.params) return t(`rvp.rf.${f.factor}` as Key);
  const p = f.params;
  return t(`rvp.rfd.${f.factor}` as Key, { ...p, ...(p.source ? { source: t(`src.${p.source}` as Key) } : {}), ...(p.band ? { band: t(`rvp.band.${p.band}` as Key) } : {}) });
}
/** The reasons, each with its points. */
export function Factors({ factors }: { factors: Factor[] }) {
  const { t } = useT();
  return <ul className="small">{factors.map((f) => <li key={f.factor}>{factorText(t, f)} <span className="muted" dir="ltr">({f.points > 0 ? '+' : ''}{f.points})</span></li>)}</ul>;
}
export function Assurance({ status, tone }: { status: string; tone: Tone }) { const { t } = useT(); return <StatusBadge tone={tone} icon={AS_ICON[tone]}>{t(`rvp.as.${status}` as Key)}</StatusBadge>; }
export function RiskBadge({ level }: { level: string }) { const { t } = useT(); const [tone, icon] = RISK[level] ?? ['neutral', 'ring']; return <StatusBadge tone={tone} icon={icon}>{t(`rvp.risk.${level}` as Key)}</StatusBadge>; }

function Row({ i, onOpen }: { i: Item; onOpen: () => void }) {
  const { t, locale } = useT(); const when = useWhen();
  return (
    <li className="card inner stack">
      <div className="row between wrap"><button className="link" onClick={onOpen}><strong>{i.guest}</strong> · <span dir="ltr">{i.confirmationNo}</span></button><span className="row"><Assurance {...i.assurance} />{i.risk && <RiskBadge level={i.risk.level} />}</span></div>
      <span className="small">{[i.arrival && t('rvp.arrives', { date: shortDate(i.arrival, locale) }), t(`src.${i.source}` as Key), i.rooms > 1 && t('rvp.rooms', { n: i.rooms }), i.externalRef && `OTA ${i.externalRef}`].filter(Boolean).join(' · ')}</span>
      <span className="small">{t('rvp.outstandingOf', { owed: money(i.outstanding), needed: money(i.required) })}{i.deadline ? ` · ${t('rvp.dueBy', { when: when(i.deadline) })}` : ''}</span>
      {(i.tasksDue > 0 || i.openCases > 0 || i.promisedUntil || i.lastContact) && <span className="muted small">{[i.tasksDue > 0 && t('rvp.tasksDue', { n: i.tasksDue }), i.openCases > 0 && t('rvp.casesOpen', { n: i.openCases }),
        i.promisedUntil && t('rvp.promised', { when: when(i.promisedUntil) }), i.lastContact && t('rvp.lastContact', { outcome: t(`rvp.out.${i.lastContact.outcome}` as Key), when: when(i.lastContact.at) })].filter(Boolean).join(' · ')}</span>}
    </li>
  );
}

/** Bookings whose advance is outstanding, that have follow-up due or an OTA case open, most at risk first. Nothing here cancels a booking. */
export function Attention() {
  const { t } = useT(); const { property } = useAuth();
  const q = useLive<{ businessDate: string; followUpActive: boolean; items: Item[]; summary: { total: number; overdue: number; failed: number; critical: number; high: number; tasksDue: number } }>(`/v1/properties/${property!.id}/revenue-protect/attention`, 60_000);
  const [filter, setFilter] = useState<'ALL' | 'OVERDUE' | 'HIGH' | 'TASKS'>('ALL');
  const [open, setOpen] = useState<string | null>(null);
  if (!q.data) return <Waiting on={q} />;
  const s = q.data.summary;
  const items = q.data.items.filter((i) => filter === 'ALL' || (filter === 'OVERDUE' ? i.assurance.status === 'OVERDUE' || i.assurance.status === 'PAYMENT_FAILED' : filter === 'HIGH' ? i.risk?.level === 'HIGH' || i.risk?.level === 'CRITICAL' : i.tasksDue > 0));
  return (
    <section className="stack">
      <h2>{t('rvp.attention.title')}</h2>
      <p className="muted small">{t('rvp.attention.intro')}</p>
      {!q.data.followUpActive && <p className="muted small">{t('rvp.followUpOff')}</p>}
      <div className="row wrap">
        <Chip active={filter === 'ALL'} onClick={() => setFilter('ALL')}>{t('rvp.f.all', { n: s.total })}</Chip>
        <Chip active={filter === 'OVERDUE'} onClick={() => setFilter('OVERDUE')}>{t('rvp.f.overdue', { n: s.overdue + s.failed })}</Chip>
        {q.data.items.some((i) => i.risk) && <Chip active={filter === 'HIGH'} onClick={() => setFilter('HIGH')}>{t('rvp.f.high', { n: s.high + s.critical })}</Chip>}
        <Chip active={filter === 'TASKS'} onClick={() => setFilter('TASKS')}>{t('rvp.f.tasks', { n: s.tasksDue })}</Chip>
      </div>
      {items.length === 0 ? <Empty text={t('rvp.attention.none')} /> : <ul className="plain stack">{items.map((i) => <Row key={i.reservationId} i={i} onOpen={() => setOpen(i.reservationId)} />)}</ul>}
      {open && <BookingSheet id={open} onClose={() => setOpen(null)} onChanged={q.reload} />}
    </section>
  );
}

/** Follow-up that fell due, for the desk: the same bookings, those with a step to do now, the earliest first. */
export function FollowUp() {
  const { t } = useT(); const { property } = useAuth();
  const q = useLive<{ items: Item[]; followUpActive: boolean }>(`/v1/properties/${property!.id}/revenue-protect/attention`, 60_000);
  const [open, setOpen] = useState<string | null>(null);
  if (!q.data) return <Waiting on={q} />;
  const items = q.data.items.filter((i) => i.tasksDue > 0).sort((a, b) => (a.nextTaskAt ?? '').localeCompare(b.nextTaskAt ?? ''));
  return (
    <section className="stack">
      <h2>{t('rvp.followUp.title')}</h2>
      <p className="muted small">{t(q.data.followUpActive ? 'rvp.followUp.intro' : 'rvp.followUpOff')}</p>
      {items.length === 0 ? <Empty text={t('rvp.followUp.none')} /> : <ul className="plain stack">{items.map((i) => <Row key={i.reservationId} i={i} onOpen={() => setOpen(i.reservationId)} />)}</ul>}
      {open && <BookingSheet id={open} onClose={() => setOpen(null)} onChanged={q.reload} />}
    </section>
  );
}

/** One booking: how safe its money is and why, its terms as booked, what the desk has done, and what it can do now. */
export function BookingSheet({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const when = useWhen();
  const base = `/v1/properties/${property!.id}/revenue-protect`;
  const d = useLive<Detail>(`${base}/bookings/${id}`, 60_000);
  const [dialog, setDialog] = useState<null | 'contact' | 'exception' | 'case'>(null);
  const { busy, problem, run } = useAction();
  const done = () => { d.reload(); onChanged(); setDialog(null); };
  const taskDone = async (task: Task, how: string) => { if (await run(() => api('POST', `${base}/tasks/${task.id}/done`, { how }))) done(); };
  const x = d.data;
  const terms = x?.terms[0];
  return (
    <Sheet title={x ? `${x.guest} · ${x.confirmationNo}` : t('common.loading')} onClose={onClose} wide>
      {!x ? <Waiting on={d} /> : <div className="stack">
        <div className="row wrap"><Assurance {...x.assurance} />{x.risk && <RiskBadge level={x.risk.level} />}{x.exception && <span className="muted small">{t(`rvp.exc.${x.exception.kind}` as Key)}</span>}</div>
        <p className="small">{t(`rvp.asWhy.${x.assurance.status}` as Key)}</p>
        <dl className="rvp-kv small">
          <dt>{t('rvp.k.stay')}</dt><dd>{x.arrival && x.departure ? `${shortDate(x.arrival, locale)} → ${shortDate(x.departure, locale)}` : '—'} · {money(x.value)}</dd>
          <dt>{t('rvp.k.required')}</dt><dd>{money(x.required)} · {t('rvp.k.paidShort', { paid: money(x.paid) })}</dd>
          <dt>{t('rvp.k.deadline')}</dt><dd>{when(x.deadline)}</dd>
          {x.requestFrom && new Date(x.requestFrom).getTime() > Date.now() && <><dt>{t('rvp.k.askFrom')}</dt><dd>{when(x.requestFrom)}</dd></>}
          {x.segment && <><dt>{t('rvp.k.segment')}</dt><dd>{t(`rvp.seg.${x.segment}` as Key)}</dd></>}
          {!x.mayAsk.ok && <><dt>{t('rvp.k.link')}</dt><dd>{t(`err.${x.mayAsk.code}` as Key)}</dd></>}
        </dl>
        {x.risk && x.risk.factors.length > 0 && <div className="stack"><h3>{t('rvp.riskWhy')}</h3><Factors factors={x.risk.factors} /></div>}
        {x.bookedRisk && <div className="stack" data-booked-risk={x.bookedRisk.level}><h3>{t('rvp.bookedRisk')}</h3>
          <div className="row wrap"><RiskBadge level={x.bookedRisk.level} /><span className="muted small">{t('rvp.bookedRiskHelp')}</span></div>
          {x.bookedRisk.factors.length > 0 && <Factors factors={x.bookedRisk.factors} />}</div>}
        {terms && <div className="stack"><h3>{t('rvp.termsTitle')}</h3>
          <p className="muted small">{t('rvp.termsBasis', { basis: t(`rvp.basis.${terms.basis}` as Key), version: terms.version, by: terms.createdBy ?? t('rvp.system'), when: when(terms.createdAt) })}</p>
          <ul className="small">{terms.detail.explanation.map((e, k) => <li key={k}>{whyText(t, when, e)}</li>)}</ul>
          {x.terms.length > 1 && <p className="muted small">{t('rvp.termsVersions', { n: x.terms.length })}</p>}</div>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {x.tasks.some((k) => k.status === 'OPEN') && <div className="stack"><h3>{t('rvp.tasks')}</h3><ul className="plain stack">{x.tasks.filter((k) => k.status === 'OPEN').map((k) => (
          <li key={k.id} className="card inner row between wrap"><span className="small"><strong>{t(`rvp.act.${k.action}` as Key)}</strong> · {when(k.dueAt)}{k.forManager ? ` · ${t('rvp.forManager')}` : ''}</span>
            {can('revenue_protect.follow_up') && <span className="actions"><button disabled={busy} onClick={() => setDialog('contact')}>{t('rvp.logContact')}</button><button disabled={busy} onClick={() => void taskDone(k, 'NOT_NEEDED')}>{t('rvp.notNeeded')}</button></span>}</li>))}</ul></div>}
        <div className="actions">
          <button onClick={() => navigate(`/reservations/${x.reservationId}`)}>{t('rvp.openBooking')}</button>
          {x.phone && <a className="button" href={`tel:${x.phone}`} dir="ltr">{x.phone}</a>}
          {can('revenue_protect.follow_up') && <button className="primary" onClick={() => setDialog('contact')}>{t('rvp.logContact')}</button>}
          {can('revenue_protect.exception') && (x.status === 'CONFIRMED' || x.status === 'OPTION') && <button onClick={() => setDialog('exception')}>{t('rvp.exception')}</button>}
          {can('revenue_protect.ota_case') && <button onClick={() => setDialog('case')}>{t('rvp.openCase')}</button>}
        </div>
        {x.contacts.length > 0 && <div className="stack"><h3>{t('rvp.contacts')}</h3><ul className="plain small">{x.contacts.map((c) => <li key={c.id} className="card inner">{when(c.at)} · {t(`rvp.how.${c.how}` as Key)} · <strong>{t(`rvp.out.${c.outcome}` as Key)}</strong>{c.promisedAt ? ` · ${t('rvp.promised', { when: when(c.promisedAt) })}` : ''}{c.arrivalAt ? ` · ${t('rvp.arrivesAt', { when: when(c.arrivalAt) })}` : ''}{c.by ? ` · ${c.by}` : ''}{c.note ? ` · ${c.note}` : ''}</li>)}</ul></div>}
        {x.exceptions.length > 0 && <div className="stack"><h3>{t('rvp.exceptions')}</h3><ul className="plain small">{x.exceptions.map((e) => <li key={e.id} className="card inner">{when(e.at)} · <strong>{t(`rvp.exc.${e.kind}` as Key)}</strong>{e.untilAt ? ` · ${when(e.untilAt)}` : ''} · {t(`rvp.reason.${e.reasonCode}` as Key)} · {e.note}{e.by ? ` · ${e.by}` : ''}</li>)}</ul></div>}
        {x.cases.length > 0 && <div className="stack"><h3>{t('rvp.cases')}</h3><ul className="plain stack">{x.cases.map((c) => <CaseCard key={c.id} c={c} onChanged={done} />)}</ul></div>}
        {x.tasks.some((k) => k.status !== 'OPEN') && <details className="small"><summary>{t('rvp.history')}</summary><ul className="plain">{x.tasks.filter((k) => k.status !== 'OPEN').map((k) => <li key={k.id}>{t(`rvp.act.${k.action}` as Key)} · {k.status === 'DONE' ? `${t(`rvp.how.${k.doneHow}` as Key)}${k.doneBy ? ` · ${k.doneBy}` : ` · ${t('rvp.system')}`}` : t(`rvp.skip.${k.skipReason}` as Key)} · {when(k.doneAt)}</li>)}</ul></details>}
      </div>}
      {x && dialog === 'contact' && <ContactSheet base={base} id={id} taskId={x.tasks.find((k) => k.status === 'OPEN')?.id} onDone={done} onClose={() => setDialog(null)} />}
      {x && dialog === 'exception' && <ExceptionSheet base={base} id={id} hasOne={!!x.exception} onDone={done} onClose={() => setDialog(null)} />}
      {x && dialog === 'case' && <CaseSheet base={base} id={id} ota={x.source.startsWith('OTA_')} onDone={done} onClose={() => setDialog(null)} />}
    </Sheet>
  );
}

/** Records a call or message with the guest. With `outcome` set the form is for that one outcome (the night audit's "Arriving late…"). */
export function ContactSheet({ base, id, taskId, outcome: fixed, onDone, onClose }: { base: string; id: string; taskId?: string; outcome?: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const zone = useZone();
  const [how, setHow] = useState('PHONE'); const [outcome, setOutcome] = useState(fixed ?? 'NO_ANSWER'); const [at, setAt] = useState(() => wallInput(Date.now() + 3 * 3_600_000, zone)); const [note, setNote] = useState('');
  const { busy, problem, run } = useAction();
  const needsTime = outcome === 'PAYMENT_PROMISED' || outcome === 'LATE_ARRIVAL';
  const go = async () => {
    const body = { how, outcome, ...(outcome === 'PAYMENT_PROMISED' ? { promisedAt: fromWallInput(at, zone) } : {}), ...(outcome === 'LATE_ARRIVAL' ? { arrivalAt: fromWallInput(at, zone) } : {}), ...(taskId ? { taskId } : {}), ...(note.trim() ? { note: note.trim() } : {}) };
    if (await run(() => api('POST', `${base}/bookings/${id}/contacts`, body))) onDone();
  };
  return (
    <Sheet title={t('rvp.logContact')} onClose={onClose}>
      <label>{t('rvp.how')}<select value={how} onChange={(e) => setHow(e.target.value)}>{HOWS.map((h) => <option key={h} value={h}>{t(`rvp.how.${h}` as Key)}</option>)}</select></label>
      {fixed ? <p><strong>{t(`rvp.out.${fixed}` as Key)}</strong></p> : <label>{t('rvp.outcome')}<select value={outcome} onChange={(e) => setOutcome(e.target.value)}>{OUTCOMES.map((o) => <option key={o} value={o}>{t(`rvp.out.${o}` as Key)}</option>)}</select></label>}
      {needsTime && <label>{t(outcome === 'PAYMENT_PROMISED' ? 'rvp.promisedAt' : 'rvp.arrivalAt')}<input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></label>}
      {outcome === 'CANCELLATION_REQUESTED' && <p className="muted small">{t('rvp.cancelHint')}</p>}
      <label>{t('common.note')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('common.save')}</button></div>
    </Sheet>
  );
}

function ExceptionSheet({ base, id, hasOne, onDone, onClose }: { base: string; id: string; hasOne: boolean; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const stepUp = useStepUp(); const zone = useZone();
  const [kind, setKind] = useState<'WAIVE' | 'EXTEND' | 'REVOKE'>('EXTEND'); const [until, setUntil] = useState(() => wallInput(Date.now() + 24 * 3_600_000, zone)); const [reasonCode, setReason] = useState('GUEST_IN_CONTACT'); const [note, setNote] = useState('');
  const { busy, problem, run } = useAction();
  const go = async () => { if (await run(() => stepUp(() => api('POST', `${base}/bookings/${id}/exceptions`, { kind, reasonCode, note: note.trim(), ...(kind === 'EXTEND' ? { untilAt: fromWallInput(until, zone) } : {}) })))) onDone(); };
  return (
    <Sheet title={t('rvp.exception')} onClose={onClose}>
      <p className="muted small">{t('rvp.exceptionHelp')}</p>
      <label>{t('rvp.excKind')}<select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>{(['EXTEND', 'WAIVE', ...(hasOne ? ['REVOKE'] : [])] as const).map((k) => <option key={k} value={k}>{t(`rvp.exc.${k}` as Key)}</option>)}</select></label>
      {kind === 'EXTEND' && <label>{t('rvp.newDeadline')}<input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} /></label>}
      <label>{t('rvp.reasonCode')}<select value={reasonCode} onChange={(e) => setReason(e.target.value)}>{['RETURNING_GUEST', 'CORPORATE_ARRANGEMENT', 'PAYMENT_PROBLEM', 'GUEST_IN_CONTACT', 'MANAGER_DISCRETION', 'OTHER'].map((r) => <option key={r} value={r}>{t(`rvp.reason.${r}` as Key)}</option>)}</select></label>
      <label>{t('rvp.why')}<input value={note} onChange={(e) => setNote(e.target.value)} required minLength={3} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || note.trim().length < 3} onClick={() => void go()}>{t('common.save')}</button></div>
    </Sheet>
  );
}

const CARD_FAILURES = ['DECLINED_BY_ISSUER', 'EXPIRED', 'INVALID_NUMBER', 'INSUFFICIENT_FUNDS', 'CARD_NOT_ACCEPTED', 'AUTHENTICATION_FAILED'];
const VALIDATED_VIA = ['CARD_TERMINAL', 'PAYMENT_PROVIDER', 'OTA_CARD_TOOL'];
function CaseSheet({ base, id, ota, onDone, onClose }: { base: string; id: string; ota: boolean; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const kinds = ota ? ['INVALID_CARD', 'OTA_CANCELLATION', 'OTA_NO_SHOW', 'CHARGEBACK'] : ['CHARGEBACK'];
  const [kind, setKind] = useState(kinds[0]!); const [failure, setFailure] = useState(CARD_FAILURES[0]!); const [via, setVia] = useState(VALIDATED_VIA[0]!); const [evidence, setEvidence] = useState(''); const [amount, setAmount] = useState(''); const [reason, setReason] = useState('');
  const { busy, problem, run } = useAction();
  const go = async () => {
    const body = { kind, ...(kind === 'INVALID_CARD' ? { cardFailure: failure, validatedVia: via, evidence: evidence.trim() } : {}), ...(kind === 'CHARGEBACK' ? { amount: amount.trim() } : {}), ...(reason.trim() ? { reason: reason.trim() } : {}) };
    if (await run(() => api('POST', `${base}/bookings/${id}/cases`, body))) onDone();
  };
  return (
    <Sheet title={t('rvp.openCase')} onClose={onClose}>
      <p className="muted small">{t('rvp.caseHelp')}</p>
      <label>{t('rvp.caseKind')}<select value={kind} onChange={(e) => setKind(e.target.value)}>{kinds.map((k) => <option key={k} value={k}>{t(`rvp.ck.${k}` as Key)}</option>)}</select></label>
      {kind === 'INVALID_CARD' && <>
        <p className="small">{t('rvp.invalidCardRule')}</p>
        <label>{t('rvp.cardFailure')}<select value={failure} onChange={(e) => setFailure(e.target.value)}>{CARD_FAILURES.map((f) => <option key={f} value={f}>{t(`rvp.cf.${f}` as Key)}</option>)}</select></label>
        <label>{t('rvp.validatedVia')}<select value={via} onChange={(e) => setVia(e.target.value)}>{VALIDATED_VIA.map((v) => <option key={v} value={v}>{t(`rvp.vv.${v}` as Key)}</option>)}</select></label>
        <label>{t('rvp.evidence')}<input value={evidence} onChange={(e) => setEvidence(e.target.value)} placeholder={t('rvp.evidenceHint')} aria-describedby="rvp-no-card" /></label>
        <p className="muted" id="rvp-no-card">{t('rvp.noCardNumber')}</p>
      </>}
      {kind === 'CHARGEBACK' && <label>{t('ar.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" /></label>}
      <label>{t('common.note')}<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || (kind === 'INVALID_CARD' && evidence.trim().length < 3)} onClick={() => void go()}>{t('rvp.openCase')}</button></div>
    </Sheet>
  );
}

interface CaseRow { id: string; seq: number; kind: string; status: string; source: string; cardFailure: string | null; waitUntil: string | null; openedAt: string; reservationId: string; confirmationNo: string; externalRef: string | null; guest: string;
  next: { step: string; who: 'STAFF' | 'MANAGER'; reference: boolean; outcomes: string[]; marksNoShow?: boolean } | null }
/** One case's next step, as the person at the OTA's extranet records it. */
function StepForm({ c, onDone }: { c: { id: string; next: NonNullable<CaseRow['next']>; waitUntil: string | null }; onDone: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const stepUp = useStepUp(); const when = useWhen();
  const [reference, setReference] = useState(''); const [outcome, setOutcome] = useState(c.next.outcomes[0] ?? ''); const [note, setNote] = useState('');
  const { busy, problem, run } = useAction();
  const manager = c.next.who === 'MANAGER';
  if (manager && !can('revenue_protect.ota_approve')) return <p className="muted small">{t('rvp.waitManager', { step: t(`rvp.step.${c.next.step}` as Key) })}</p>;
  if (c.next.marksNoShow && !can('reservation.cancel')) return <p className="muted small">{t('rvp.waitNoShowRight', { step: t(`rvp.step.${c.next.step}` as Key) })}</p>;   // this step marks the booking a no-show
  const waiting = !!c.waitUntil && new Date(c.waitUntil).getTime() > Date.now();
  const go = async () => {
    const body = { step: c.next.step, ...(outcome ? { outcome } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}), ...(note.trim() ? { note: note.trim() } : {}) };
    if (await run(() => stepUp(() => api('POST', `/v1/properties/${property!.id}/revenue-protect/cases/${c.id}/steps`, body)))) onDone();
  };
  return (
    <div className="stack">
      <strong className="small">{t('rvp.nextStep', { step: t(`rvp.step.${c.next.step}` as Key) })}</strong>
      <p className="muted small">{t(`rvp.stepHelp.${c.next.step}` as Key)}</p>
      {waiting && <p className="small">{t('rvp.waitUntil', { when: when(c.waitUntil) })}</p>}
      {c.next.outcomes.length > 0 && <label>{t('rvp.outcome')}<select value={outcome} onChange={(e) => setOutcome(e.target.value)}>{c.next.outcomes.map((o) => <option key={o} value={o}>{t(`rvp.so.${o}` as Key)}</option>)}</select></label>}
      {c.next.reference && <label>{t('rvp.reference')}<input value={reference} onChange={(e) => setReference(e.target.value)} placeholder={t('rvp.referenceHint')} /></label>}
      <label>{t('common.note')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || waiting || (c.next.reference && reference.trim().length < 2)} onClick={() => void go()}>{t('rvp.recordStep')}</button></div>
    </div>
  );
}
function CaseCard({ c, onChanged }: { c: CaseView; onChanged: () => void }) {
  const { t } = useT(); const when = useWhen(); const { property } = useAuth();
  const list = useLive<{ items: CaseRow[] }>(c.status === 'OPEN' ? `/v1/properties/${property!.id}/revenue-protect/cases?status=OPEN` : null, 60_000);
  const row = list.data?.items.find((r) => r.id === c.id);
  return (
    <li className="card inner stack">
      <div className="row between"><strong>{t(`rvp.ck.${c.kind}` as Key)} #{c.seq}</strong><span className="small">{t(`rvp.cs.${c.status}` as Key)}</span></div>
      {c.cardFailure && <span className="small">{t(`rvp.cf.${c.cardFailure}` as Key)} · {t(`rvp.vv.${c.validatedVia}` as Key)}{c.evidence ? ` · ${c.evidence}` : ''}</span>}
      <ol className="small">{c.steps.map((s, k) => <li key={k}>{t(`rvp.step.${s.step}` as Key)}{s.outcome ? ` · ${t(`rvp.so.${s.outcome}` as Key)}` : ''}{s.reference ? ` · ${s.reference}` : ''} · {s.by ?? ''} · {when(s.at)}</li>)}</ol>
      {row?.next && <StepForm c={{ id: c.id, next: row.next, waitUntil: row.waitUntil }} onDone={() => { list.reload(); onChanged(); }} />}
    </li>
  );
}

/** Work done at the OTA by a person and recorded here: invalid cards, cancellations, no-shows, chargebacks. */
export function OtaCases() {
  const { t } = useT(); const { property } = useAuth(); const when = useWhen();
  const [all, setAll] = useState(false);
  const list = useLive<{ items: CaseRow[] }>(`/v1/properties/${property!.id}/revenue-protect/cases?status=${all ? 'ALL' : 'OPEN'}`, 60_000);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="stack">
      <h2>{t('rvp.cases.title')}</h2>
      <p className="muted small">{t('rvp.cases.intro')}</p>
      <div className="row"><Chip active={!all} onClick={() => setAll(false)}>{t('rvp.cases.open')}</Chip><Chip active={all} onClick={() => setAll(true)}>{t('rvp.cases.all')}</Chip></div>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <Empty text={t('rvp.cases.none')} /> : <ul className="plain stack">{list.data.items.map((c) => (
        <li key={c.id} className="card inner stack">
          <div className="row between wrap"><button className="link" onClick={() => setOpen(c.reservationId)}><strong>{t(`rvp.ck.${c.kind}` as Key)} #{c.seq}</strong> · {c.guest} · <span dir="ltr">{c.confirmationNo}{c.externalRef ? ` / ${c.externalRef}` : ''}</span></button><span className="small">{t(`rvp.cs.${c.status}` as Key)} · {when(c.openedAt)}</span></div>
          {c.next && <StepForm c={{ id: c.id, next: c.next, waitUntil: c.waitUntil }} onDone={list.reload} />}
        </li>))}</ul>}
      {open && <BookingSheet id={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
    </section>
  );
}

interface NoShowItem { reservationId: string; confirmationNo: string; source: string; externalRef: string | null; guest: string; phone: string | null; arrival: string; eligible: boolean; checks: Array<{ key: string; ok: boolean; blocking: boolean }>;
  maxFee: Amount; depositHeld: Amount; toCollect: Amount; otaReportBy: string | null; roomNightsReturned: number; ota: boolean; openCases: string[] }
/** Arrivals that have not come: whether each may be called a no-show yet, what may be charged, and what the OTA must be told by when. */
export function NoShows() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const when = useWhen();
  const base = `/v1/properties/${property!.id}/revenue-protect`;
  const list = useLive<{ businessDate: string; cutoffTime: string; graceMinutes: number; items: NoShowItem[] }>(`${base}/no-shows`, 60_000);
  const { busy, problem, run } = useAction();
  if (!list.data) return <Waiting on={list} />;
  const report = async (id: string) => { if (await run(() => api('POST', `${base}/bookings/${id}/cases`, { kind: 'OTA_NO_SHOW' }))) list.reload(); };
  return (
    <section className="stack">
      <h2>{t('rvp.ns.title')}</h2>
      <p className="muted small">{t('rvp.ns.intro', { cutoff: list.data.cutoffTime, grace: list.data.graceMinutes })}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {list.data.items.length === 0 ? <Empty text={t('rvp.ns.none')} /> : <ul className="plain stack">{list.data.items.map((i) => (
        <li key={i.reservationId} className="card inner stack">
          <div className="row between wrap"><strong>{i.guest} · <span dir="ltr">{i.confirmationNo}</span></strong><StatusBadge tone={i.eligible ? 'warn' : 'neutral'} icon={i.eligible ? 'alert' : 'clock'}>{t(i.eligible ? 'rvp.ns.eligible' : 'rvp.ns.notYet')}</StatusBadge></div>
          <span className="small">{t('rvp.arrives', { date: shortDate(i.arrival, locale) })} · {t(`src.${i.source}` as Key)}{i.externalRef ? ` · OTA ${i.externalRef}` : ''}</span>
          <ul className="small">{i.checks.map((c) => <li key={c.key}>{c.ok ? '✓' : c.blocking ? '✗' : '!'} {t(`rvp.nsc.${c.key}` as Key)}</li>)}</ul>
          <span className="small">{t('rvp.ns.money', { fee: money(i.maxFee), held: money(i.depositHeld), collect: money(i.toCollect) })}</span>
          {i.otaReportBy && <span className="small">{t('rvp.ns.reportBy', { when: when(i.otaReportBy) })}</span>}
          <div className="actions">
            <button onClick={() => navigate(`/reservations/${i.reservationId}`)}>{t('rvp.openBooking')}</button>
            {i.ota && i.eligible && can('revenue_protect.ota_case') && !i.openCases.includes('OTA_NO_SHOW') && <button className="primary" disabled={busy} onClick={() => void report(i.reservationId)}>{t('rvp.ns.reportOta')}</button>}
          </div>
          {!i.ota && i.eligible && <p className="muted small">{t('rvp.ns.direct')}</p>}
        </li>))}</ul>}
    </section>
  );
}
