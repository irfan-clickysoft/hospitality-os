import { useEffect, useMemo, useState } from 'react';
import { helpTopicFor } from './Help.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { api } from '../api/client.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import type { ListItem, RackData, RackRoom } from '../desk/types.js';
import { Banner, PHONE, ResStatus, RoomState, StatusBadge, Tabs, useMedia } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { Chip, Empty, ErrorLine, hkNotReady } from '../ui/kit.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { GuestProfile } from './GuestProfile.js';
import { GuestDuplicates } from '../desk/GuestExtras.js';
import { NewGuest } from '../desk/NewGuest.js';
import type { Section } from '../shell/sections.js';
import { bookingLink } from '../lib/booking-link.js';
import { Waiting } from '../ui/Waiting.js';

/** A section is a heading and, where it holds several screens, a row of tabs. The tab and its filters live in the address, so reload and Back come back to the same place. */
export function SectionPage({ section, missing }: { section: Section; missing?: boolean }) {
  const { t } = useT();
  const { can } = useAuth();
  const route = useRoute(); const setQuery = useSetQuery();
  const tabs = (section.tabs ?? []).filter((x) => x.show(can));
  // the reports, and the links in e-mailed copies, name their screen in the path (/reports/center?r=…); a tab picked on the page goes in the query and wins
  const named = route.seg[1]; const wanted = route.query.get('tab') ?? named;
  const pick = (id: string) => setQuery({ tab: id === tabs[0]!.id && !named ? null : id });
  const active = tabs.find((x) => x.id === wanted) ?? tabs[0];
  // on a phone a long row of tabs (Finance has nineteen) hides most of them off the screen: offer them as one list to pick from instead
  const picker = useMedia(PHONE) && tabs.length > 4;
  if (missing) return <Banner level="INFO" title={t('state.notFoundTitle')} action={<Link className="button" to="/today">{t('ws.backToday')}</Link>}>{t('state.notFoundText')}</Banner>;
  if (!section.show(can) || !active) return <Banner level="INFO" title={t('perm.sectionTitle', { name: t(section.label) })} action={<Link className="button" to="/today">{t('ws.backToday')}</Link>}>{t('perm.sectionText')}</Banner>;
  const Page = active.Page;
  return (
    <section aria-labelledby="h-section">
      <div className="page-head"><h1 id="h-section">{t(section.label)}</h1><Link style={{ fontSize: '.9rem' }} to={`/help?topic=${helpTopicFor(section.id, active.id)}`}>{t('help.here')}</Link></div>
      {tabs.length > 1 && (picker
        ? <label className="tabpick"><span>{t('shell.screen')}</span><select value={active.id} onChange={(e) => pick(e.target.value)}>{tabs.map((x) => <option key={x.id} value={x.id}>{t(x.label)}</option>)}</select></label>
        : <Tabs label={t(section.label)} value={active.id} onChange={pick} tabs={tabs.map((x) => ({ id: x.id, label: t(x.label) }))} />)}
      {picker
        ? <div role="region" id={`panel-${active.id}`} aria-label={t(active.label)} className="legacy"><Page key={active.id} /></div>
        : <div role="tabpanel" id={`panel-${active.id}`} aria-labelledby={`tab-${active.id}`} className="legacy"><Page key={active.id} /></div>}
    </section>
  );
}

