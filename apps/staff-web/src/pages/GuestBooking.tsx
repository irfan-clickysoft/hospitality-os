import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import '@fontsource-variable/bricolage-grotesque/wght.css';
import '../guest.css';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { brandShades } from '../lib/brand-color.js';
import { clock12 } from '../lib/confirmation.js';
import { isNegative, isZero, nightsBetween } from '../lib/format.js';
import { setHomeScreenName } from '../lib/guest-install.js';
import { mapLink } from '../lib/maps.js';
import { ChangeSection, openChange } from './guest/Changes.js';
import { GIcon, type GuestIcon } from './guest/icons.js';
import { datePart, scrollToId } from './guest/kit.js';
import { HotelSection } from './guest/Hotel.js';
import { srcSet } from './guest/Media.js';
import { M, MoneySummary, PaymentSection, useMoney } from './guest/Payments.js';
import { contacts, FindUs, hasRules, placeOf, RulesSection, TermsSection } from './guest/Place.js';
import { arrivedSince, awaitingGateway, useReturned } from './guest/PayOnline.js';
import { RoomsSection } from './guest/Rooms.js';
import { AskSection, FeedbackSection, hasStayInfo, StaySection } from './guest/Stay.js';
import type { Page } from './guest/types.js';
import { PreCheckinBlock } from './PreCheckin.js';
import { ProblemsBlock } from './Problems.js';
import { RoomServiceBlock } from './RoomService.js';

/** Where the booking is in its life: what the guest needs first is different in each. */
type Stage = 'before' | 'here' | 'after' | 'cancelled';
const stageOf = (s: string): Stage => (s === 'CANCELLED' || s === 'NO_SHOW' ? 'cancelled' : s === 'CHECKED_IN' ? 'here' : s === 'CHECKED_OUT' ? 'after' : 'before');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** The guest's own booking page, opened from the link in the WhatsApp message. No sign-in; everything on it belongs to this one booking. */
export function GuestBooking({ token }: { token: string }) {
  const { t } = useT(); const [page, setPage] = useState<Page | null>(null); const [failed, setFailed] = useState<'gone' | 'expired' | 'offline' | null>(null);
  const load = useCallback(() => {
    api<Page>('GET', `/v1/guest/booking/${token}`).then((p) => { setPage(p); setFailed(null); }).catch((e) => setFailed((f) => f ?? (e instanceof ApiError && e.status === 404 ? 'gone' : e instanceof ApiError && e.status === 410 ? 'expired' : 'offline')));
  }, [token]);
  useEffect(load, [load]);
  // the hotel answers while the guest is elsewhere: look again when they come back, and every half minute while they wait for an answer
  const had = useReturned(token, page);                                                                        // back from paying online: how many payments there were before
  const soon = !!page && awaitingGateway(page) && !arrivedSince(page, had); const waiting = !!page && (soon || page.onlinePayment?.state === 'CHECKING' || !!openChange(page) || !!page.payments?.checking);
  useEffect(() => { const f = () => { if (document.visibilityState === 'visible') load(); }; document.addEventListener('visibilitychange', f); return () => document.removeEventListener('visibilitychange', f); }, [load]);
  useEffect(() => { if (!waiting) return undefined; const id = setInterval(() => { if (document.visibilityState === 'visible') load(); }, soon ? 10_000 : 30_000); return () => clearInterval(id); }, [waiting, soon, load]);
  const business = page?.account?.business ?? page?.property.name ?? null;                                    // "Add to Home Screen" on an iPhone suggests the hotel's name for the icon
  useEffect(() => { if (business) setHomeScreenName(business); }, [business]);
  if (!page) return (
    <main className="bk bk-empty">{failed === 'gone' ? <p className="warnbox">{t('gp.notFound')}</p> : failed === 'expired' ? <p className="warnbox">{t('gp.expired')}</p> : failed ? <><p className="warnbox">{t('gk.offline')}</p><button className="primary" onClick={() => { setFailed(null); load(); }}>{t('gk.tryAgain')}</button></> : <p className="muted" role="status">{t('common.loading')}</p>}</main>);
  return <Booking page={page} token={token} had={had} setPage={setPage} load={load} />;
}

