import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { amenityIcon, GIcon, type GuestIcon } from './icons.js';
import { dayMonth, Section } from './kit.js';
import { Gallery } from './Media.js';
import type { Page, Room } from './types.js';

/** "Room 2" where a booking has several rooms, so the guest can tell them apart; with one room, just its type. */
export function useRoomName(rooms: Room[]) {
  const { t } = useT();
  return (id: string): string => { const i = rooms.findIndex((r) => r.id === id); return i < 0 ? t('gk.aRoom') : rooms.length > 1 ? `${t('gk.roomN', { n: i + 1 })} (${rooms[i]!.roomType.name})` : rooms[i]!.roomType.name; };
}
/** Who sleeps in the room, drawn: one figure a person, up to six. */
function People({ n }: { n: number }) { return <span className="bk-people">{Array.from({ length: Math.min(n, 6) }, (_, i) => <GIcon key={i} name="person" size={20} />)}</span>; }

/** Two rooms the guest would find alike: the same type, and nothing of their own that differs. */
const alike = (a: Room, b: Room) => a.roomType.name === b.roomType.name && a.roomType.bedConfig === b.roomType.bedConfig && Number(a.roomType.sizeSqm) === Number(b.roomType.sizeSqm) && (a.about ?? '') === (b.about ?? '') && a.media.map((m) => m.url).join() === b.media.map((m) => m.url).join();

export function RoomsSection({ page }: { page: Page }) {
  const { t, locale } = useT(); const rooms = page.rooms; const several = rooms.length > 1;
  const same = new Set(rooms.map((r) => `${r.arrival}${r.departure}`)).size === 1;
  return (
    <Section id="bk-rooms" icon="bed" title={several ? t('gk.yourRooms', { n: rooms.length }) : t('gp.yourRoom')} className="bk-rooms">
      {rooms.some((r) => !r.roomNumber && r.status !== 'CHECKED_OUT' && r.status !== 'CANCELLED' && r.status !== 'NO_SHOW') && <p className="gb-roomno bk-hint"><GIcon name="key" size={20} /><span>{t(several ? 'gk.roomsLater' : 'gp.roomLater')}</span></p>}
      {rooms.map((r, i) => {
        const like = rooms.findIndex((x) => alike(x, r)); const again = like < i;
        const p = page.pricing?.billedTo === 'GUEST' ? page.pricing.rooms[i] : null; const meal = p?.mealPlan ? t(`gp.meal.${p.mealPlan}` as Key) : null;
        const facts: Array<[GuestIcon, string, string]> = [];
        if (r.roomType.bedConfig) facts.push(['bed', t('gk.beds'), r.roomType.bedConfig]);
        if (r.roomType.sizeSqm) facts.push(['size', t('gk.size'), t('gk.sqm', { n: Number(r.roomType.sizeSqm) })]);
        if (meal) facts.push(['meal', t('gk.meals'), meal]);
        return (
          <article key={r.id} className={`gb-room bk-room${again ? ' again' : ''}`} aria-label={several ? `${t('gk.roomN', { n: i + 1 })}: ${r.roomType.name}` : r.roomType.name}>
            <Gallery media={r.media} name={r.roomType.name} one={again} />
            <div className="bk-room-body">
              <div className="bk-room-head">
                <h3>{several && <span className="bk-roomn">{t('gk.roomN', { n: i + 1 })}</span>}<span>{r.roomType.name}</span></h3>
                {r.roomNumber ? <p className="bk-keytag"><GIcon name="key" /><span><span className="sr-only">{t('gk.roomNumber')} </span><strong dir="ltr">{r.roomNumber}</strong>{r.floor && <small>{r.floor}</small>}</span></p> : null}
              </div>
              {!same && <p className="bk-hint"><GIcon name="calendar" size={18} /><span>{dayMonth(r.arrival, locale)} – {dayMonth(r.departure, locale)}</span></p>}
              {!again && r.about && <p className="pre-line"><bdi>{r.about}</bdi></p>}
              {!again && r.roomType.description && <p><bdi>{r.roomType.description}</bdi></p>}
              <ul className="bk-facts">
                <li className="wide"><People n={r.roomType.maxOccupancy} /><span><strong>{t('gp.sleeps', { n: r.roomType.maxOccupancy })}</strong><small>{again ? `${t('gk.likeRoom', { n: like + 1 })} ` : ''}{t('gk.bookedFor', { who: [t(r.adults === 1 ? 'gk.adult1' : 'gk.adults', { n: r.adults }), r.children ? t(r.children === 1 ? 'gk.child1' : 'gk.children', { n: r.children }) : null].filter(Boolean).join(', ') })}</small></span></li>
                {!again && facts.map(([icon, label, value]) => <li key={label}><GIcon name={icon} /><span><strong><bdi>{value}</bdi></strong><small>{label}</small></span></li>)}
              </ul>
              {!again && r.amenities.length > 0 && <ul className="bk-amenities" aria-label={t('gp.amenities')}>{r.amenities.map((a) => <li key={a.en}><GIcon name={amenityIcon(a.en)} size={20} />{locale === 'ur' && a.ur ? a.ur : a.en}</li>)}</ul>}
            </div>
          </article>);
      })}
    </Section>
  );
}
