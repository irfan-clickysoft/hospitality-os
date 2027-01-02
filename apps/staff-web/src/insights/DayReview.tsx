import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Spinner } from '../ui/kit.js';
import type { Amount } from '../desk/types.js';
import { SalesCard, type Sales } from './SalesCard.js';
import { PrintButton, Printable } from '../ui/Printable.js';

interface Line { reservationId: string; confirmationNo: string; guest: string; roomType: string; room: string | null; arrival: string; departure: string; source: string; early?: boolean }
interface Day extends Sales {
  date: string; businessDate: string; closed: boolean;
  counts: { arrived: number; left: number; inHouse: number; sellable: number; occupancyPct: number; noShows: number; cancelled: number; booked: number };
  arrived: Line[]; left: Line[]; noShows: Line[];
  cancelled: Array<{ reservationId: string; confirmationNo: string; guest: string; arrival: string; departure: string; rooms: number; ofRooms: number; reason: string | null; penalty: Amount; waived?: Amount }>;
  booked: { bookings: number; rooms: number; nights: number; value: Amount; bySource: Array<{ source: string; bookings: number; value: Amount }> };
}

/** Any day at this branch, as it happened: who arrived and left, who was in house, no-shows, cancellations, new bookings, and the day's sales and money. */
export function DayReview() {
  const { t, locale } = useT(); const { property } = useAuth();
  const bd = property!.businessDate;
  const asked = useRoute().query.get('date'); const setQuery = useSetQuery();                       // the day is in the address, so a link can open a given one
  const date = asked && /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : addDays(bd, -1); const setDate = (x: string) => setQuery({ date: x });
  const d = useLive<Day>(`/v1/properties/${property!.id}/day-review?date=${date}`, 120_000);
  const day = (x: string) => new Intl.DateTimeFormat(intlTag(locale), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${x}T00:00:00Z`));
  const list = (title: string, rows: Line[], extra?: (l: Line) => string | null) => (
    <section className="stack" aria-label={title}><h3>{title} <span className="muted">({rows.length})</span></h3>
      {rows.length === 0 ? <p className="muted small">{t('dy.none')}</p> : <ul className="plain rows">{rows.map((l) => (
        <li key={`${l.reservationId}-${l.room ?? ''}`} className="row between"><Link to={`/reservations/${l.reservationId}`}><strong>{l.guest}</strong> <span className="muted small">{l.confirmationNo}</span></Link>
          <span className="muted small">{[l.room ? `${t('d.room')} ${l.room}` : l.roomType, `${shortDate(l.arrival, locale)} → ${shortDate(l.departure, locale)}`, extra?.(l)].filter(Boolean).join(' · ')}</span></li>))}</ul>}
    </section>);
  const k = d.data?.counts;
  return (
    <Printable title={`${t('dy.title')} · ${date}`}>
    <section className="stack">
      <h2>{t('dy.title')}</h2>
      <div className="row no-print" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'end' }}>
        <button onClick={() => setDate(addDays(date, -1))} aria-label={t('dy.prev')}>‹</button>
        <label>{t('dy.date')}<input type="date" max={bd} value={date} onChange={(e) => e.target.value && setDate(e.target.value)} dir="ltr" /></label>
        <button disabled={date >= bd} onClick={() => setDate(addDays(date, 1))} aria-label={t('dy.next')}>›</button>
        {date !== bd && <button onClick={() => setDate(bd)}>{t('dy.today')}</button>}
        {d.data?.date === date && <PrintButton />}
      </div>
      <p className="muted">{day(date)}{d.data && !d.data.closed ? ` · ${t('dy.open')}` : ''}</p>
      {d.error ? <ErrorLine code={d.error.code} detail={d.error.message} /> : !d.data || d.data.date !== date ? <Spinner /> : (<>
        <div className="kpis" role="group" aria-label={t('dy.summary')}>
          {([['dy.k.arrived', k!.arrived], ['dy.k.left', k!.left], ['dy.k.inHouse', `${k!.inHouse} / ${k!.sellable}`], ['dy.k.occ', `${k!.occupancyPct}%`], ['dy.k.noShows', k!.noShows], ['dy.k.cancelled', k!.cancelled], ['dy.k.booked', k!.booked]] as Array<[Key, string | number]>)
            .map(([key, v]) => <div key={key} className="kpi static"><strong dir="ltr">{v}</strong><span>{t(key)}</span></div>)}
        </div>
        <SalesCard d={d.data} today={date === bd} title={t('dy.money')} />
        <div className="grid2">
          {list(t('dy.arrived'), d.data.arrived)}
          {list(t('dy.left'), d.data.left, (l) => (l.early ? t('dy.early') : null))}
        </div>
        <div className="grid2">
          {list(t('dy.noShows'), d.data.noShows)}
          <section className="stack" aria-label={t('dy.cancelled')}><h3>{t('dy.cancelled')} <span className="muted">({d.data.cancelled.length})</span></h3>
            {d.data.cancelled.length === 0 ? <p className="muted small">{t('dy.none')}</p> : <ul className="plain rows">{d.data.cancelled.map((c) => (
              <li key={c.reservationId} className="row between"><Link to={`/reservations/${c.reservationId}`}><strong>{c.guest}</strong> <span className="muted small">{c.confirmationNo}</span></Link>
                <span className="muted small">{[`${shortDate(c.arrival, locale)} → ${shortDate(c.departure, locale)}`, c.rooms < c.ofRooms ? t('dy.someRooms', { n: c.rooms, of: c.ofRooms }) : null, c.reason, Number(c.penalty.amount) > 0 ? t('dy.penalty', { amount: money(c.penalty) }) : null, c.waived && Number(c.waived.amount) > 0 ? t('dy.penaltyWaived', { amount: money(c.waived) }) : null].filter(Boolean).join(' · ')}</span></li>))}</ul>}
          </section>
        </div>
        <section className="stack" aria-label={t('dy.bookedTitle')}><h3>{t('dy.bookedTitle')}</h3>
          <p>{t('dy.bookedLine', { n: d.data.booked.bookings, rooms: d.data.booked.rooms, nights: d.data.booked.nights, value: money(d.data.booked.value) })}</p>
          {d.data.booked.bySource.length > 0 && <ul className="plain small">{d.data.booked.bySource.map((s) => <li key={s.source} className="row between"><span>{s.source}</span><span dir="ltr">{s.bookings} · {money(s.value)}</span></li>)}</ul>}
        </section>
      </>)}
    </section>
    </Printable>
  );
}
