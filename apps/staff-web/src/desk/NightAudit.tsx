import { useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag, type Locale } from '../i18n/index.js';
import { en, type Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { Link } from '../shell/router.js';
import { businessDayChanged, useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import type { Amount } from './types.js';
import { Waiting } from '../ui/Waiting.js';
import { AutomaticRun, type Automatic } from './AutomaticRun.js';
import { CloseSheet, type WaitingVoid } from './Cashier.js';
import { ContactSheet } from '../protect/Work.js';

/** What stops a reopen, in words: "1 payment", not "1 payments" (the counted kinds have their own text for one). */
const blockerKey = (kind: string, n: number): Key => (n === 1 && `reo.b1.${kind}` in en ? `reo.b1.${kind}` : `reo.b.${kind}`) as Key;

interface Exc { kind: string; severity: 'BLOCKING' | 'WARNING'; overridable: boolean; count: number; items: Array<Record<string, unknown>>; message: string }
interface Status { businessDate: string; automatic?: Automatic; lastCompleted: { businessDate: string; completedAt: string; automatic?: boolean } | null; currentRun: { id: string; status: string; error: string | null } | null; reopened?: { at: string; by: string | null; reason: string } | null; exceptions: Exc[]; canStart: boolean; needsOverride: string[] }
interface ReopenNoShow { reservationId: string; confirmationNo: string; guest: string; roomType: string; arrival: string; fee: Amount }
interface ReopenCheck { canReopen: boolean; businessDate: string; reopensTo?: string; run: { id: string; businessDate: string; closedAt: string; closedBy: string; automatic?: boolean } | null; blockers: Array<{ kind: string; count: number }>; noShows: ReopenNoShow[] }
interface ReopenResult { businessDate: string; noShowsBack: string[]; noShowsKept: Array<{ confirmationNo: string; reason: string }>; noShowFeesTakenOff: string }
interface Run { id: string; businessDate: string; status: string; resumedCount: number; steps: Array<{ key: string; status: string; error: string | null }>; summary?: { roomsSold: number; occupancyPct: number; roomRevenue: Amount; nextBusinessDate: string } }
interface Report {
  businessDate: string; occupancy: { roomsAvailable: number; roomsSold: number; occupancyPct: number }; revenue: { room: Amount; fees: Amount; other: Amount; adr: Amount; revPar: Amount };
  movement: { arrivals: number; departures: number; inHouse: number; noShows: number; cancellations: number }; ledger: { guestLedger: Amount; advanceDeposits: Amount }; paymentsByTender: Record<string, Amount>; cashierVariance: Amount;
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));
const when = (iso: string, locale: Locale) => new Date(iso).toLocaleString(intlTag(locale), { dateStyle: 'medium', timeStyle: 'short' });
/** One readable line per item, in the staff member's language where we wrote the words; a guest's promised time is on the hotel's clock. */
function describe(t: (k: Key, v?: Record<string, string | number>) => string, kind: string, it: Record<string, unknown>, at: (iso: string) => string): string {
  switch (kind) {
    case 'LATE_ARRIVAL_HELD': return [str(it.guest), str(it.confirmationNo), t('au.lateBy', { time: at(str(it.promisedUntil)) })].filter(Boolean).join(' · ');
    case 'DAY_USE_IN_HOUSE': return [str(it.guest), it.room ? `${t('d.room')} ${str(it.room)}` : '', str(it.confirmationNo), t('au.dayUseUntil', { time: str(it.until) })].filter(Boolean).join(' · ');
    case 'OPEN_CASHIER_SESSION': return [str(it.cashier), str(it.register), it.openedAt ? t('cash.openSince', { at: at(str(it.openedAt)) }) : ''].filter(Boolean).join(' · ');
    case 'DEPARTURE_OVERDUE': return [it.room ? `${t('d.room')} ${str(it.room)}` : '', str(it.confirmationNo), t('au.dueOn', { date: str(it.departure) })].filter(Boolean).join(' · ');
    case 'ARRIVAL_PENDING': return [str(it.guest), str(it.confirmationNo), str(it.arrival), it.lateUntil ? t('au.lateNotGuaranteed', { time: at(str(it.lateUntil)) }) : '', it.heldNight ? t('au.heldNightOff') : ''].filter(Boolean).join(' · ');
    case 'HOLD_WITH_MONEY': return [str(it.guest), str(it.confirmationNo), str(it.arrival)].filter(Boolean).join(' · ');
    case 'PENDING_BANK_TRANSFER': return [str(it.amount), str(it.reference)].filter(Boolean).join(' · ');
    case 'VOID_WAITING': return [str(it.no), str(it.guest), money({ amount: str(it.amount), currency: str(it.currency) }), t(`pay.m.${str(it.method)}` as Key)].filter(Boolean).join(' · ');
    case 'EARLY_AUDIT': return str(it.localDate) && str(it.localDate) < str(it.businessDate)
      ? t('au.earlyNotStarted', { date: str(it.businessDate), today: str(it.localDate) })
      : t('au.early', { date: str(it.businessDate), hour: str(it.localHour) });
    default: return [str(it.kind), str(it.date), str(it.detail)].filter(Boolean).join(' · ');
  }
}

/** Closing the day: what is in the way, what a manager can override, the run itself, and the finished days' reports. */
export function NightAudit() {
  const { t, locale } = useT();
  const { property, can, me } = useAuth();
  const base = `/v1/properties/${property!.id}/night-audit`;
  const st = useLive<Status>(`${base}/status`, 20_000);
  const days = useLive<{ items: Array<{ businessDate: string; occupancyPct: number; roomRevenue: Amount; roomsSold: number }> }>(can('report.view') ? `${base}/reports?limit=14` : null, 60_000);
  const withStepUp = useStepUp();
  const [reasons, setReasons] = useState<Record<string, string>>({}); const [run, setRun] = useState<Run | null>(null); const [report, setReport] = useState<string | null>(null);
  const [late, setLate] = useState<string | null>(null);                                         // the booking whose guest just called to say they will come late
  const [drawer, setDrawer] = useState<{ id: string; name: string; waiting: WaitingVoid[] } | null>(null);              // a drawer its cashier left open, counted and closed here
  const a = useAction();
  const s = st.data;
  if (!s) return <Waiting on={st} />;
  const need = s.exceptions.filter((e) => e.severity === 'BLOCKING' && e.overridable);
  // The day is not over yet and this person may not close it early (only the owner or a General Manager may): nothing to do until the evening,
  // so no reason boxes and no button that invites closing tomorrow's day by mistake. A stopped run can still be resumed.
  const notYet = need.some((e) => e.kind === 'EARLY_AUDIT') && !can('nightaudit.close_early') && !s.currentRun;
  const ready = need.every((e) => (reasons[e.kind] ?? '').trim().length >= 3);
  const start = async () => {
    const overrides = need.map((e) => ({ kind: e.kind, reason: reasons[e.kind]!.trim() }));
    const r = await a.run(() => withStepUp(() => api<Run>('POST', `${base}/runs`, { overrides })));
    if (r) { setRun(r); st.reload(); days.reload(); if (r.status === 'COMPLETED') businessDayChanged(); }
  };
  return (
    <section>
      <h2>{t('nav.audit')}</h2>
      <details className="card inner"><summary><strong>{t('au.how')}</strong></summary><ol>{([1, 2, 3, 4, 5, 6] as const).map((n) => <li key={n}>{t(`au.how.${n}` as Key)}</li>)}</ol></details>
      <div className="card stack">
        <div className="row between"><span>{t('property.businessDate')}</span><strong className="big">{s.businessDate}</strong></div>
        <p className="muted small">{s.lastCompleted ? t(s.lastCompleted.automatic ? 'nra.last' : 'au.last', { date: s.lastCompleted.businessDate }) : t('au.never')}</p>
        {s.currentRun && s.currentRun.status !== 'COMPLETED' && <p className="warnbox">{t('au.unfinished')} {s.currentRun.error ?? ''}</p>}
        {s.reopened && <p className="warnbox">{t('reo.wasReopened', { date: s.businessDate, by: s.reopened.by ?? '', when: when(s.reopened.at, locale) })} “{s.reopened.reason}”</p>}
      </div>
      {s.automatic && <AutomaticRun base={base} v={s.automatic} onDone={() => st.reload()} />}
      {notYet && <div className="card ok stack"><strong>{t('au.notYet.title')}</strong><span>{t('au.notYet', { date: s.businessDate })}</span></div>}
      {s.exceptions.length === 0 && <p className="ok">✓ {t('au.allClear')}</p>}
      {s.exceptions.map((e) => (
        <div key={e.kind} className={`card inner stack${e.severity === 'BLOCKING' ? ' blocking' : ''}`}>
          <div className="row between"><strong>{t(`au.k.${e.kind}` as Key)}</strong><Badge tone={e.severity === 'BLOCKING' ? 'dirty' : 'warn'}>{e.severity === 'BLOCKING' ? t('au.blocking') : t('au.warning')} · {e.count}</Badge></div>
          <ul className="small plain">{e.items.slice(0, 6).map((it, i) => <li key={i} className={(e.kind === 'ARRIVAL_PENDING' && it.reservationId && can('revenue_protect.follow_up')) || it.sessionId || (e.kind === 'DEPARTURE_OVERDUE' && it.reservationId) ? 'row between' : undefined}>
            <span>{describe(t, e.kind, it, (iso) => dateTime(iso, locale, property!.timezone))}</span>
            {e.kind === 'ARRIVAL_PENDING' && !!it.reservationId && can('revenue_protect.follow_up') && <button className="small" onClick={() => setLate(str(it.reservationId))}>{t('au.arrivingLate')}</button>}
            {!!it.sessionId && (it.cashierId === me!.user.id ? <Link className="button small" to="/reservations?tab=cashier">{t('au.closeYours')}</Link>
              : can('cashier.operate') && <button className="small" onClick={() => setDrawer({ id: str(it.sessionId), name: str(it.cashier), waiting: (it.waitingVoids as WaitingVoid[] | undefined) ?? [] })}>{t('cash.close')}</button>)}
            {e.kind === 'DEPARTURE_OVERDUE' && !!it.reservationId && <Link className="button small" to={`/reservations/${str(it.reservationId)}`}>{t('au.openBooking')}</Link>}
          </li>)}</ul>
          {e.kind === 'VOID_WAITING' && <p className="small">{t('au.voidWaiting')}{can('refund.approve') && <> <Link to="/finance?tab=refunds">{t('au.voidWaitingOpen')}</Link></>}</p>}
          {e.severity === 'BLOCKING' && !e.overridable && <p className="error small">{t('au.cannotOverride')}</p>}
          {e.severity === 'BLOCKING' && e.overridable && (e.kind === 'EARLY_AUDIT' && !can('nightaudit.close_early')
            ? <p className="muted small">{t('au.earlyOwnerOnly')}</p>
            : notYet ? null
            : can('nightaudit.override')
              ? <label>{t('au.overrideReason')}<input value={reasons[e.kind] ?? ''} onChange={(ev) => setReasons({ ...reasons, [e.kind]: ev.target.value })} /></label>
              : <p className="error small">{t('au.needsManager')}</p>)}
        </div>
      ))}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {can('nightaudit.run') && !notYet && <div className="actions"><button className="primary" disabled={a.busy || !s.canStart || (need.length > 0 && (!ready || !can('nightaudit.override')))} onClick={start}>{s.currentRun ? t('au.resume') : t('au.run')}</button></div>}
      {run && (
        <div className="card stack"><div className="row between"><strong>{t('au.result')}</strong><Badge tone={run.status === 'COMPLETED' ? 'clean' : 'dirty'}>{t(`au.s.${run.status}` as Key)}</Badge></div>
          <ul className="plain small">{run.steps.map((x) => <li key={x.key} className="row between"><span>{t(`au.step.${x.key}` as Key)}</span><span className={x.status === 'DONE' ? 'ok' : x.status === 'FAILED' ? 'error' : 'muted'}>{x.status}</span></li>)}</ul>
          {run.summary && <p>{t('au.summary', { sold: run.summary.roomsSold, occ: run.summary.occupancyPct, rev: money(run.summary.roomRevenue), next: run.summary.nextBusinessDate })}</p>}</div>
      )}
      {days.data && days.data.items.length > 0 && (<>
        <h3>{t('au.reports')}</h3>
        <ul className="plain rows">{days.data.items.map((d) => <li key={d.businessDate}><button className="row-card" onClick={() => setReport(d.businessDate)}><span className="rc-main"><strong>{d.businessDate}</strong><span className="muted small">{d.roomsSold} {t('au.sold')} · {d.occupancyPct}%</span></span><span className="rc-side"><strong>{money(d.roomRevenue)}</strong></span></button></li>)}</ul></>)}
      {can('nightaudit.reopen') && (s.lastCompleted || s.reopened) && <ReopenDay base={base} onDone={() => { st.reload(); days.reload(); setRun(null); businessDayChanged(); }} />}
      {report && <ReportSheet date={report} onClose={() => setReport(null)} />}
      {drawer && <CloseSheet id={drawer.id} forName={drawer.name} waiting={drawer.waiting} onDone={() => st.reload()} onClose={() => setDrawer(null)} />}
      {late && <ContactSheet base={`/v1/properties/${property!.id}/revenue-protect`} id={late} outcome="LATE_ARRIVAL" onDone={() => { setLate(null); st.reload(); }} onClose={() => setLate(null)} />}
    </section>
  );
}

function ReportSheet({ date, onClose }: { date: string; onClose: () => void }) {
  const { t } = useT();
  const { property } = useAuth();
  const r = useLive<Report>(`/v1/properties/${property!.id}/night-audit/reports/${date}`, 600_000);
  const d = r.data;
  const row = (k: string, v: string) => <div className="row between" key={k}><span>{k}</span><strong>{v}</strong></div>;
  return (<Sheet title={`${t('au.report')} · ${date}`} onClose={onClose}>
    {!d ? <Waiting on={r} /> : (<>
      <div className="card inner stack small">
        {row(t('au.occupancy'), `${d.occupancy.occupancyPct}% (${d.occupancy.roomsSold}/${d.occupancy.roomsAvailable})`)}
        {row(t('au.roomRevenue'), money(d.revenue.room))}{row(t('au.adr'), money(d.revenue.adr))}{row(t('au.revpar'), money(d.revenue.revPar))}
        {row(t('au.fees'), money(d.revenue.fees))}{row(t('au.other'), money(d.revenue.other))}
      </div>
      <p className="muted small">{t('bk.exTaxNote')}</p>
      <div className="card inner stack small">{row(t('au.arrivals'), String(d.movement.arrivals))}{row(t('au.departures'), String(d.movement.departures))}{row(t('today.inHouse'), String(d.movement.inHouse))}{row(t('au.noShows'), String(d.movement.noShows))}</div>
      <div className="card inner stack small">{row(t('au.guestLedger'), money(d.ledger.guestLedger))}{row(t('au.deposits'), money(d.ledger.advanceDeposits))}{row(t('cash.variance'), money(d.cashierVariance))}</div>
      <h3>{t('au.payments')}</h3>
      <div className="card inner stack small">{Object.entries(d.paymentsByTender).map(([k, v]) => row(t(`au.tender.${k}` as Key) === `au.tender.${k}` ? k : t(`au.tender.${k}` as Key), money(v)))}</div>
    </>)}
  </Sheet>);
}

/** Undoing the most recent night audit (owner or General Manager): what it changes, what stands in the way, and a reason. */
function ReopenDay({ base, onDone }: { base: string; onDone: () => void }) {
  const { t, locale } = useT();
  const [open, setOpen] = useState(false); const [reason, setReason] = useState(''); const [done, setDone] = useState<ReopenResult | null>(null);
  const chk = useLive<ReopenCheck>(open ? `${base}/reopen` : null, 30_000);
  const withStepUp = useStepUp();
  const a = useAction();
  const c = chk.data;
  const go = async () => {
    if (!c?.run) return;
    const r = await a.run(() => withStepUp(() => api<ReopenResult>('POST', `${base}/reopen`, { runId: c.run!.id, reason: reason.trim() })));
    if (r) { setDone(r); setReason(''); chk.reload(); onDone(); }
  };
  return (
    <details className="card inner" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary><strong>{t('reo.title')}</strong></summary>
      <p className="muted small">{t('reo.help')}</p>
      {done && <div className="card ok stack small"><strong>{t('reo.done', { date: done.businessDate })}</strong>
        {done.noShowsBack.length > 0 && <span>{t('reo.doneBack', { list: done.noShowsBack.join(', '), fee: money(done.noShowFeesTakenOff) })}</span>}
        {done.noShowsKept.map((k) => <span key={k.confirmationNo} className="error">{t('reo.kept', { conf: k.confirmationNo })} {k.reason}</span>)}
        <span>{t('reo.closeAgain')}</span></div>}
      {open && !c && <Spinner />}
      {c && !done && (c.run ? (<>
        <p>{t(c.run.automatic ? 'nra.reoWhich' : 'reo.which', { date: c.run.businessDate, by: c.run.closedBy, when: when(c.run.closedAt, locale) })}</p>
        {c.blockers.length > 0 ? (
          <div className="card inner blocking stack small"><strong>{t('reo.blocked', { date: c.businessDate })}</strong>
            <ul className="plain">{c.blockers.map((b) => <li key={b.kind}>{t(blockerKey(b.kind, b.count), { n: b.count, date: c.businessDate })}</li>)}</ul></div>
        ) : (<>
          <ul className="small">
            <li>{t('reo.will.date', { date: c.run.businessDate })}</li>
            <li>{c.noShows.length ? t(c.noShows.length === 1 ? 'reo.will.noShowsOne' : 'reo.will.noShows', { n: c.noShows.length }) : t('reo.will.noNoShows')}</li>
            <li>{t('reo.will.report')}</li>
            <li>{t('reo.will.charges')}</li>
            <li>{t('reo.will.emails')}</li>
          </ul>
          {c.noShows.length > 0 && <ul className="plain small">{c.noShows.map((n) => <li key={n.reservationId + n.arrival} className="row between"><span>{n.guest} · {n.confirmationNo} · {n.roomType}</span><span>{t('reo.feeOff', { fee: money(n.fee) })}</span></li>)}</ul>}
          <label>{t('reo.reason')}<textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t('reo.reasonHint')} /></label>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="danger" disabled={a.busy || reason.trim().length < 5} onClick={go}>{t('reo.go', { date: c.run.businessDate })}</button></div>
        </>)}
      </>) : <p className="muted small">{t('reo.nothing')}</p>)}
    </details>
  );
}
