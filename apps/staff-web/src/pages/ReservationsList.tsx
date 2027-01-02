import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { NewBooking, type GuestHit } from '../desk/NewBooking.js';
import { WalkIn } from '../desk/WalkIn.js';
import { useHotelDay } from '../lib/hotel-day.js';
import type { ListItem } from '../desk/types.js';
import { ResStatus, StatusBadge } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { Chip, Empty } from '../ui/kit.js';
import { Link, navigate, useRoute, useSetQuery } from '../shell/router.js';
import { bookingLink } from '../lib/booking-link.js';
import { Waiting } from '../ui/Waiting.js';
import { BulkChange, RecentRuns } from '../desk/BulkChange.js';
import { segName, useSegments } from '../desk/Segments.js';

const SOURCES = ['PHONE', 'WHATSAPP', 'WEBSITE', 'WALK_IN', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'OTHER'] as const;
const MAX_PICK = 100;

const VIEWS = ['upcoming', 'arrivals', 'inhouse', 'departures', 'atrisk', 'cancelled'] as const;
type View = (typeof VIEWS)[number];
const query = (v: View, bd: string): string => ({
  upcoming: `arrivalFrom=${bd}`, arrivals: 'view=arrivals', inhouse: 'view=in-house', departures: 'view=departures', atrisk: `atRisk=true&arrivalFrom=${bd}`, cancelled: 'status=CANCELLED',
} as Record<View, string>)[v];

