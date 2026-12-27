import { useState } from 'react';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { amenityIcon, GIcon, type GuestIcon } from './icons.js';
import { Clamp, comma, dayMonth, Own, Section, useOwn } from './kit.js';
import { Gallery } from './Media.js';
import type { Page, Room } from './types.js';

/** "Room 2" where a booking has several rooms, so the guest can tell them apart; with one room, just its type. */
export function useRoomName(rooms: Room[]) {
  const { t } = useT(); const own = useOwn();
  return (id: string): string => { const i = rooms.findIndex((r) => r.id === id); return i < 0 ? t('gk.aRoom') : rooms.length > 1 ? `${t('gk.roomN', { n: i + 1 })} (${own(rooms[i]!.roomType.name)})` : own(rooms[i]!.roomType.name); };
}

/** Two rooms the guest would find alike: the same type, and nothing of their own that differs. */
const alike = (a: Room, b: Room) => a.roomType.name === b.roomType.name && a.roomType.bedConfig === b.roomType.bedConfig && Number(a.roomType.sizeSqm) === Number(b.roomType.sizeSqm) && (a.about ?? '') === (b.about ?? '') && a.media.map((m) => m.url).join() === b.media.map((m) => m.url).join();

export function RoomsSection({ page }: { page: Page }) {
  const { t, locale } = useT(); const own = useOwn(); const rooms = page.rooms; const several = rooms.length > 1;
  const same = new Set(rooms.map((r) => `${r.arrival}${r.departure}`)).size === 1;
  return (
    <Section id="bk-rooms" icon="bed" title={several ? t('gk.yourRooms', { n: rooms.length }) : t('gp.yourRoom')} className="bk-rooms"
      lead={rooms.some((r) => !r.roomNumber && r.status !== 'CHECKED_OUT' && r.status !== 'CANCELLED' && r.status !== 'NO_SHOW') ? <span className="gb-roomno">{t(several ? 'gk.roomsLater' : 'gp.roomLater')}</span> : undefined}>
      {rooms.map((r, i) => {
        const like = rooms.findIndex((x) => alike(x, r)); const again = like < i; const name = own(r.roomType.name);
        const p = page.pricing?.billedTo === 'GUEST' ? page.pricing.rooms[i] : null; const meal = p?.mealPlan ? t(`gp.meal.${p.mealPlan}` as Key) : null;
        const facts: Array<[GuestIcon, string, string]> = [];
        if (r.roomType.bedConfig) facts.push(['bed', t('gk.beds'), own(r.roomType.bedConfig)]);
        if (r.roomType.sizeSqm) facts.push(['size', t('gk.size'), t('gk.sqm', { n: Number(r.roomType.sizeSqm) })]);
        if (p?.includes?.length) facts.push(['meal', t('pk.includes'), p.includes.join(', ')]); else if (meal) facts.push(['meal', t('gk.meals'), meal]);
        if (p?.excludes?.length) facts.push(['info', t('pk.excludes'), p.excludes.join(', ')]);
        const words = !again && !!(r.about || r.roomType.description);
        return (
          <article key={r.id} className={`gb-room bk-room${again ? ' again' : ''}`} aria-label={several ? `${t('gk.roomN', { n: i + 1 })}: ${name}` : name}>
            <Gallery media={r.media} name={name} one={again} />
            <div className="bk-room-body">
              <div className="bk-room-head">
                <h3>{several && <small>{t('gk.roomN', { n: i + 1 })}</small>}<bdi>{name}</bdi></h3>
                {r.roomNumber ? <p className="bk-keytag"><GIcon name="key" /><span><span className="sr-only">{t('gk.roomNumber')} </span><strong dir="ltr">{r.roomNumber}</strong>{r.floor && <small><bdi>{own(r.floor)}</bdi></small>}</span></p> : null}
              </div>
              {!same && <p className="bk-hint"><GIcon name="calendar" size={18} /><span>{dayMonth(r.arrival, locale)} – {dayMonth(r.departure, locale)}</span></p>}
              <div className={words ? 'bk-room-split' : undefined}>
                {words && <Clamp lines={5}>{r.about && <Own text={r.about} />}{r.roomType.description && <Own text={r.roomType.description} />}</Clamp>}
                <ul className="bk-facts">
                  <li><GIcon name="person" /><span><strong>{t('gp.sleeps', { n: r.roomType.maxOccupancy })}</strong><small>{again ? `${t('gk.likeRoom', { n: like + 1 })} ` : ''}{t('gk.bookedFor', { who: [t(r.adults === 1 ? 'gk.adult1' : 'gk.adults', { n: r.adults }), r.children ? t(r.children === 1 ? 'gk.child1' : 'gk.children', { n: r.children }) : null].filter(Boolean).join(comma(locale)) })}</small></span></li>
                  {!again && facts.map(([icon, label, value]) => <li key={label}><GIcon name={icon} /><span><span className="sr-only">{label}: </span><bdi>{value}</bdi></span></li>)}
                </ul>
              </div>
              {!again && <Amenities items={r.amenities} />}
            </div>
          </article>);
      })}
    </Section>
  );
}

/** What the room has. A long list shows its first rows and a button for the rest; on paper it is whole. */
function Amenities({ items }: { items: Room['amenities'] }) {
  const { t, locale } = useT(); const own = useOwn(); const [all, setAll] = useState(false); const long = items.length > 9;
  if (!items.length) return null;
  return (
    <div><ul className={`bk-amenities${long && !all ? ' cut' : ''}`} aria-label={t('gp.amenities')}>{items.map((a) => <li key={a.en}><GIcon name={amenityIcon(a.en)} size={20} /><bdi>{locale === 'ur' && a.ur ? a.ur : own(a.en)}</bdi></li>)}</ul>
      {long && <button type="button" className="link bk-readmore noprint" aria-expanded={all} onClick={() => setAll(!all)}>{all ? t('hr.less') : t('gk.allAmenities', { n: items.length })}</button>}</div>);
}
