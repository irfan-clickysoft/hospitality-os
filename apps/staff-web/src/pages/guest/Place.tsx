import { useEffect, useRef, useState } from 'react';
import { policyLines } from '../../desk/policy.js';
import { useT } from '../../i18n/index.js';
import { whatsappNumber } from '../../lib/format.js';
import { canShowMap, mapEmbedUrl, mapLink, type Place } from '../../lib/maps.js';
import { readTerms } from '../../lib/terms.js';
import { GIcon, type GuestIcon } from './icons.js';
import { moment, Section } from './kit.js';
import type { Key } from '../../i18n/en.js';
import type { Page } from './types.js';

export const placeOf = (page: Page): Place => ({ name: page.property.name, address: page.stay.address, city: page.property.city, mapsUrl: page.property.mapsUrl });
export const tel = (n: string) => `tel:${n.replace(/[^0-9+]/g, '')}`;
/** Every way to reach the front desk that the branch has filled in. */
export function contacts(page: Page): Array<{ key: 'mobile' | 'landline' | 'whatsapp'; icon: GuestIcon; href: string; text: string }> {
  const s = page.stay; const wa = whatsappNumber(s.whatsapp);
  return [
    ...(s.callNumber ? [{ key: 'mobile' as const, icon: 'call' as const, href: tel(s.callNumber), text: s.callNumber }] : []),
    ...(s.landline ? [{ key: 'landline' as const, icon: 'landline' as const, href: tel(s.landline), text: s.landline }] : []),
    ...(wa ? [{ key: 'whatsapp' as const, icon: 'chat' as const, href: `https://wa.me/${wa}`, text: s.whatsapp! }] : []),
  ];
}

/** The map, loaded only when the guest scrolls near it. A press anywhere on it opens Google Maps, so it never traps a finger that is scrolling past. */
export function HotelMap({ place, link }: { place: Place; link: string | null }) {
  const { t, locale } = useT(); const ref = useRef<HTMLDivElement>(null); const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current; if (!el || near) return undefined;
    if (!('IntersectionObserver' in window)) { setNear(true); return undefined; }
    const o = new IntersectionObserver((x) => { if (x.some((e) => e.isIntersecting)) setNear(true); }, { rootMargin: '300px' }); o.observe(el); return () => o.disconnect();
  }, [near]);
  return (
    <div className="bk-map noprint" ref={ref}><span className="bk-map-pin" aria-hidden="true"><GIcon name="pin" size={34} /></span>
      {near && <iframe src={mapEmbedUrl(place, locale)} title={t('gk.mapOf', { place: place.name })} loading="lazy" referrerPolicy="no-referrer" tabIndex={-1} />}
      {link && <a href={link} target="_blank" rel="noreferrer" aria-label={t('gp.openMap')}><span className="bk-map-open"><GIcon name="external" size={18} />{t('gp.openMap')}</span></a>}
    </div>
  );
}

/** How to find us: the address as the branch wrote it, the map, and every number. */
export function FindUs({ page }: { page: Page }) {
  const { t } = useT(); const place = placeOf(page); const link = mapLink(place); const [copied, setCopied] = useState(false); const p = page.property; const full = [p.name, page.stay.address, p.city && !page.stay.address?.toLowerCase().includes(p.city.toLowerCase()) ? p.city : null].filter(Boolean) as string[];
  const copy = async () => { try { await navigator.clipboard.writeText(full.join(', ')); setCopied(true); } catch { /* the address is on the screen to read out */ } };
  return (
    <Section id="bk-find" icon="pin" title={t('gp.directions')} className="bk-find">
      {canShowMap(place) && <HotelMap place={place} link={link} />}
      <div className="bk-find-body">
        <address>{full.map((x, i) => (i ? <span key={x} className="pre-line"><bdi>{x}</bdi></span> : <strong key={x}><bdi>{x}</bdi></strong>))}</address>
        <div className="actions noprint">
          {link && <a className="button primary" href={link} target="_blank" rel="noreferrer"><GIcon name="pin" size={20} />{t('gk.directions')}</a>}
          {page.stay.address && <button type="button" onClick={() => void copy()}><GIcon name="copy" size={20} />{t(copied ? 'gp.copied' : 'gk.copyAddress')}</button>}
        </div>
        {!link && <p className="muted small">{t('gp.callForDirections')}</p>}
        {contacts(page).length > 0 && <ul className="bk-contacts">{contacts(page).map((c) => <li key={c.key}><a href={c.href} {...(c.key === 'whatsapp' ? { target: '_blank', rel: 'noreferrer' } : {})}><span className="bk-ic"><GIcon name={c.icon} /></span><span><small>{t(`gk.${c.key}` as 'gk.mobile')}</small><strong dir="ltr">{c.text}</strong></span></a></li>)}</ul>}
        {p.mapsUrl && <p className="muted small print-only" dir="ltr">{p.mapsUrl}</p>}
      </div>
    </Section>
  );
}