function Booking({ page, token, had, setPage, load }: { page: Page; token: string; had: number | null; setPage: (f: (p: Page | null) => Page | null) => void; load: () => void }) {
  const { t, locale, setLocale } = useT(); const { property: p, booking: b } = page; const stage = stageOf(b.status); const c = brandShades(p.color);
  const where = p.city && !p.name.toLowerCase().includes(p.city.toLowerCase()) ? `${p.name}, ${p.city}` : p.name; const patch = (x: Partial<Page>) => setPage((q) => (q ? { ...q, ...x } : q));
  const photo = [...p.photos, ...page.rooms.flatMap((r) => r.media)].find((m) => m.kind === 'IMAGE'); const live = stage !== 'cancelled'; const pre = page.preCheckin;

  useEffect(() => { if (had !== null) requestAnimationFrame(() => scrollToId('bk-pay')); }, [had]);             // they come back to know whether it worked

  /** Every part of the page once, with the name it has in the section bar. A part with nothing to show is left out of both. */
  const parts: Record<string, { id: string; icon: GuestIcon; label: Key; node: ReactNode } | null> = {
    pre: live && pre && !pre.checkedIn && (pre.canSend || pre.sent) ? { id: 'bk-pre', icon: 'id', label: 'gk.n.pre', node: <PreCheckinBlock token={token} pre={pre} guestName={b.guestName} onChange={(x) => patch({ preCheckin: x })} onReadRules={() => scrollToId(hasRules(page) ? 'bk-rules' : 'bk-terms')} /> } : null,
    stay: live && hasStayInfo(page.stay) ? { id: 'bk-stay', icon: 'wifi', label: 'gk.n.stay', node: <StaySection s={page.stay} /> } : null,
    food: live && page.roomService && (page.roomService.offered || page.roomService.orders.length) ? { id: 'bk-food', icon: 'meal', label: 'gk.n.food', node: <RoomServiceBlock token={token} rs={page.roomService} upcoming={stage === 'before'} onChange={(x) => patch({ roomService: x })} /> } : null,
    help: live && page.problems ? { id: 'bk-help', icon: 'tools', label: 'gk.n.help', node: <ProblemsBlock token={token} data={page.problems} onChange={(x) => patch({ problems: x })} /> } : null,
    rooms: page.rooms.length ? { id: 'bk-rooms', icon: 'bed', label: page.rooms.length > 1 ? 'gk.n.rooms' : 'gk.n.room', node: <RoomsSection page={page} /> } : null,
    hotel: page.features.length || p.photos.length > 1 ? { id: 'bk-hotel', icon: 'hotel', label: 'gk.n.hotel', node: <HotelSection page={page} /> } : null,
    pay: page.pricing || page.payments?.items.length || page.closed || page.onlinePayment ? { id: 'bk-pay', icon: 'wallet', label: 'gk.n.pay', node: <PaymentSection page={page} token={token} had={had} onSent={load} /> } : null,
    change: live && (page.change.blocked !== 'CLOSED' || page.requests.some((q) => q.change)) ? { id: 'bk-change', icon: 'calendar', label: 'gk.n.change', node: <ChangeSection page={page} token={token} reload={load} /> } : page.requests.some((q) => q.change) ? { id: 'bk-change', icon: 'calendar', label: 'gk.n.change', node: <ChangeSection page={page} token={token} reload={load} /> } : null,
    ask: b.canRequest || page.requests.some((q) => !q.change) ? { id: 'bk-ask', icon: 'bell', label: 'gk.n.ask', node: <AskSection page={page} token={token} reload={load} /> } : null,
    find: { id: 'bk-find', icon: 'pin', label: 'gk.n.find', node: <FindUs page={page} /> },
    rules: hasRules(page) ? { id: 'bk-rules', icon: 'rules', label: 'gk.n.rules', node: <RulesSection page={page} token={token} /> } : null,
    terms: { id: 'bk-terms', icon: 'doc', label: 'gk.n.terms', node: <TermsSection page={page} /> },
    fb: page.feedback.canGive || page.feedback.given ? { id: 'bk-fb', icon: 'star', label: 'gk.n.fb', node: <FeedbackSection token={token} given={page.feedback.given} onDone={load} /> } : null,
  };
  const ORDER: Record<Stage, string[]> = {
    before: ['pre', 'rooms', 'hotel', 'pay', 'change', 'ask', 'find', 'stay', 'food', 'help', 'rules', 'terms'], here: ['stay', 'food', 'help', 'ask', 'pay', 'hotel', 'rooms', 'change', 'pre', 'find', 'rules', 'terms'],
    after: ['fb', 'pay', 'rooms', 'hotel', 'ask', 'find', 'stay', 'food', 'help', 'change', 'rules', 'terms'], cancelled: ['pay', 'rooms', 'change', 'find', 'rules', 'terms'],
  };
  const shown = ORDER[stage].map((k) => parts[k]).filter((x): x is NonNullable<typeof x> => !!x);
  const status: [GuestIcon, string, string] = stage === 'cancelled' ? ['calendarX', t('gp.cancelled'), 'bad'] : b.status === 'OPTION' ? ['hourglass', t('gp.option'), 'warn'] : stage === 'here' ? ['key', t('gk.checkedIn'), 'ok'] : stage === 'after' ? ['tick', t('gk.stayOver'), 'ok'] : ['tick', t('gp.confirmed'), 'ok'];
  return (
    <main className="bk" style={{ '--bk': c.solid, '--on-bk': c.onSolid, '--bk-light': c.text, '--bk-dark': c.textDark } as CSSProperties}>
      <header className="bk-top">
        <p className="bk-brand">{p.logoUrl ? <img src={p.logoUrl} alt={page.account?.business ?? p.name} /> : <strong>{page.account?.business ?? p.name}</strong>}</p>
        <div className="noprint"><button type="button" onClick={() => setLocale(locale === 'ur' ? 'en' : 'ur')}><GIcon name="globe" size={20} />{t('nav.language')}</button><button type="button" onClick={() => window.print()} aria-label={t('gp.download')}><GIcon name="print" size={20} /><span className="bk-wide">{t('gp.download')}</span></button></div>
      </header>
      <div className={`bk-hero${photo ? '' : ' plain'}`}>
        {photo && <img src={`${photo.url}?w=1600`} srcSet={srcSet(photo.url)} sizes="(min-width: 1240px) 1200px, 100vw" alt="" fetchPriority="high" />}
        <div><p className={`bk-status ${status[2]}`}><GIcon name={status[0]} size={18} />{status[1]}</p><h1>{where}</h1></div>
      </div>
      <Ticket page={page} stage={stage} />
      <SectionBar items={shown} />
      <div className="bk-cols">
        <aside className="bk-side noprint" aria-label={t('gk.atAGlance')}>
          {page.pricing?.billedTo === 'GUEST' && <MoneySummary page={page}><button type="button" onClick={() => scrollToId('bk-pay')}>{t('gk.seePayments')}</button></MoneySummary>}
          {contacts(page).length > 0 && <div className="bk-sidecard"><h2>{t('gk.frontDesk')}</h2><Contacts page={page} /></div>}
        </aside>
        <div className="bk-main">{shown.map((x) => <div key={x.id} className="bk-slot">{x.node}</div>)}</div>
      </div>
      {page.account && <a className="bk-stays noprint" href={`#/my/${page.account.code}`}><span className="bk-ic"><GIcon name="bag" size={28} /></span><span><strong>{t('ga.allStays', { business: page.account.business })}</strong><small>{t('gk.allStaysHint')}</small></span><span className="bk-go"><GIcon name="right" /></span></a>}
      <footer className="bk-foot">
        <strong>{where}</strong>{page.stay.address && <span className="pre-line"><bdi>{page.stay.address}</bdi></span>}
        {(page.stay.callNumber || page.stay.landline) && <span className="bk-foot-tel">{contacts(page).filter((x) => x.key !== 'whatsapp').map((x) => <a key={x.key} href={x.href}><GIcon name={x.icon} size={18} />{t(`gk.${x.key}` as 'gk.mobile')} <bdi dir="ltr">{x.text}</bdi></a>)}</span>}
        {p.footer && <p className="bk-line">{p.footer}</p>}
        <small>{t('gp.footer')}</small>
      </footer>
    </main>
  );
}

