import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { clock12 } from '../lib/confirmation.js';
import { whatsappNumber } from '../lib/format.js';
import { mapLink } from '../lib/maps.js';
import { GIcon, type GuestIcon } from '../pages/guest/icons.js';
import type { BranchPage, Offer, Offers, Search } from './api.js';
import { addDays, byRoom, callNumbers, nightsBetween, roomChoices, searchProblem } from './flow.js';
import { useWords } from './locale.js';
import { Amount, Note, rich, smallSrcSet, useDates, useTrouble } from './ui.js';
import type { Key } from './words.js';

/** Dates, guests in each room, and whether the guest is a foreign national: what the prices depend on. */
export function SearchForm({ page, home = 'PK', value, busy, onSearch }: { page: Pick<BranchPage, 'booking' | 'rooms'>; home?: string; value: Search; busy: boolean; onSearch: (s: Search) => void }) {
  const { t } = useWords(); const [s, setS] = useState(value); const [problem, setProblem] = useState<Key | null>(null); const b = page.booking; const id = useId();
  const maxAdults = Math.max(1, ...page.rooms.map((r) => r.maxAdults)), maxChildren = Math.max(0, ...page.rooms.map((r) => r.maxChildren));
  const nights = s.departure > s.arrival ? nightsBetween(s.arrival, s.departure) : 0;
  const set = (x: Partial<Search>) => { setProblem(null); setS((o) => { const n = { ...o, ...x }; if (x.arrival && n.departure <= n.arrival) n.departure = addDays(n.arrival, 1); return n; }); };
  const submit = (e: FormEvent) => { e.preventDefault(); const p = searchProblem(s, b.maxNights); if (p) { setProblem(p); return; } onSearch(s); };
  return (
    <section className="bp-card bp-search" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>{t('find')}</h2>
      <form onSubmit={submit} noValidate>
        <div className="bp-dates">
          <label>{t('arrival')}<input type="date" value={s.arrival} min={b.firstDate} max={b.lastDate} required onChange={(e) => set({ arrival: e.target.value })} /></label>
          <label>{t('departure')}<input type="date" value={s.departure} min={addDays(s.arrival || b.firstDate, 1)} max={addDays(b.lastDate, b.maxNights)} required onChange={(e) => set({ departure: e.target.value })} aria-describedby={`${id}-n`} /></label>
          <p id={`${id}-n`} className="bp-nights" aria-live="polite">{nights > 0 && <><GIcon name="moon" size={18} />{t(nights === 1 ? 'nights1' : 'nightsN', { n: nights })}</>}</p>
        </div>
        <fieldset className="bp-guests"><legend>{t('perRoom')}</legend>
          <label>{t('adults')}<select value={s.adults} onChange={(e) => set({ adults: Number(e.target.value) })}>{Array.from({ length: maxAdults }, (_, i) => i + 1).map((n) => <option key={n}>{n}</option>)}</select></label>
          {maxChildren > 0 && <label>{t('children')}<select value={s.children} onChange={(e) => set({ children: Number(e.target.value) })}>{Array.from({ length: maxChildren + 1 }, (_, i) => i).map((n) => <option key={n}>{n}</option>)}</select></label>}
        </fieldset>
        <label className="bp-check"><input type="checkbox" checked={s.abroad} onChange={(e) => set({ abroad: e.target.checked })} aria-describedby={`${id}-a`} /><span>{t(home === 'PK' ? 'abroad' : 'abroadElsewhere')}<small id={`${id}-a`}>{t('abroadHint')}</small></span></label>
        {b.sameDayUntil && s.arrival === b.firstDate && <p className="bp-hint"><GIcon name="clock" size={18} />{t('tonightUntil', { time: clock12(b.sameDayUntil) })}</p>}
        {problem && <Note tone="warn" live="alert">{t(problem, { n: b.maxNights })}</Note>}
        <button className="bp-primary" type="submit" disabled={busy}>{busy ? t('searching') : t('search')}</button>
      </form>
    </section>
  );
}

/** The rooms that can be booked for the search, each with its prices; or why nothing can be, and the hotel's number. */
export function Results({ page, found, busy, onChoose, onChangeSearch }: { page: BranchPage; found: Offers; busy: boolean; onChoose: (o: Offer, rooms: number) => void; onChangeSearch: () => void }) {
  const { t } = useWords(); const trouble = useTrouble(); const rooms = byRoom(found.offers); const id = useId();
  return (
    <section className="bp-results" aria-labelledby={`${id}-h`} aria-busy={busy}>
      <ResultsHead id={`${id}-h`} found={found} count={found.offers.length > 0 ? t(found.offers.length === 1 ? 'resultsCount1' : 'resultsCountN', { n: found.offers.length }) : null} onChangeSearch={onChangeSearch} />
      {found.unavailable && <Note tone="warn" icon="calendarX" live="status"><p>{trouble(found.unavailable.code)}</p><CallButtons page={page} /></Note>}
      {rooms.map((r) => <RoomCard key={r.roomTypeId} page={page} found={found} offers={r.offers} busy={busy} onChoose={onChoose} />)}
    </section>
  );
}

