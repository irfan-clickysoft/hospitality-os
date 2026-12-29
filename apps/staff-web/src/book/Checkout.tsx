import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { COUNTRIES } from '../lib/countries.js';
import { GIcon } from '../pages/guest/icons.js';
import type { BranchPage, Guest, Hold, Pay, Search, Summary } from './api.js';
import { announcement, clockText, emailOk, nightsBetween, phoneOk } from './flow.js';
import { useWords } from './locale.js';
import { Policy } from './Search.js';
import { Amount, Note, rich, StepHeading, useDates } from './ui.js';
import type { Key } from './words.js';

/**
 * The time left on the hold, kept in view at the top. It counts from when the server answered, so a phone with the wrong clock still counts right.
 * A screen reader hears it at whole minutes from 5 down, and once under a minute; at the end the page moves on by itself.
 */
export function HoldBar({ secondsLeft, onEnd }: { secondsLeft: number; onEnd: () => void }) {
  const { t } = useWords(); const end = useMemo(() => Date.now() + secondsLeft * 1000, [secondsLeft]); const [left, setLeft] = useState(secondsLeft); const [said, setSaid] = useState('');
  const ended = useRef(onEnd); ended.current = onEnd;
  useEffect(() => {
    const tick = () => {
      const s = Math.max(0, Math.ceil((end - Date.now()) / 1000)); setLeft(s);
      const a = announcement(s); if (a) setSaid(a === 'ending' ? t('heldEnding') : t('heldMinutes', { n: a.minutes }));
      if (s <= 0) ended.current();
    };
    tick(); const id = setInterval(tick, 1000); return () => clearInterval(id);
  }, [end, t]);
  const low = left <= 120;
  return (
    <div className={`bp-holdbar${low ? ' low' : ''}`}>
      <GIcon name="hourglass" size={20} /><span>{rich(t('heldLeft'), { time: <strong dir="ltr">{clockText(left)}</strong> })}</span>
      <span className="bp-sr" aria-live="assertive">{said}</span>
    </div>
  );
}

