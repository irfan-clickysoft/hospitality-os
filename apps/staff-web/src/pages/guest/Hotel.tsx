import { useT } from '../../i18n/index.js';
import { amenityIcon, GIcon } from './icons.js';
import { Section } from './kit.js';
import { Gallery } from './Media.js';
import type { Feature, Page } from './types.js';

/** What this branch has beyond the room: its own pictures, then each common area with a picture, and those without one as a list. */
export function HotelSection({ page }: { page: Page }) {
  const { t, locale } = useT(); const name = (f: Feature) => (locale === 'ur' && f.nameUr ? f.nameUr : f.name);
  const seen = page.features.filter((f) => f.media.length > 0), told = page.features.filter((f) => f.media.length === 0);
  const facts = (f: Feature) => (f.capacity || f.hours) && <p className="bk-feat-facts">{f.capacity && <span><GIcon name="person" size={18} />{t(f.capacity === 1 ? 'gk.forOne' : 'gk.forUpTo', { n: f.capacity })}</span>}{f.hours && <span><GIcon name="clock" size={18} /><bdi>{f.hours}</bdi></span>}</p>;
  return (
    <Section id="bk-hotel" icon="hotel" title={t('gk.hotel')} lead={t('gk.hotelLead', { name: page.property.name })} className="bk-hotel">
      {page.property.photos.length > 1 && <div className="bk-hotel-pics"><Gallery media={page.property.photos} name={page.property.name} /></div>}
      {seen.length > 0 && <ul className="bk-feats">{seen.map((f) => (
        <li key={f.id} className="bk-feat"><Gallery media={f.media} name={name(f)} one /><div><h3><GIcon name={amenityIcon(f.name, 'star')} />{name(f)}</h3>{facts(f)}{f.description && <p className="pre-line"><bdi>{f.description}</bdi></p>}</div></li>))}</ul>}
      {told.length > 0 && <ul className="bk-told">{told.map((f) => <li key={f.id}><span className="bk-ic"><GIcon name={amenityIcon(f.name, 'star')} /></span><div><h3>{name(f)}</h3>{facts(f)}{f.description && <p className="pre-line"><bdi>{f.description}</bdi></p>}</div></li>)}</ul>}
    </Section>
  );
}