interface GuestHit { id: string; fullName: string; phone: string | null; email: string | null; vip: boolean; nationality: string | null }
function GuestStays({ id }: { id: string }) {
  const { t, locale } = useT();
  const { property } = useAuth();
  const stays = useLive<{ items: ListItem[] }>(`/v1/properties/${property!.id}/reservations?guestId=${id}&limit=10`, 60_000);
  if (!stays.data) return <Waiting on={stays} rows={2} />;
  if (!stays.data.items.length) return <p className="muted small">{t('guests.noStays')}</p>;
  return <ul className="plain">{stays.data.items.map((i) => (
    <li key={i.lineId}><Link to={bookingLink(i.reservationId, i.lineId)} className="qrow slim"><span className="q-main"><strong>{i.confirmationNo}</strong><span className="muted small">{new Date(`${i.arrival}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })} → {i.departure} · {i.roomType?.code}</span></span><span className="q-badges"><ResStatus status={i.status} /></span><span className="q-next"><Icon name="chevron" size={18} /></span></Link></li>))}</ul>;
}

/** Find a guest by name, phone or email, and see their stays. */
export function Guests() {
  const { t } = useT();
  const route = useRoute(); const setQuery = useSetQuery();
  const q = route.query.get('q') ?? ''; const open = route.query.get('guest'); const adding = route.query.get('new') === '1';
  const { can } = useAuth();
  const [d, setD] = useState(q);
  useEffect(() => { const id = setTimeout(() => setQuery({ q: d.trim() || null }), 300); return () => clearTimeout(id); }, [d, setQuery]);
  const hits = useLive<{ items: GuestHit[] }>(q.length >= 2 ? `/v1/guests/search?q=${encodeURIComponent(q)}` : null, 3_600_000);
  return (
    <section aria-labelledby="h-guests">
      <div className="page-head"><h1 id="h-guests">{t('nav.guests')}</h1>{can('guest.manage') && <button className="primary" aria-haspopup="dialog" onClick={() => setQuery({ new: '1', guest: null })}>{t('nwg.new')}</button>}</div>
      <input type="search" value={d} onChange={(e) => setD(e.target.value)} className="filter wide" placeholder={t('guests.search')} aria-label={t('guests.search')} />
      {q.length < 2 ? <Empty text={t('guests.hint')} /> : !hits.data ? <Waiting on={hits} rows={3} /> : hits.data.items.length === 0 ? <Empty text={t('d.nothing')} /> : (
        <ul className="plain queue" aria-label={t('nav.guests')}>{hits.data.items.map((g) => (
          <li key={g.id}>
            <button className="qrow" aria-haspopup="dialog" onClick={() => setQuery({ guest: g.id })}>
              <span className="q-main"><strong>{g.fullName}{g.vip && <span className="vip"> ★</span>}</strong><span className="muted small" dir="ltr">{[g.phone, g.email, g.nationality].filter(Boolean).join(' · ')}</span></span>
              <span className="q-next"><Icon name="chevron" size={18} /></span>
            </button>
          </li>))}</ul>)}
      {q.length < 2 && <GuestDuplicates onOpen={(id) => setQuery({ guest: id })} />}
      {adding && !open && can('guest.manage') && <NewGuest initial={d.trim()} onOpen={(id) => setQuery({ guest: id, new: null })} onClose={() => setQuery({ new: null })} />}
      {open && <GuestProfile key={open} id={open} stays={<GuestStays id={open} />} onOpen={(id) => setQuery({ guest: id })} onClose={() => setQuery({ guest: null })} />}
    </section>
  );
}

type RoomFilter = 'all' | 'ready' | 'dirty' | 'occupied' | 'blocked';
const roomFilter = (r: RackRoom, f: RoomFilter): boolean => f === 'all' || (f === 'ready' && r.readyToSell) || (f === 'dirty' && hkNotReady(r.hkStatus)) || (f === 'occupied' && r.occupancy === 'OCCUPIED') || (f === 'blocked' && r.blocks.length > 0);

/** The house right now, room by room. A list rather than a grid so it reads the same on a phone. */
export function RoomsLive() {
  const { t } = useT();
  const { property, can } = useAuth();
  const route = useRoute(); const setQuery = useSetQuery();
  const ask = useAction(); const [asked, setAsked] = useState<Record<string, boolean>>({});
  const prioritise = async (roomId: string) => { if (await ask.run(() => api('POST', `/v1/properties/${property!.id}/housekeeping/rooms/${roomId}/prioritise`)) !== undefined) { setAsked((m) => ({ ...m, [roomId]: true })); rack.reload(); } };
  const rack = useLive<RackData>(`/v1/properties/${property!.id}/rack?days=1`, 20_000, `rack1-${property!.id}`);
  const f = (['ready', 'dirty', 'occupied', 'blocked'] as const).find((x) => x === route.query.get('f')) ?? 'all';
  const floors = useMemo(() => {
    const m = new Map<string, RackRoom[]>();
    for (const r of (rack.data?.rooms ?? []).filter((x) => roomFilter(x, f))) { const k = r.floor ?? ''; m.set(k, [...(m.get(k) ?? []), r]); }
    return [...m.entries()].sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }));
  }, [rack.data, f]);
  const s = rack.data?.summary.rooms;
  return (
    <section aria-labelledby="h-rooms">
      <div className="page-head"><h1 id="h-rooms">{t('nav.rooms2')}</h1></div>
      <ErrorLine code={ask.problem?.code} detail={ask.problem?.detail} />
      {rack.offline && <Banner level="ACTION" title={t('state.staleTitle')}>{t('state.staleText')}</Banner>}
      {s && <p className="muted" role="status">{t('rooms.summary', { occupied: s.occupied, clean: s.vacantClean, dirty: s.vacantDirty, out: s.outOfOrder + s.outOfService })}</p>}
      <div className="chips" role="group" aria-label={t('inbox.filter')}>{(['all', 'ready', 'dirty', 'occupied', 'blocked'] as const).map((x) => <Chip key={x} active={f === x} onClick={() => setQuery({ f: x === 'all' ? null : x })}>{t(`rooms.f.${x}` as Key)}</Chip>)}</div>
      {!rack.data ? <Waiting on={rack} rows={5} /> : floors.length === 0 ? <Empty text={t('d.nothing')} /> : floors.map(([floor, rooms]) => (
        <section key={floor} aria-label={floor || t('rm.noFloor')}><h2 className="floor">{floor || t('rm.noFloor')}</h2>
          <ul className="plain queue">{rooms.map((r) => {
            const next = r.stays.find((x) => x.status === 'CONFIRMED'); const stay = r.inHouse ?? r.stays.find((x) => x.status === 'CHECKED_IN') ?? next;      // the guest in the room comes first, even on their last day
            const inner = (<>
              <span className="room-chip" aria-hidden="true">{r.number}</span>
              <span className="q-main"><strong>{t('d.room')} {r.number}</strong><span className="muted small">{stay ? `${stay.guestName} · ${stay.confirmationNo}` : t(`occ.${r.occupancy}` as Key)}</span>{r.inHouse && next && next.lineId !== r.inHouse.lineId && <span className="muted small">{t('rooms.next', { guest: next.guestName, no: next.confirmationNo })}</span>}</span>
              <span className="q-badges"><RoomState hk={r.hkStatus} />{r.blocks.length > 0 && <StatusBadge tone="danger" icon="stop">{t('bl.ROOM_OUT_OF_SERVICE')}</StatusBadge>}{r.arrivingToday && <StatusBadge tone="info" icon="clock">{t('rooms.arriving')}</StatusBadge>}{r.dueOutToday && <StatusBadge tone="neutral" icon="clock">{t('rooms.dueOut')}</StatusBadge>}</span>
            </>);
            const dirty = hkNotReady(r.hkStatus);
            return (
              <li key={r.id} className="rowwrap">
                {stay ? <Link to={bookingLink(stay.reservationId, stay.lineId)} className="qrow">{inner}<span className="q-next"><Icon name="chevron" size={18} /></span></Link> : <div className="qrow static">{inner}</div>}
                {dirty && can('frontdesk.check_in') && (asked[r.id] ? <StatusBadge tone="ok" icon="check">{t('ci.asked')}</StatusBadge> : <button disabled={ask.busy} onClick={() => void prioritise(r.id)}>{t('ci.prioritise')}</button>)}
              </li>);
          })}</ul></section>))}
    </section>
  );
}
