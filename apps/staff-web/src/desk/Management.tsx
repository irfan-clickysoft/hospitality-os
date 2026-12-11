import { useState, type ReactNode } from 'react';
import { Link } from '../shell/router.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { addDays, money } from '../lib/format.js';
import { monthStart, PERIODS, rangeFor, type PeriodKey } from '../lib/periods.js';
import { useLive } from '../state.js';
import { Chip, Empty, ErrorLine, Spinner } from '../ui/kit.js';
import type { Amount } from './types.js';

interface Prop {
  id: string; name: string; businessDate: string; closedDays: number;
  period: { occupancyPct: number; roomsSold: number; roomsAvailable: number; roomRevenue: Amount; adr: Amount; revPar: Amount; fees: Amount; otherRevenue: Amount; tax: Amount; noShows: number; cancellations: number };
  trend: Array<{ date: string; occupancyPct: number }>;
  today: { arrivals: number; departures: number; inHouse: number; rooms: number; outOfOrder: number; occupancyPct: number };
  upcoming: { reservations: number; roomNights: number; value: Amount; atRisk: number; atRiskValue: Amount };
  cash: { openSessions: number; awaitingReview: number; variance: Amount };
  approvals: { paymentsToVerify: number; paymentsToVerifyAmount: Amount; sessionsToReview: number };
  issues: { open: number; oldestHours: number };
  maintenance: { active: number; overdue: number; waiting: number; urgent: number; toCheck: number };
  revenueProtection: { otaConfirmed: number; otaGuaranteed: number; otaAtRisk: number; depositConversionPct: number; otaCreated: number; feesNet: Amount; otaReceivable: Amount; otaWrittenOff: Amount };
}
interface Overview {
  from: string; to: string; scope: string;
  totals: { occupancyPct: number; roomsSold: number; roomsAvailable: number; roomRevenue: Amount; adr: Amount; revPar: Amount; arrivalsToday: number; departuresToday: number; inHouse: number };
  properties: Prop[]; salesBySource: Array<{ source: string; amount: Amount }>; salesByCompany: Array<{ companyId: string | null; company: string | null; amount: Amount }>;
  receivables: { asOf: string; totalOpen: Amount; buckets: Record<string, Amount> } | null;
  accounts: { nonCompany: { accounts: number; in: Amount }; unassigned: { count: number; in: Amount } } | null;
  approvals: { companyReceiptsToVerify: number; companyReceiptsAmount: Amount; taxRatesAwaitingApproval: number };
}
const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90plus'] as const;
const zero = (a?: Amount) => !a || /^-?0+(\.0+)?$/.test(a.amount);

const Tile = ({ label, value, sub }: { label: string; value: string; sub?: string }) => (
  <div className="card inner stack tile"><span className="muted small">{label}</span><strong className="big">{value}</strong>{sub && <span className="muted small">{sub}</span>}</div>
);
/** Occupancy per closed day as plain bars (no chart library): height is the percentage. */
function Bars({ days }: { days: Array<{ date: string; occupancyPct: number }> }) {
  if (days.length === 0) return null;
  const w = 8, gap = 3;
  return (
    <svg role="img" aria-label="occupancy" viewBox={`0 0 ${days.length * (w + gap)} 40`} width="100%" height="40" preserveAspectRatio="none" style={{ color: 'var(--brand)' }}>
      {days.map((d, i) => <rect key={d.date} x={i * (w + gap)} y={40 - Math.max(1, d.occupancyPct * 0.4)} width={w} height={Math.max(1, d.occupancyPct * 0.4)} rx="1" fill="currentColor"><title>{d.date}: {d.occupancyPct}%</title></rect>)}
    </svg>
  );
}

