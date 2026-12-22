import { useEffect, useRef, useState } from 'react';
import { policyLines } from '../../desk/policy.js';
import { useT } from '../../i18n/index.js';
import { whatsappNumber } from '../../lib/format.js';
import { canShowMap, mapEmbedUrl, mapLink, type Place } from '../../lib/maps.js';
import { rulesFromText, signed } from '../../lib/house-rules.js';
import { readTerms } from '../../lib/terms.js';
import { HouseRulesView } from '../../ui/HouseRules.js';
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

function Terms({ text }: { text: string }) {
  return <div className="gb-terms">{readTerms(text).map((b, i) => (b.kind === 'heading' ? <h4 key={i}>{b.mark && <span className="gb-mark"><bdi>{b.mark}</bdi></span>}<bdi>{b.text}</bdi></h4>
    : b.kind === 'text' ? <p key={i}><bdi>{b.text}</bdi></p>
    : <ul key={i} className={b.items[0]!.mark === null ? 'bk-list' : 'gb-points'}>{b.items.map((x, k) => <li key={k}>{x.mark !== null && <span className="gb-mark"><bdi>{x.mark}</bdi></span>}<bdi>{x.text}</bdi></li>)}</ul>))}</div>;
}

/** The rules a guest is shown: the hotel's list, or what it wrote as one text before there was a list. */
const rulesOf = (page: Page) => (page.rules.list.length ? page.rules.list : rulesFromText(page.rules.text ?? '')).map(signed);
export const hasRules = (page: Page) => !!page.rules.file || rulesOf(page).length > 0;
const Agreed = ({ page }: { page: Page }) => { const { t, locale } = useT(); const at = page.preCheckin?.sent?.agreedAt; return at ? <p className="bk-note ok"><GIcon name="tick" /><span>{t('gk.accepted', { when: moment(at, locale) })}</span></p> : null; };

/** The house rules as signs, with the hotel's own designed sheet or document where it has one. */
export function RulesSection({ page, token }: { page: Page; token: string }) {
  const { t } = useT(); const list = rulesOf(page); const file = page.rules.file; const url = `/v1/guest/booking/${token}/house-rules`;
  return (
    <Section id="bk-rules" icon="rules" title={t('gp.houseRules')} lead={t('gk.rulesLead', { name: page.property.name })} className="bk-rules">
      <Agreed page={page} />
      {file && !file.pdf && <a className="hr-poster" href={url} target="_blank" rel="noreferrer"><img src={url} alt={t('gk.rulesPicture', { name: page.property.name })} loading="lazy" /></a>}
      {file?.pdf && <a className="bk-doc noprint" href={url} target="_blank" rel="noreferrer"><span className="bk-ic"><GIcon name="doc" /></span><span><strong>{t('gk.openRules')}</strong><small>{t('gk.pdfDoc')}</small></span><span className="bk-go"><GIcon name="external" size={18} /></span></a>}
      {list.length > 0 && (file && !file.pdf ? <details className="hr-words"><summary>{t('gk.rulesInWords', { n: list.length })}</summary><HouseRulesView rules={list} /></details> : <HouseRulesView rules={list} />)}
    </Section>
  );
}

/** What cancelling costs, and the hotel's terms in its own words. */
export function TermsSection({ page }: { page: Page }) {
  const { t } = useT(); const p = page.property; const [all, setAll] = useState(false); const long = (p.terms?.length ?? 0) > 1500;
  const words: typeof t = (k, v) => t((k === 'pol.nights' && v?.n === 1 ? 'gk.pol.night1' : `gk.${k}`) as Key, v);       // the desk's short lines, said in full for a guest
  const policy = [...new Set(page.rooms.flatMap((r) => policyLines(words, r.policy)))];
  return (
    <Section id="bk-terms" icon="doc" title={t('gk.termsTitle')} className="bk-terms">
      {!hasRules(page) && <Agreed page={page} />}
      {policy.length > 0 && <div><h3>{t('gk.policy')}</h3><ul className="bk-list">{policy.map((x) => <li key={x}>{x}</li>)}</ul></div>}
      {p.terms ? <div><h3 id="gb-terms">{t('gp.terms')}</h3><div className={long && !all ? 'bk-fold' : undefined}><Terms text={p.terms} /></div>
        {long && <button type="button" className="noprint bk-unfold" aria-expanded={all} onClick={() => setAll(!all)}>{t(all ? 'gk.termsLess' : 'gk.termsAll')}</button>}</div>
        : policy.length === 0 && <p className="muted small">{t('gp.noTerms')}</p>}
    </Section>
  );
}