/** The answer's dates, nights and guests, how much was found, and the way back to the search. A new answer takes the guest to it. */
export function ResultsHead({ id, found, count, onChangeSearch }: { id: string; found: Pick<Offers, 'arrival' | 'departure' | 'nights' | 'adults' | 'children'>; count: string | null; onChangeSearch: () => void }) {
  const { t } = useWords(); const d = useDates(); const h = useRef<HTMLHeadingElement>(null);
  useEffect(() => { const el = h.current; if (!el) return; el.focus({ preventScroll: true }); el.scrollIntoView({ block: 'start' }); }, [found]);
  return (
    <div className="bp-results-head">
      <h2 ref={h} id={id} tabIndex={-1}>{t('results', { dates: d.range(found.arrival, found.departure) })}</h2>
      <p className="bp-muted">{t(found.nights === 1 ? 'nights1' : 'nightsN', { n: found.nights })} · {t(found.adults + found.children === 1 ? 'guests1' : 'guestsN', { n: found.adults + found.children })}
        {count && <> · {count}</>}</p>
      <button type="button" className="bp-link" onClick={onChangeSearch}>{t('changeSearch')}</button>
    </div>
  );
}

/** One room type with its prices. On the page of all branches it sits under its hotel's name, a level down. */
export function RoomCard({ page, found, offers, busy, onChoose, level = 3 }: { page: BranchPage; found: Offers; offers: Offer[]; busy: boolean; onChoose: (o: Offer, rooms: number) => void; level?: 3 | 4 }) {
  const { t, locale } = useWords(); const first = offers[0]!; const room = page.rooms.find((x) => x.id === first.roomType.id); const id = useId();
  const photos = (room?.media ?? []).filter((m) => m.kind === 'IMAGE');
  const facts = [room?.beds ? t('beds', { beds: room.beds }) : null, room?.sizeSqm ? t('size', { n: room.sizeSqm }) : null, room ? t('upTo', { n: room.maxGuests }) : null].filter(Boolean);
  return (
    <article className="bp-card bp-room" aria-labelledby={`${id}-h`}>
      {photos.length > 0 && (
        <div className="bp-photos" tabIndex={photos.length > 1 ? 0 : undefined} role={photos.length > 1 ? 'group' : undefined} aria-label={photos.length > 1 ? t('morePhotos', { n: photos.length }) : undefined}>
          {photos.slice(0, 6).map((p, k) => <img key={p.url} src={`${p.url}?w=480`} srcSet={smallSrcSet(p.url)} sizes="(min-width: 760px) 360px, 92vw" loading="lazy" decoding="async"
            alt={p.caption ?? t('photoOf', { name: first.roomType.name }) + (photos.length > 1 ? ` (${k + 1}/${Math.min(photos.length, 6)})` : '')} width={480} height={320} />)}
        </div>)}
      <div className="bp-room-body">
        {level === 3 ? <h3 id={`${id}-h`}>{first.roomType.name}</h3> : <h4 id={`${id}-h`}>{first.roomType.name}</h4>}
        {facts.length > 0 && <p className="bp-muted">{facts.join(' · ')}</p>}
        {room?.description && <p>{room.description}</p>}
        {room && room.amenities.length > 0 && <ul className="bp-chips" aria-label={first.roomType.name}>{room.amenities.slice(0, 8).map((a) => <li key={a.en}>{locale === 'ur' && a.ur ? a.ur : a.en}</li>)}</ul>}
        {offers.map((o) => <OfferCard key={o.priceToken} page={page} found={found} o={o} busy={busy} onChoose={onChoose} />)}
      </div>
    </article>
  );
}

function OfferCard({ page, found, o, busy, onChoose }: { page: BranchPage; found: Offers; o: Offer; busy: boolean; onChoose: (o: Offer, rooms: number) => void }) {
  const { t, locale } = useWords(); const d = useDates(); const [n, setN] = useState(1); const choices = roomChoices(o, page.booking.maxRooms); const id = useId(); const cur = found.currency;
  const nights = t(found.nights === 1 ? 'nights1' : 'nightsN', { n: found.nights }); const meal = `meal.${o.price.meals}` as Key;
  return (
    <div className="bp-offer" role="group" aria-labelledby={`${id}-p`}>
      <div className="bp-offer-top">
        <p id={`${id}-p`}><strong>{o.price.name}</strong><span className="bp-muted">{t(meal) === meal ? o.price.meals : t(meal)}</span></p>
        <p className="bp-price"><strong><Amount a={o.total} cur={cur} /></strong><small>{t('totalFor', { nights })}</small></p>
      </div>
      <ul className="bp-tags">
        {o.fewLeft && <li className="warn">{t(o.roomsLeft === 1 ? 'fewLeft1' : 'fewLeftN', { n: o.roomsLeft })}</li>}
        {o.pay.atHotel && <li>{t('payAtHotel')}</li>}{o.pay.bankTransfer && <li>{t('payTransfer')}</li>}
      </ul>
      {o.deposit && <p className="bp-hint"><GIcon name="wallet" size={18} /><span>{rich(t('advance'), { amount: <Amount a={o.deposit} cur={cur} /> })}</span></p>}
      <details><summary>{t('perNight')}</summary>
        <dl className="bp-sum">{o.perNight.map((x) => <div key={x.date}><dt>{d.day(x.date)}</dt><dd><Amount a={x.amount} cur={cur} /></dd></div>)}
          <div><dt>{t('beforeTax')}</dt><dd><Amount a={o.beforeTax} cur={cur} /></dd></div>
          {o.taxes.map((x) => <div key={x.name}><dt>{t('taxLine', { name: x.name, percent: x.percent })}</dt><dd><Amount a={x.amount} cur={cur} /></dd></div>)}
          <div className="bp-total"><dt>{t('total')}</dt><dd><Amount a={o.total} cur={cur} /></dd></div></dl>
      </details>
      <details><summary>{t('rulesTitle')}</summary><Policy p={o.policy} locale={locale} /></details>
      <div className="bp-choose">
        {choices.length > 1 && <label>{t('rooms')}<select value={n} onChange={(e) => setN(Number(e.target.value))}>{choices.map((k) => <option key={k}>{k}</option>)}</select></label>}
        <button type="button" className="bp-primary" disabled={busy} onClick={() => onChoose(o, n)}>{n > 1 ? t('chooseN', { n }) : t('choose')}</button>
      </div>
    </div>
  );
}