type Money = Amount;
interface Dash {
  from: string; to: string; businessDate: string; properties: Array<{ id: string; name: string; businessDate: string }>;
  done: { closedDays: number; occupancyPct: number; roomsSold: number; roomsAvailable: number; roomRevenue: Money; totalRevenue: Money; adr: Money; revPar: Money; noShows: number;
    bookingsMade: number; roomsBooked: number; roomNightsBooked: number; bookedValue: Money; walkIns: number; walkInValue: Money; cancellations: number; discountsGiven: Money;
    paymentsReceived: number; received: Money; refunds: Money; awaitingVerification: Money };
  coming: Array<{ key: string; from: string | null; to: string | null; arrivals: number; tentative: number; roomNights: number; roomNightsAvailable: number; occupancyPct: number; revenue: Money; adr: Money }>;
  tomorrow: Array<{ property: string; reservationId: string; confirmationNo: string; guest: string | null; roomType: string; room: string | null; nights: number; adults: number; children: number; tentative: boolean; source: string; atRisk: boolean; value: Money }>;
  team: Array<{ id: string; name: string; invited: boolean; roles: string[]; done: Record<string, number>; received: Money; open: Record<string, number>; drawerOpenSince: string | null; activity: number; openItems: number }> | null;
}
const DONE = ['checkIns', 'checkOuts', 'bookings', 'payments', 'roomsCleaned', 'repairsDone', 'hotelEyeEntered', 'roomMoves', 'charges', 'discounts', 'cancellations', 'nightAudits'] as const;
const OPEN = ['drawersLeftOpen', 'cleaningLeft', 'repairsOverdue', 'casesOverdue', 'hotelEyePending'] as const;
const Line = ({ label, children, cls }: { label: string; children: ReactNode; cls?: string }) => <div className="row between"><span className={cls}>{label}</span><strong className={cls} dir="auto">{children}</strong></div>;