/** Every booking, found by what staff actually know: a name, a phone number, a confirmation number, or the kind of day it is. The filter lives in the address. */
export function ReservationsList() {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const route = useRoute(); const setQuery = useSetQuery();
  const day = useHotelDay(); const bd = day.businessDate; const base = `/v1/properties/${property!.id}`;
  const view = VIEWS.find((v) => v === route.query.get('view')) ?? 'upcoming';
  const q = route.query.get('q') ?? '';
  const [dlg, setDlg] = useState<'new' | 'walkin' | null>(null);
  const [forGuest, setForGuest] = useState<GuestHit | null>(null);        // from Guests: the booking is for this guest
  useEffect(() => {
    const n = route.query.get('new'); if (n !== '1' && n !== 'walkin') return;
    const id = route.query.get('guest'); const show = (g: GuestHit | null) => { setForGuest(g); setDlg(n === 'walkin' ? 'walkin' : 'new'); };
    setQuery({ new: null, guest: null });
    if (id) api<GuestHit>('GET', `/v1/guests/${encodeURIComponent(id)}`).then(show, () => show(null)); else show(null);
  }, [route.query, setQuery]);
  const searching = q.trim().length >= 2;
  // where the booking came from and its market segment narrow any view (D4 slice 4: the list many bookings are picked from)
  const source = SOURCES.find((x) => x === route.query.get('source')) ?? '';
  const segment = route.query.get('segment') ?? '';
  const segs = useSegments();
  const narrow = `${source ? `&source=${source}` : ''}${segment ? `&segment=${encodeURIComponent(segment)}` : ''}`;
  const list = useLive<{ items: ListItem[]; nextCursor?: string | null }>(`${base}/reservations?${searching ? `q=${encodeURIComponent(q.trim())}` : query(view, bd)}${narrow}&limit=100`, 30_000);
  const key = `${view}|${q.trim()}|${narrow}`;
  const bulk = can('reservation.bulk_change');
  const [picking, setPicking] = useState(false); const [picked, setPicked] = useState<Map<string, ListItem>>(new Map()); const [changing, setChanging] = useState(false); const [runs, setRuns] = useState(0);
  const pick = (i: ListItem, on: boolean) => setPicked((m) => { const n = new Map(m); if (on && n.size < MAX_PICK) n.set(i.lineId, i); else n.delete(i.lineId); return n; });
  const [more, setMore] = useState<{ key: string; items: ListItem[]; cursor: string | null } | null>(null); const [loadingMore, setLoadingMore] = useState(false);
  useEffect(() => { setMore(null); }, [key]);
  const items = [...(list.data?.items ?? []), ...(more?.key === key ? more.items : [])];
  const cursor = more?.key === key ? more.cursor : list.data?.nextCursor ?? null;
  const loadMore = async () => {
    if (!cursor) return; setLoadingMore(true);
    try { const r = await api<{ items: ListItem[]; nextCursor?: string | null }>('GET', `${base}/reservations?${searching ? `q=${encodeURIComponent(q.trim())}` : query(view, bd)}${narrow}&limit=100&cursor=${encodeURIComponent(cursor)}`); setMore({ key, items: [...(more?.key === key ? more.items : []), ...r.items], cursor: r.nextCursor ?? null }); }
    catch { /* the list stays as it was; the button stays so it can be tried again */ }
    finally { setLoadingMore(false); }
  };
  return (
    <section aria-labelledby="h-res">
      <div className="page-head"><h2 id="h-res">{t('nav.bookings')}</h2>
        <div className="head-actions">
          {bulk && <button aria-pressed={picking} onClick={() => { setPicking((p) => !p); setPicked(new Map()); }}>{picking ? t('bu.stopPicking') : t('bu.start')}</button>}
          {can('frontdesk.check_in') && can('reservation.create') && <button onClick={() => setDlg('walkin')}>{t('wi.title')}</button>}
          {can('reservation.create') && <button className="primary" onClick={() => setDlg('new')}>{t('bk.new')}</button>}</div></div>
      <div className="toolbar">
        <div className="chips" role="group" aria-label={t('rl.show')}>{VIEWS.map((v) => <Chip key={v} active={view === v && !searching} onClick={() => setQuery({ view: v === 'upcoming' ? null : v, q: null })}>{t(`rl.v.${v}` as Key)}</Chip>)}</div>
        <input type="search" className="filter" value={q} onChange={(e) => setQuery({ q: e.target.value || null })} placeholder={t('d.searchPlaceholder')} aria-label={t('d.search')} />
        <select className="filter" value={source} aria-label={t('rl.source')} onChange={(e) => setQuery({ source: e.target.value || null })}><option value="">{t('rl.anySource')}</option>{SOURCES.map((x) => <option key={x} value={x}>{t(`src.${x}` as Key)}</option>)}</select>
        <select className="filter" value={segment} aria-label={t('rl.segment')} onChange={(e) => setQuery({ segment: e.target.value || null })}><option value="">{t('rl.anySegment')}</option>{(segs.data?.items ?? []).map((x) => <option key={x.code} value={x.code}>{segName(x, locale)}</option>)}</select>
      </div>
      {picking && <p className="muted small">{t('bu.pickHelp', { max: MAX_PICK })}</p>}
      {picking && items.length > 0 && <label className="check"><input type="checkbox" checked={items.slice(0, MAX_PICK).every((i) => picked.has(i.lineId))}
        onChange={(e) => setPicked(e.target.checked ? new Map(items.slice(0, MAX_PICK).map((i) => [i.lineId, i])) : new Map())} /> {t('bu.pickAll', { n: Math.min(items.length, MAX_PICK) })}</label>}
      <p className="muted small" role="status">{searching ? t('bk.results') : t(`rl.h.${view}` as Key)}{list.data ? ` · ${t('rl.count', { n: items.length })}` : ''}</p>
      {list.offline && <p className="warnbox small">{t('state.staleTitle')}</p>}
      {!list.data ? <Waiting on={list} rows={5} /> : items.length === 0 ? <Empty text={t('d.nothing')} /> : (
        <ul className="plain queue" aria-label={t('nav.bookings')}>{items.map((i) => (
          <li key={i.lineId} style={picking ? { display: 'flex', alignItems: 'center', gap: '.5rem' } : undefined}>
            {picking && <input type="checkbox" checked={picked.has(i.lineId)} disabled={!picked.has(i.lineId) && picked.size >= MAX_PICK} onChange={(e) => pick(i, e.target.checked)} aria-label={t('bu.pickOne', { name: i.guest.fullName, no: i.confirmationNo })} />}
            <Link to={bookingLink(i.reservationId, i.lineId)} className="qrow" style={picking ? { flex: 1 } : undefined}>
              <span className="q-main"><strong>{i.guest.fullName}{i.guest.vip && <span className="vip"> ★</span>}</strong>
                <span className="muted small">{i.confirmationNo} · {i.roomType?.code} · {shortDate(i.arrival, locale)} → {shortDate(i.departure, locale)} · {t('d.nights', { n: i.nights })} · {i.assignedRoom ? `${t('d.room')} ${i.assignedRoom}` : t('d.noRoom')}{i.agent ? ` · ${t('ag.agent')}: ${i.agent.name}` : ''}</span></span>
              <span className="q-badges"><ResStatus status={i.status} />
                {i.atRisk && (i.status === 'OPTION' || i.status === 'CONFIRMED') && <StatusBadge tone="warn" icon="alert">{t('rs.atRiskShort')}</StatusBadge>}
                {i.deposit.paid.amount !== '0.00' && <StatusBadge tone="neutral" icon="card">{t('fo.depositHeld')} {money(i.deposit.paid)}</StatusBadge>}</span>
              <span className="q-next"><Icon name="chevron" size={18} /></span>
            </Link>
          </li>))}</ul>)}
      {picking && picked.size > 0 && (
        <div className="card row between" role="region" aria-label={t('bu.bar')} style={{ position: 'sticky', bottom: 0, zIndex: 5 }}>
          <strong>{t('bu.selected', { n: picked.size })}</strong>
          <span className="row"><button className="primary" onClick={() => setChanging(true)}>{t('bu.change')}</button><button onClick={() => setPicked(new Map())}>{t('bu.clear')}</button></span>
        </div>)}
      {picking && <RecentRuns key={runs} />}
      {changing && <BulkChange items={[...picked.values()]} onDone={() => { list.reload(); setRuns((n) => n + 1); }} onClose={() => { setChanging(false); setPicked(new Map()); list.reload(); }} />}
      {cursor && <p className="center"><button disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? t('common.loading') : t('rl.more')}</button></p>}
      {dlg === 'new' && day.ready && <NewBooking forGuest={forGuest ?? undefined} initial={{ arrival: day.arrivalDate }} businessDate={day.businessDate} today={day.arrivalDate} onClose={() => { setDlg(null); list.reload(); }} onOpenReservation={(id) => { setDlg(null); navigate(`/reservations/${id}`); }} />}
      {dlg === 'walkin' && day.ready && <WalkIn forGuest={forGuest ?? undefined} businessDate={day.businessDate} arrivalDate={day.arrivalDate} onClose={() => { setDlg(null); list.reload(); }} onOpenReservation={(id) => { setDlg(null); navigate(`/reservations/${id}`); }} />}
    </section>
  );
}