const lines = (text: string) => text.split(/\r?\n/).map((x) => x.replace(/^\s*(?:[-–•*]|\d{1,2}[.)])\s*/, '').trim()).filter(Boolean);
/** The house rules, as a document and as a list, the hotel's terms, what cancelling costs, and when the guest accepted them. */
function Terms({ text }: { text: string }) {
  return <div className="gb-terms">{readTerms(text).map((b, i) => (b.kind === 'heading' ? <h4 key={i}>{b.mark && <span className="gb-mark"><bdi>{b.mark}</bdi></span>}<bdi>{b.text}</bdi></h4>
    : b.kind === 'text' ? <p key={i}><bdi>{b.text}</bdi></p>
    : <ul key={i} className={b.items[0]!.mark === null ? 'bk-list' : 'gb-points'}>{b.items.map((x, k) => <li key={k}>{x.mark !== null && <span className="gb-mark"><bdi>{x.mark}</bdi></span>}<bdi>{x.text}</bdi></li>)}</ul>))}</div>;
}

export function RulesSection({ page, token }: { page: Page; token: string }) {
  const { t, locale } = useT(); const { rules, property: p } = page;
  const words: typeof t = (k, v) => t((k === 'pol.nights' && v?.n === 1 ? 'gk.pol.night1' : `gk.${k}`) as Key, v);       // the desk's short lines, said in full for a guest
  const policy = [...new Set(page.rooms.flatMap((r) => policyLines(words, r.policy)))]; const agreed = page.preCheckin?.sent?.agreedAt ?? null;
  const list = rules.text ? lines(rules.text) : [];
  return (
    <Section id="bk-rules" icon="rules" title={t('gk.rulesTitle')} className="bk-rules">
      {agreed && <p className="bk-note ok"><GIcon name="tick" /><span>{t('gk.accepted', { when: moment(agreed, locale) })}</span></p>}
      {(list.length > 0 || rules.file) && <div><h3>{t('gp.houseRules')}</h3>
        {rules.file && <a className="bk-doc noprint" href={`/v1/guest/booking/${token}/house-rules`} target="_blank" rel="noreferrer"><span className="bk-ic"><GIcon name="doc" /></span><span><strong>{t('gk.openRules')}</strong><small>{t(rules.file.pdf ? 'gk.pdfDoc' : 'gk.pictureDoc')}</small></span><span className="bk-go"><GIcon name="external" size={18} /></span></a>}
        {list.length > 1 ? <ul className="bk-list">{list.map((x) => <li key={x}><bdi>{x}</bdi></li>)}</ul> : list.length === 1 && <p><bdi>{list[0]}</bdi></p>}</div>}
      {policy.length > 0 && <div><h3>{t('gk.policy')}</h3><ul className="bk-list">{policy.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {(p.terms || (!list.length && !rules.file && !policy.length)) && <div><h3 id="gb-terms">{t('gp.terms')}</h3>{p.terms ? <Terms text={p.terms} /> : <p className="muted small">{t('gp.noTerms')}</p>}</div>}
    </Section>
  );
}
