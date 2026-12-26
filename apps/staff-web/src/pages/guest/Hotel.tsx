import { useT } from '../../i18n/index.js';
import { amenityIcon, GIcon } from './icons.js';
import { Clamp, Own, Section, useOwn } from './kit.js';
import { Gallery } from './Media.js';
import type { Feature, Page } from './types.js';

/** What this branch has beyond the room: its own pictures, then each common area with a picture, and those without one as a list. */
export function HotelSection({ page }: { page: Page }) {
  const { t, locale } = useT(); const own = useOwn(); const name = (f: Feature) => (locale === 'ur' && f.nameUr ? f.nameUr : own(f.name));
  const seen = page.features.filter((f) => f.media.length > 0), told = page.features.filter((f) => f.media.length === 0);
  const facts = (f: Feature) => {
    const cars = amenityIcon(f.name, 'star') === 'parking';                                                   // six at the parking are cars, not people
    return (f.capacity || f.hours) && <p className="bk-feat-facts">{f.capacity && <span><GIcon name={cars ? 'car' : 'person'} size={18} />{t(cars ? (f.capacity === 1 ? 'gk.forCar' : 'gk.forCars') : f.capacity === 1 ? 'gk.forOne' : 'gk.forUpTo', { n: f.capacity })}</span>}{f.hours && <span><GIcon name="clock" size={18} /><bdi>{own(f.hours)}</bdi></span>}</p>;
  };
  return (
    <Section id="bk-hotel" icon="hotel" title={t('gk.hotel')} lead={t('gk.hotelLead', { name: page.property.name })} className="bk-hotel">
      {page.property.photos.length > 1 && <Gallery media={page.property.photos} name={page.property.name} />}
      {seen.length > 0 && <ul className="bk-feats">{seen.map((f) => (
        <li key={f.id} className="bk-feat"><Gallery media={f.media} name={name(f)} one /><div><h3><bdi>{name(f)}</bdi></h3>{facts(f)}{f.description && <Clamp lines={4}><Own text={f.description} /></Clamp>}</div></li>))}</ul>}
      {told.length > 0 && <ul className="bk-told">{told.map((f) => <li key={f.id}><GIcon name={amenityIcon(f.name, 'star')} /><div><h3><bdi>{name(f)}</bdi></h3>{facts(f)}{f.description && <Own text={f.description} className="muted" />}</div></li>)}</ul>}
    </Section>
  );
}