function Contacts({ page }: { page: Page }) {
  const { t } = useT();
  return <ul className="bk-contacts">{contacts(page).map((c) => <li key={c.key}><a href={c.href} {...(c.key === 'whatsapp' ? { target: '_blank', rel: 'noreferrer' } : {})}><span className="bk-ic"><GIcon name={c.icon} /></span><span><small>{t(`gk.${c.key}` as 'gk.mobile')}</small><strong dir="ltr">{c.text}</strong></span></a></li>)}</ul>;
}

/** The booking itself: whose it is, its reference, the two dates with a moon for every night between them, and the things guests reach for most. */
function Ticket({ page, stage }: { page: Page; stage: Stage }) {
  const { t, locale } = useT(); const { booking: b, property: p } = page; const [copied, setCopied] = useState(false); const m = useMoney(page); const now = today();
  const nights = b.arrival && b.departure ? nightsBetween(b.arrival, b.departure) : 0; const guests = page.rooms.reduce((a, r) => a + r.adults + r.children, 0); const link = mapLink(placeOf(page)); const ways = contacts(page); const call = ways.find((x) => x.key !== 'whatsapp'), wa = ways.find((x) => x.key === 'whatsapp');
  const copy = async () => { try { await navigator.clipboard.writeText(b.confirmationNo); setCopied(true); } catch { /* it is on the screen to read out */ } };
  const past = (i: number) => stage === 'after' || (stage === 'here' && !!b.arrival && Date.parse(now) > Date.parse(b.arrival) + i * 86_400_000); const tonight = (i: number) => stage === 'here' && !!b.arrival && Date.parse(now) === Date.parse(b.arrival) + i * 86_400_000;
  const day = (d: string, label: Key, at: string, word: Key) => (
    <div className="bk-day"><span>{t(label)}</span><strong>{datePart(d, locale, { day: 'numeric' })}</strong><span className="bk-month">{datePart(d, locale, { month: 'short' })}<small>{datePart(d, locale, { weekday: 'short' })}</small></span><span className="bk-time">{t(word)} <bdi dir="ltr">{clock12(at)}</bdi></span></div>);
  return (
    <section className="gb-ticket bk-ticket" aria-label={t('gp.title')}>
      <div className="bk-who"><div><small>{t('gk.bookedBy')}</small><strong>{b.guestName}</strong></div>
        <div><small>{t('gp.reference')}</small><span className="bk-refrow"><span id="gb-ref" className="gb-ref" dir="ltr">{b.confirmationNo}</span><button type="button" className="bk-round noprint" onClick={() => void copy()} aria-label={t('gk.copyRef')}><GIcon name={copied ? 'tick' : 'copy'} size={18} /></button></span></div></div>
      {b.arrival && b.departure && <div className="bk-dates">{day(b.arrival, 'gp.checkIn', p.checkInTime, 'gp.from')}
        <div className="bk-nights"><span className="bk-moons" aria-hidden="true">{nights <= 10 ? Array.from({ length: nights }, (_, i) => <i key={i} className={past(i) ? 'past' : tonight(i) ? 'now' : ''}><GIcon name="moon" size={20} fill={past(i) || tonight(i)} /></i>) : <i><GIcon name="moon" size={24} /></i>}</span>
          <strong>{t(nights === 1 ? 'gk.night1' : 'gk.nightsN', { n: nights })}</strong><small>{t(guests === 1 ? 'gk.guest1' : 'gk.guestsN', { n: guests })}{page.rooms.length > 1 && `, ${t('gk.roomsN', { n: page.rooms.length })}`}</small></div>
        {day(b.departure, 'gp.checkOut', p.checkOutTime, 'gp.until')}</div>}
      <div className="bk-quick noprint">
        {link && <a href={link} target="_blank" rel="noreferrer"><span className="bk-ic"><GIcon name="pin" /></span>{t('gk.directions')}</a>}
        {call && <a href={call.href}><span className="bk-ic"><GIcon name="call" /></span>{t('gp.call')}</a>}
        {wa && <a href={wa.href} target="_blank" rel="noreferrer" aria-label={t('gp.whatsapp')}><span className="bk-ic"><GIcon name="chat" /></span>{t('gk.whatsapp')}</a>}
        {(page.change.dates || page.change.stayLonger) && <button type="button" onClick={() => scrollToId('bk-change')}><span className="bk-ic"><GIcon name="calendar" /></span>{t('gk.changeShort')}</button>}
      </div>
      {m && stage !== 'cancelled' && !isZero(m.left) && !isNegative(m.left) && <button type="button" className="bk-balance noprint" onClick={() => scrollToId('bk-pay')}><span>{t('gp.balance')}</span><strong><M a={m.left} /></strong><span className="bk-go"><GIcon name="right" size={20} /></span></button>}
    </section>
  );
}