/** The rooms held, their dates and guests, and the price as chosen. */
export function StayCard({ hold, children }: { hold: Hold; children?: ReactNode }) {
  const { t } = useWords(); const d = useDates(); const first = hold.rooms[0]; const id = useId();
  if (!first) return null;
  const nights = nightsBetween(first.arrival, first.departure); const guests = hold.rooms.reduce((a, r) => a + r.adults + r.children, 0);
  const lines = hold.rooms.reduce<Array<{ key: string; name: string; price: string; meals: string; n: number }>>((a, r) => { const k = `${r.roomType.id}|${r.price.name}`; const x = a.find((y) => y.key === k); if (x) x.n += 1; else a.push({ key: k, name: r.roomType.name, price: r.price.name, meals: r.price.meals, n: 1 }); return a; }, []);
  return (
    <section className="bp-card bp-stay" aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`} className="bp-small-h">{t('yourStay')}</h2>
      <p className="bp-stay-dates"><GIcon name="calendar" size={20} /><span><strong>{d.range(first.arrival, first.departure)}</strong><small>{t(nights === 1 ? 'nights1' : 'nightsN', { n: nights })} · {t(guests === 1 ? 'guests1' : 'guestsN', { n: guests })}</small></span></p>
      <ul className="bp-lines">{lines.map((l) => { const meal = `meal.${l.meals}` as Key; return <li key={l.key}><GIcon name="bed" size={20} /><span><strong>{l.n > 1 ? t('roomsOf', { n: l.n, room: l.name }) : l.name}</strong><small>{l.price} · {t(meal) === meal ? l.meals : t(meal)}</small></span></li>; })}</ul>
      {children}
    </section>
  );
}

const empty = (nationality: string): Guest => ({ fullName: '', phone: '', email: '', nationality, requests: '', arrivalTime: '', offers: false });
type Field = 'fullName' | 'phone' | 'email' | 'nationality';

/** Name, mobile, email and nationality, with requests, arrival time and the separate, unticked offers box. No ID number (B-6). */
export function DetailsForm({ hold, home = 'PK', draft, abroad, busy, serverField, onSend }: { hold: Hold; /** The hotel's own country: a local guest's nationality to begin with. */ home?: string; draft: Guest | null; abroad: boolean; busy: boolean; serverField: Field | null; onSend: (g: Guest) => void }) {
  const { t, locale } = useWords(); const id = useId();
  const [g, setG] = useState<Guest>(() => draft ?? (hold.guest ? { ...hold.guest, requests: hold.guest.requests ?? '', arrivalTime: hold.guest.arrivalTime ?? '' } : empty(abroad ? '' : home)));
  const [bad, setBad] = useState<Partial<Record<Field, Key>>>({}); const form = useRef<HTMLFormElement>(null);
  useEffect(() => { if (serverField) { setBad((b) => ({ ...b, [serverField]: home === 'PK' ? 'badPhone' : 'badPhoneAbroad' })); form.current?.querySelector<HTMLElement>(`[name="${serverField}"]`)?.focus(); } }, [serverField]);
  const names = useMemo(() => { try { return new Intl.DisplayNames([locale], { type: 'region' }); } catch { return null; } }, [locale]);
  const countries = useMemo(() => { const n = (c: string) => names?.of(c) ?? c; const [pk, ...rest] = COUNTRIES; return [pk!, ...rest.sort((a, b) => n(a).localeCompare(n(b), locale))].map((c) => ({ c, name: n(c) })); }, [names, locale]);
  const set = (x: Partial<Guest>) => { setG((o) => ({ ...o, ...x })); setBad((b) => { const n = { ...b }; for (const k of Object.keys(x)) delete n[k as Field]; return n; }); };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const b: Partial<Record<Field, Key>> = {};
    if (g.fullName.trim().length < 2) b.fullName = 'required';
    if (!g.phone.trim()) b.phone = 'required'; else if (!phoneOk(g.phone)) b.phone = home === 'PK' ? 'badPhone' : 'badPhoneAbroad';
    if (!g.email.trim()) b.email = 'required'; else if (!emailOk(g.email)) b.email = 'badEmail';
    if (!g.nationality) b.nationality = 'required';
    setBad(b);
    const first = (['fullName', 'phone', 'email', 'nationality'] as Field[]).find((k) => b[k]);
    if (first) { form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus(); return; }
    onSend({ fullName: g.fullName.trim(), phone: g.phone.trim(), email: g.email.trim(), nationality: g.nationality, offers: g.offers,
      ...(g.requests?.trim() ? { requests: g.requests.trim() } : {}), ...(g.arrivalTime ? { arrivalTime: g.arrivalTime } : {}) });
  };
  const err = (k: Field) => (bad[k] ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-${k}-e` } : {});
  const msg = (k: Field) => bad[k] && <span id={`${id}-${k}-e`} className="bp-err"><GIcon name="info" size={16} />{t(bad[k]!)}</span>;
  return (
    <section className="bp-card" aria-labelledby={`${id}-h`}>
      <StepHeading id={`${id}-h`}>{t('details')}</StepHeading>
      <form ref={form} className="bp-form" onSubmit={submit} noValidate>
        <label>{t('fullName')}<small>{t('fullNameHint')}</small><input name="fullName" value={g.fullName} onChange={(e) => set({ fullName: e.target.value })} autoComplete="name" maxLength={160} required {...err('fullName')} />{msg('fullName')}</label>
        <label>{t('phone')}<small>{t('phoneHint')}</small><input name="phone" type="tel" inputMode="tel" dir="ltr" value={g.phone} onChange={(e) => set({ phone: e.target.value })} autoComplete="tel" maxLength={25} placeholder={home === 'PK' ? '0300 1234567' : ''} required {...err('phone')} />{msg('phone')}</label>
        <label>{t('email')}<small>{t('emailHint')}</small><input name="email" type="email" inputMode="email" dir="ltr" value={g.email} onChange={(e) => set({ email: e.target.value })} autoComplete="email" maxLength={254} required {...err('email')} />{msg('email')}</label>
        <label>{t('nationality')}<select name="nationality" value={g.nationality} onChange={(e) => set({ nationality: e.target.value })} required {...err('nationality')}>
          <option value="">{t('pickNationality')}</option>{countries.map((x) => <option key={x.c} value={x.c}>{x.name}</option>)}</select>{msg('nationality')}</label>
        <label>{t('arrivalTime')}<input type="time" value={g.arrivalTime ?? ''} onChange={(e) => set({ arrivalTime: e.target.value })} /></label>
        <label>{t('requests')}<small>{t('requestsHint')}</small><textarea rows={3} maxLength={1000} value={g.requests ?? ''} onChange={(e) => set({ requests: e.target.value })} /></label>
        <fieldset className="bp-offers"><legend>{t('offersBox')}</legend>
          <label className="bp-check"><input type="checkbox" checked={g.offers} onChange={(e) => set({ offers: e.target.checked })} /><span>{locale === 'ur' ? hold.offersWords.ur : hold.offersWords.en}</span></label></fieldset>
        <p className="bp-hint"><GIcon name="id" size={18} />{t('idLater')}</p>
        <button className="bp-primary" type="submit" disabled={busy}>{busy ? t('checking') : t('next')}</button>
      </form>
    </section>
  );
}