/** The owner’s page: a period to look back on (what was done), what is coming up, each person’s work, and the per-property view. Read-only. */
export function Management() {
  const { t } = useT();
  const [period, setPeriod] = useState<PeriodKey>('today');
  const [custom, setCustom] = useState<{ from: string; to: string } | null>(null);
  const [prop, setProp] = useState('');
  const first = useLive<Overview>('/v1/management/overview', 120_000);
  // Periods count from the chosen property's business date; with all properties, from the latest one.
  const bd = first.data ? (first.data.properties.find((p) => p.id === prop)?.businessDate ?? first.data.properties.map((p) => p.businessDate).sort().reverse()[0]) : undefined;
  const r = bd ? rangeFor(period, bd, custom) : null;
  const qs = r ? `from=${r.from}&to=${r.to}` : '';
  const ov = useLive<Overview>(r ? `/v1/management/overview?${qs}` : null, 120_000);
  const dash = useLive<Dash>(r ? `/v1/management/dashboard?${qs}${prop ? `&propertyId=${prop}` : ''}` : null, 120_000);
  if (!first.data || !bd || !r) return <Spinner />;
  const d = ov.data ?? first.data; const x = dash.data;
  const shown = d.properties.filter((p) => !prop || p.id === prop);
  const pick = (k: PeriodKey) => { setPeriod(k); if (k === 'custom' && !custom) setCustom({ from: monthStart(bd), to: bd }); };
  return (
    <section className="stack">
      <h2>{t('nav.management')}</h2>
      {first.data.properties.length > 1 && <label>{t('od.property')}<select value={prop} onChange={(e) => setProp(e.target.value)}><option value="">{t('od.allProps')}</option>{first.data.properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
      <div className="chips" role="group" aria-label={t('od.done')}>{PERIODS.map((k) => <Chip key={k} active={period === k} onClick={() => pick(k)}>{t(`od.p.${k}` as Key)}</Chip>)}</div>
      {period === 'custom' && custom && (
        <div className="grid2">
          <label>{t('od.from')}<input type="date" value={custom.from} max={custom.to} onChange={(e) => e.target.value && setCustom({ ...custom, from: e.target.value })} dir="ltr" /></label>
          <label>{t('od.to')}<input type="date" value={custom.to} min={custom.from} max={bd} onChange={(e) => e.target.value && setCustom({ ...custom, to: e.target.value })} dir="ltr" /></label>
        </div>)}
      <p className="muted small" dir="ltr">{r.from === r.to ? r.from : `${r.from} → ${r.to}`}</p>

      {!x ? (dash.error ? <ErrorLine code={dash.error.code} detail={dash.error.message} /> : <Spinner />) : (<>
        <h3>{t('od.done')}</h3>
        {x.done.closedDays > 0 ? (<>
          <div className="grid2">
            <Tile label={t('au.occupancy')} value={`${x.done.occupancyPct}%`} sub={`${x.done.roomsSold}/${x.done.roomsAvailable}`} />
            <Tile label={t('au.roomRevenue')} value={money(x.done.roomRevenue)} />
            <Tile label={t('au.adr')} value={money(x.done.adr)} />
            <Tile label={t('au.revpar')} value={money(x.done.revPar)} />
          </div>
          <p className="muted small">{t('od.closedDays', { n: x.done.closedDays })}</p></>)
          : <p className="muted small">{t('od.noClosed')}</p>}
        <div className="card stack small">
          <Line label={t('od.bookingsMade')}>{t('od.bookingsLine', { n: x.done.bookingsMade, nights: x.done.roomNightsBooked, value: money(x.done.bookedValue) })}</Line>
          <Line label={t('od.walkIns')}>{t('od.walkInsLine', { n: x.done.walkIns, value: money(x.done.walkInValue) })}</Line>
          <Line label={t('od.cancellations')}>{x.done.cancellations}</Line>
          {x.done.closedDays > 0 && <Line label={t('od.noShows')}>{x.done.noShows}</Line>}
          <Line label={t('od.discounts')}>{money(x.done.discountsGiven)}</Line>
          <Line label={t('od.received')}>{t('od.receivedLine', { n: x.done.paymentsReceived, value: money(x.done.received) })}</Line>
          {!zero(x.done.awaitingVerification) && <Line label={t('od.toVerify')}>{money(x.done.awaitingVerification)}</Line>}
          {!zero(x.done.refunds) && <Line label={t('od.refunds')}>{money(x.done.refunds)}</Line>}
          {x.done.closedDays > 0 && <Line label={t('od.totalRevenue')}>{money(x.done.totalRevenue)}</Line>}
        </div>

        <h3>{t('od.coming')}</h3>
        <div className="tablewrap"><table className="nighttable small">
          <thead><tr><th scope="col" /><th scope="col">{t('od.arrivals')}</th><th scope="col">{t('od.roomNights')}</th><th scope="col">{t('od.occupancy')}</th><th scope="col">{t('od.revenue')}</th><th scope="col">{t('od.adr')}</th></tr></thead>
          <tbody>{x.coming.map((c) => (
            <tr key={c.key}>
              <th scope="row">{t(`od.w.${c.key}` as Key)}<br /><span className="muted" dir="ltr">{c.from}{c.to && addDays(c.to, -1) !== c.from ? ` → ${addDays(c.to, -1)}` : ''}</span></th>
              <td>{c.arrivals}{c.tentative > 0 && <><br /><span className="muted">{t('od.tentative', { n: c.tentative })}</span></>}</td>
              <td>{c.roomNights}</td><td>{c.occupancyPct}%</td><td dir="ltr">{money(c.revenue)}</td><td dir="ltr">{money(c.adr)}</td>
            </tr>))}</tbody>
        </table></div>
        <p className="muted small">{t('od.comingNote')}</p>

        <h3>{t('od.tomorrowList')}</h3>
        {x.tomorrow.length === 0 ? <p className="muted small">{t('od.noneTomorrow')}</p> : (
          <ul className="plain stack small">{x.tomorrow.map((a) => (
            <li key={`${a.reservationId}-${a.roomType}-${a.room ?? ''}`} className="card inner row between">
              <span><Link to={`/reservations/${a.reservationId}`}><strong>{a.guest ?? a.confirmationNo}</strong></Link>{!prop && x.properties.length > 1 ? ` · ${a.property}` : ''}<br />
                <span className="muted">{a.roomType} · {a.room ?? t('od.noRoom')} · {t('od.nights', { n: a.nights })} · {t(`src.${a.source}` as Key) === `src.${a.source}` ? a.source : t(`src.${a.source}` as Key)}</span></span>
              <span>{a.tentative && <span className="st st-neutral">{t('od.tentativeOne')}</span>} {a.atRisk && <span className="error">{t('od.notGuaranteed')}</span>} <span dir="ltr">{money(a.value)}</span></span>
            </li>))}</ul>)}

        {x.team && (<>
          <h3>{t('od.team')}</h3>
          <p className="muted small">{t('od.teamNote')}</p>
          {x.team.map((m) => (
            <div key={m.id} className="card stack small">
              <div className="row between"><strong>{m.name}</strong><span className="muted">{m.roles.join(', ')}</span></div>
              {m.invited && <span className="muted">{t('od.invited')}</span>}
              {m.activity > 0
                ? <p>{DONE.filter((k) => (m.done[k] ?? 0) > 0).map((k) => `${m.done[k]} ${t(`od.d.${k}` as Key)}${k === 'payments' ? ` (${money(m.received)})` : ''}`).join(' · ')}</p>
                : !m.invited && <p className="muted">{t('od.idle')}</p>}
              {m.openItems > 0
                ? <ul className="plain">{OPEN.filter((k) => (m.open[k] ?? 0) > 0).map((k) => <li key={k} className="error">{t(`od.o.${k}` as Key, { n: m.open[k] ?? 0, since: m.drawerOpenSince ?? '' })}</li>)}</ul>
                : !m.invited && <span className="ok small">✓ {t('od.allClear')}</span>}
            </div>))}
        </>)}
      </>)}

      <div className="card stack small"><strong>{prop && shown[0] ? `${t('od.p.today')} · ${shown[0].name}` : t('mg.today')}</strong>
        <div className="row between"><span>{t('au.arrivals')}</span><strong>{shown.reduce((a, p) => a + p.today.arrivals, 0)}</strong></div>
        <div className="row between"><span>{t('au.departures')}</span><strong>{shown.reduce((a, p) => a + p.today.departures, 0)}</strong></div>
        <div className="row between"><span>{t('today.inHouse')}</span><strong>{shown.reduce((a, p) => a + p.today.inHouse, 0)}</strong></div></div>

      <h3>{t('mg.properties')}</h3>
      {shown.map((p) => (
        <div key={p.id} className="card stack small">
          <div className="row between"><strong>{p.name}</strong><span className="muted">{p.businessDate}</span></div>
          {p.closedDays > 0 && <><Bars days={p.trend} />
          <div className="row between"><span>{t('au.occupancy')}</span><strong>{p.period.occupancyPct}%</strong></div>
          <div className="row between"><span>{t('au.roomRevenue')}</span><strong>{money(p.period.roomRevenue)}</strong></div>
          <div className="row between"><span>{t('au.adr')} · {t('au.revpar')}</span><span dir="ltr">{money(p.period.adr)} · {money(p.period.revPar)}</span></div></>}
          <div className="row between"><span>{t('mg.todayNow')}</span><span>{t('mg.todayLine', { a: p.today.arrivals, d: p.today.departures, h: p.today.inHouse })}</span></div>
          <div className="row between"><span>{t('mg.coming')}</span><span>{t('mg.comingLine', { n: p.upcoming.reservations, nights: p.upcoming.roomNights })}</span></div>
          {p.upcoming.atRisk > 0 && <div className="row between"><span className="error">{t('mg.atRisk')}</span><strong className="error">{p.upcoming.atRisk} · {money(p.upcoming.atRiskValue)}</strong></div>}
          {p.revenueProtection.otaConfirmed > 0 && <div className="row between"><span>{t('mg.ota')}</span><span>{t('mg.otaLine', { g: p.revenueProtection.otaGuaranteed, n: p.revenueProtection.otaConfirmed, pct: p.revenueProtection.depositConversionPct })}</span></div>}
          {!zero(p.revenueProtection.otaReceivable) && <div className="row between"><span>{t('mg.otaOwed')}</span><strong>{money(p.revenueProtection.otaReceivable)}</strong></div>}
          {!zero(p.revenueProtection.otaWrittenOff) && <div className="row between"><span>{t('mg.otaLost')}</span><strong className="error">{money(p.revenueProtection.otaWrittenOff)}</strong></div>}
          {!zero(p.revenueProtection.feesNet) && <div className="row between"><span>{t('mg.feesRecovered')}</span><strong>{money(p.revenueProtection.feesNet)}</strong></div>}
          {(p.cash.openSessions > 0 || !zero(p.cash.variance)) && <div className="row between"><span>{t('cash.variance')}</span><strong className={!zero(p.cash.variance) ? 'error' : ''}>{money(p.cash.variance)}</strong></div>}
          {(p.maintenance.active > 0 || p.maintenance.toCheck > 0) && <div className="row between"><span>{t('mg.repairs')}</span><span className={p.maintenance.overdue || p.maintenance.urgent ? 'error' : ''}>{t('mg.repairsLine', { a: p.maintenance.active, o: p.maintenance.overdue, c: p.maintenance.toCheck })}</span></div>}
          {p.issues.open > 0 && <div className="row between"><span>{t('mg.issues')}</span><span>{t('mg.issuesLine', { n: p.issues.open, h: p.issues.oldestHours })}</span></div>}
        </div>))}

      {d.receivables && !zero(d.receivables.totalOpen) && (
        <div className="card stack small"><div className="row between"><strong>{t('ar.receivable')}</strong><strong>{money(d.receivables.totalOpen)}</strong></div>
          {BUCKETS.map((b) => !zero(d.receivables!.buckets[b]) && <div key={b} className="row between"><span className="muted">{t(`ar.b.${b}` as Key)}</span><span dir="ltr">{money(d.receivables!.buckets[b]!)}</span></div>)}</div>)}

      {d.accounts && (d.accounts.nonCompany.accounts > 0 || d.accounts.unassigned.count > 0) && (
        <div className="card stack small"><strong>{t('nav.accounts')}</strong>
          {d.accounts.nonCompany.accounts > 0 && <div className="row between"><span className="error">{t('pa.nonCompany')}</span><strong className="error">{money(d.accounts.nonCompany.in)}</strong></div>}
          {d.accounts.unassigned.count > 0 && <div className="row between"><span>{t('pa.unassigned', { n: d.accounts.unassigned.count })}</span><strong>{money(d.accounts.unassigned.in)}</strong></div>}</div>)}

      <div className="card stack small"><strong>{t('mg.approvals')}</strong>
        {(() => {
          const pay = d.properties.reduce((a, p) => a + p.approvals.paymentsToVerify, 0), sess = d.properties.reduce((a, p) => a + p.approvals.sessionsToReview, 0);
          const rows: Array<[string, number]> = [[t('mg.payVerify'), pay], [t('mg.sessionReview'), sess], [t('mg.arVerify'), d.approvals.companyReceiptsToVerify], [t('mg.taxApprove'), d.approvals.taxRatesAwaitingApproval]];
          return rows.every(([, n]) => n === 0) ? <span className="ok">✓ {t('mg.nothingPending')}</span> : rows.map(([k, n]) => n > 0 && <div key={k} className="row between"><span>{k}</span><strong>{n}</strong></div>);
        })()}</div>

      <h3>{t('mg.bySource')}</h3>
      {d.salesBySource.length === 0 ? <Empty text={t('common.none')} /> : <div className="card stack small">{d.salesBySource.map((s) => <div key={s.source} className="row between"><span>{t(`src.${s.source}` as Key) === `src.${s.source}` ? s.source : t(`src.${s.source}` as Key)}</span><strong>{money(s.amount)}</strong></div>)}</div>}
      {d.salesByCompany.length > 0 && (<><h3>{t('mg.byCompany')}</h3><div className="card stack small">{d.salesByCompany.map((s) => <div key={s.companyId} className="row between"><span>{s.company}</span><strong>{money(s.amount)}</strong></div>)}</div></>)}
      <p className="muted small">{t('bk.exTaxNote')}</p>
    </section>
  );
}