/** The bar that stays at the top while the guest scrolls: one press to any part, and it shows which part they are in. */
function SectionBar({ items }: { items: Array<{ id: string; icon: GuestIcon; label: Key }> }) {
  const { t } = useT(); const [on, setOn] = useState(items[0]?.id ?? ''); const bar = useRef<HTMLElement>(null); const ids = items.map((x) => x.id).join(' ');
  useEffect(() => {
    if (!('IntersectionObserver' in window)) return undefined;
    const seen = new Set<string>(); const all = ids.split(' ');
    const o = new IntersectionObserver((es) => { for (const e of es) { if (e.isIntersecting) seen.add(e.target.id); else seen.delete(e.target.id); } const first = all.find((id) => seen.has(id)); if (first) setOn(first); }, { rootMargin: '-90px 0px -55% 0px' });
    for (const id of all) { const el = document.getElementById(id); if (el) o.observe(el); } return () => o.disconnect();
  }, [ids]);
  useEffect(() => {                                                                                            // keep the current one in view without moving the page itself
    const el = bar.current?.querySelector<HTMLElement>('[aria-current="true"]'); const b = bar.current; if (!el || !b) return;
    const d = el.getBoundingClientRect(), r = b.getBoundingClientRect(); if (d.left < r.left || d.right > r.right) b.scrollBy({ left: d.left - r.left - (r.width - d.width) / 2, behavior: 'smooth' });
  }, [on]);
  return <nav ref={bar} className="bk-nav noprint" aria-label={t('gk.onThisPage')}>{items.map((x) => <button key={x.id} type="button" aria-current={on === x.id} onClick={() => scrollToId(x.id)}><GIcon name={x.icon} size={20} />{t(x.label)}</button>)}</nav>;
}