/** The price for this guest, how they will pay, and the button that books. The total sent is the one on the screen. */
export function Review({ page, hold, summary, guest, search, busy, onConfirm, onEdit }: { page: BranchPage; hold: Hold; summary: Summary; guest: Guest; search: Search; busy: boolean; onConfirm: (pay: Pay) => void; onEdit: () => void }) {
  const { t, locale } = useWords(); const d = useDates(); const id = useId(); const cur = summary.currency;
  const ways: Pay[] = [...(summary.pay.atHotel ? ['AT_HOTEL' as const] : []), ...(summary.pay.bankTransfer ? ['TRANSFER' as const] : [])];
  const [pay, setPay] = useState<Pay>(ways[0] ?? 'AT_HOTEL');
  useEffect(() => { if (!ways.includes(pay) && ways[0]) setPay(ways[0]); }, [ways, pay]);
  const otherResidency = (guest.nationality === (page.branch.country ?? 'PK')) === search.abroad;
  const ah = summary.pay.atHotel, bt = summary.pay.bankTransfer;
  return (
    <section className="bp-card" aria-labelledby={`${id}-h`}>
      <StepHeading id={`${id}-h`}>{t('review')}</StepHeading>
      {summary.priceChanged && <Note tone="warn" icon="info" live="status"><p>{t(otherResidency ? 'changedResidency' : 'changed')}</p><p>{rich(t('was'), { amount: <Amount a={summary.priceChanged.heldBeforeTax} cur={cur} /> })}</p></Note>}
      <h3>{t('priceNow')}</h3>
      <dl className="bp-sum">
        {summary.rooms.map((r) => { const h = hold.rooms[r.lineNo - 1]; return <div key={r.lineNo}><dt>{h?.roomType.name ?? ''}<small>{h?.price.name}</small></dt><dd><Amount a={r.total} cur={cur} /></dd></div>; })}
        <div><dt>{t('beforeTax')}</dt><dd><Amount a={summary.beforeTax} cur={cur} /></dd></div>
        <div><dt>{t('tax')}</dt><dd><Amount a={summary.tax} cur={cur} /></dd></div>
        <div className="bp-total"><dt>{t('total')}</dt><dd><Amount a={summary.total} cur={cur} /></dd></div>
      </dl>
      <fieldset className="bp-pay"><legend>{t('howToPay')}</legend>
        {ah && <label className={pay === 'AT_HOTEL' ? 'on' : ''}><input type="radio" name="pay" value="AT_HOTEL" checked={pay === 'AT_HOTEL'} onChange={() => setPay('AT_HOTEL')} />
          <span><strong>{t('payAtHotel')}</strong><small>{ah.advance ? rich(t('atHotelAdvance'), { amount: <Amount a={ah.advance} cur={cur} />, when: ah.payBy ? d.when(ah.payBy) : '' }) : t('atHotelNone')}</small></span></label>}
        {bt && <label className={pay === 'TRANSFER' ? 'on' : ''}><input type="radio" name="pay" value="TRANSFER" checked={pay === 'TRANSFER'} onChange={() => setPay('TRANSFER')} />
          <span><strong>{t('payTransfer')}</strong><small>{bt.amount ? rich(t('transferAdvance'), { amount: <Amount a={bt.amount} cur={cur} />, when: d.when(bt.payBy) }) : t('transferNone')}</small></span></label>}
      </fieldset>
      <div className="bp-guest">
        <p><GIcon name="person" size={20} /><span><strong>{guest.fullName}</strong><small><bdi dir="ltr">{guest.phone}</bdi> · <bdi dir="ltr">{guest.email}</bdi></small></span></p>
        <button type="button" className="bp-link" onClick={onEdit}>{t('editDetails')}</button>
      </div>
      <p className="bp-muted">{t('agree')}</p>
      {(page.rules.list.length > 0 || page.rules.text) && <details><summary>{t('rules')}</summary>{page.rules.list.length > 0 && <ul>{page.rules.list.map((r) => <li key={r}>{r}</li>)}</ul>}{page.rules.text && <p className="bp-pre">{page.rules.text}</p>}</details>}
      {page.policy && <details><summary>{t('rulesTitle')}</summary><Policy p={page.policy} locale={locale} /></details>}
      <button type="button" className="bp-primary bp-big" disabled={busy || !ways.length} onClick={() => onConfirm(pay)}>{busy ? t('confirming') : rich(t('confirm'), { amount: <Amount a={summary.total} cur={cur} /> })}</button>
    </section>
  );
}