/** The rule in words. The server words it in English only for now: in Urdu it is marked as English, so it is read out as English. */
export function Policy({ p, locale }: { p: { cancellation: string; noShow: string; deposit: string; ur?: { cancellation: string; noShow: string; deposit: string } }; locale: string }) {
  const { t } = useWords();
  if (locale === 'ur' && p.ur) return <div className="bp-policy"><ul><li>{p.ur.cancellation}</li><li>{p.ur.noShow}</li><li>{p.ur.deposit}</li></ul></div>;
  return <div className="bp-policy">{locale === 'ur' && <p className="bp-muted">{t('rulesInEnglish')}</p>}<ul lang="en" dir="ltr"><li>{p.cancellation}</li><li>{p.noShow}</li><li>{p.deposit}</li></ul></div>;
}

/** Call and WhatsApp the branch, where it has them. `both` gives the landline its own button beside the mobile (the page that takes no bookings: ringing is the only way). */
export function CallButtons({ page, both }: { page: { branch: Pick<BranchPage['branch'], 'phone' | 'landline' | 'whatsapp'> }; both?: boolean }) {
  const { t } = useWords(); const b = page.branch; const phones = callNumbers(b, both); const wa = whatsappNumber(b.whatsapp ?? b.phone);
  if (!phones.length && !wa) return null;
  return (
    <p className="bp-calls">
      {phones.map((phone) => <a key={phone} className="bp-button" href={`tel:${phone.replace(/[^\d+]/g, '')}`}><GIcon name="call" size={20} />{t('call')} <bdi dir="ltr">{phone}</bdi></a>)}
      {wa && <a className="bp-button" href={`https://wa.me/${wa}`} target="_blank" rel="noreferrer"><GIcon name="chat" size={20} />{t('whatsapp')}</a>}
    </p>
  );
}

/** The hotel itself: times, where it is, what it has, its rules, and how to reach it. Words first; no map is loaded until the guest asks. */
export function HotelInfo({ page }: { page: BranchPage }) {
  const { t, locale } = useWords(); const b = page.branch; const link = mapLink({ name: b.name, address: b.address, city: b.city, mapsUrl: b.mapsUrl }); const id = useId();
  const fact = (icon: GuestIcon, label: string, value: string) => <li><GIcon name={icon} size={20} /><span><small>{label}</small><strong>{value}</strong></span></li>;
  return (
    <section className="bp-card bp-about" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>{t('about')}</h2>
      <ul className="bp-facts">
        {fact('planeIn', t('checkIn'), t('from', { time: clock12(b.checkInTime) }))}
        {fact('planeOut', t('checkOut'), t('until', { time: clock12(b.checkOutTime) }))}
      </ul>
      {b.address && <p className="bp-where"><GIcon name="pin" size={20} /><span><bdi>{b.address}</bdi>{link && <> · <a href={link} target="_blank" rel="noreferrer">{t('directions')}<span className="bp-sr"> ({t('mapOpens')})</span></a></>}</span></p>}
      {page.features.length > 0 && <><h3>{t('commonAreas')}</h3><ul className="bp-chips">{page.features.map((f) => <li key={f.name}>{locale === 'ur' && f.nameUr ? f.nameUr : f.name}</li>)}</ul></>}
      {(page.rules.list.length > 0 || page.rules.text) && <details><summary>{t('rules')}</summary>{page.rules.list.length > 0 && <ul>{page.rules.list.map((r) => <li key={r}>{r}</li>)}</ul>}{page.rules.text && <p className="bp-pre">{page.rules.text}</p>}</details>}
      {page.policy && <details><summary>{t('rulesTitle')}</summary><Policy p={page.policy} locale={locale} /></details>}
      {page.terms && <details><summary>{t('terms')}</summary><p className="bp-pre">{page.terms}</p></details>}
      <CallButtons page={page} />
    </section>
  );
}
