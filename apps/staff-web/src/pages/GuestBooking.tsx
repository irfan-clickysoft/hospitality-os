import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { policyLines } from '../desk/policy.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { clock12 } from '../lib/confirmation.js';
import { setHomeScreenName } from '../lib/guest-install.js';
import { addDays, isNegative, isZero, money, shortDate, whatsappNumber } from '../lib/format.js';
import { GuestSlipUpload } from '../desk/Documents.js';
import { PreCheckinBlock, type PreState } from './PreCheckin.js';
import { RoomServiceBlock, type RoomServiceState } from './RoomService.js';
import { ProblemsBlock, type ProblemsState } from './Problems.js';

interface Room {
  roomType: { name: string; description: string | null; bedConfig: string | null; sizeSqm: string | null; maxOccupancy: number }; adults: number; children: number; arrival: string; departure: string; status: string;
  policy?: Parameters<typeof policyLines>[1]; roomNumber: string | null; floor: string | null; amenities: Array<{ en: string; ur: string | null; category: string }>; media: Array<{ kind: 'IMAGE' | 'VIDEO'; url: string; caption: string | null }>;
}
interface Amt { amount: string; currency: string }
type Pricing = { billedTo: 'COMPANY'; company: string | null } | {
  billedTo: 'GUEST'; currency: string;
  rooms: Array<{ ratePlan: string | null; mealPlan: string | null; periods: Array<{ from: string; to: string; nights: number; rate: Amt; amount: Amt }>; subtotal: Amt; discount: Amt | null; total: Amt }>;
  roomTotal: Amt; taxes: Array<{ name: string; ratePercent: number; amount: Amt }>; taxTotal: Amt; total: Amt; other: Amt | null; paid: Amt; checking: Amt | null; balance: Amt;
  deposit: { required: Amt; outstanding: Amt | null; received: boolean; dueBy: string | null } | null;
};
interface Req { id: string; kind: string; neededOn: string | null; neededTime: string | null; flightNo: string | null; passengers: number | null; note: string | null; status: string; staffNote: string | null }
interface Stay { callNumber: string | null; whatsapp: string | null; address: string | null; mealTimes: string | null; houseRules: string | null; parking: string | null; goodToKnow: string | null;
  wifi: Array<{ label: string | null; network: string; password: string | null }> | null; wifiAtCheckIn: boolean }
interface Page {
  stay?: Stay; preCheckin?: PreState; roomService?: RoomServiceState | null; problems?: ProblemsState | null; account?: { code: string; business: string } | null;
  property: { name: string; city: string | null; mapsUrl: string | null; checkInTime: string; checkOutTime: string; terms: string | null };
  booking: { confirmationNo: string; status: string; guestName: string; arrival: string | null; departure: string | null; canRequest: boolean; specialRequests: string | null };
  feedback?: { canGive: boolean; given: boolean }; pricing?: Pricing | null; rooms: Room[]; requests: Req[]; payInto?: Array<{ id: string; bankName: string; title: string | null; last4: string | null }>; slips?: Array<{ id: string; status: string; claimed: { amount: string; currency: string } | null; reference: string | null; rejectReason: string | null; submittedAt: string }>;
}
const KINDS = ['AIRPORT_PICKUP', 'AIRPORT_DROP', 'GROUND_FLOOR', 'WHEELCHAIR', 'EARLY_CHECKIN', 'LATE_CHECKOUT', 'EXTRA_BED', 'OTHER'] as const;
type Kind = (typeof KINDS)[number];

/** The guest's own booking page, opened from the link in the WhatsApp message. No sign-in; everything on it belongs to this one booking. */
export function GuestBooking({ token }: { token: string }) {
  const { t, locale, setLocale } = useT();
  const [page, setPage] = useState<Page | null>(null); const [failed, setFailed] = useState(false);
  const load = useCallback(() => { api<Page>('GET', `/v1/guest/booking/${token}`).then(setPage).catch((e) => { if (e instanceof ApiError || e) setFailed(true); }); }, [token]);
  useEffect(load, [load]);
  // "Add to Home Screen" on an iPhone suggests the hotel's name for the icon
  const business = page?.account?.business ?? page?.property.name ?? null;
  useEffect(() => { if (business) setHomeScreenName(business); }, [business]);
  const date = (d: string) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  const [kind, setKind] = useState<Kind | null>(null);

  if (failed) return <main className="gb"><p className="warnbox">{t('gp.notFound')}</p></main>;
  if (!page) return <main className="gb"><p className="muted">{t('common.loading')}</p></main>;
  const { property: p, booking: b } = page;
  const where = p.city ? `${p.name}, ${p.city}` : p.name;
  const cancelled = b.status === 'CANCELLED' || b.status === 'NO_SHOW';
  const nights = b.arrival && b.departure ? Math.round((Date.parse(b.departure) - Date.parse(b.arrival)) / 86_400_000) : 0;
  const guests = page.rooms.reduce((a, r) => a + r.adults + r.children, 0);
  return (
    <main className="gb">
      <header className="gb-head">
        <div><h1>{where}</h1><p className="muted">{t('gp.title')}</p></div>
        <div className="gb-tools noprint">
          <button className="link" onClick={() => setLocale(locale === 'ur' ? 'en' : 'ur')}>{t('nav.language')}</button>
          <button className="primary" onClick={() => window.print()}>{t('gp.download')}</button>
        </div>
      </header>

      <section className="gb-ticket" aria-labelledby="gb-ref">
        <p className={cancelled ? 'warnbox' : 'okbox'}>{cancelled ? t('gp.cancelled') : b.status === 'OPTION' ? t('gp.option') : t('gp.confirmed')}</p>
        <p className="muted small">{t('gp.reference')}</p>
        <p id="gb-ref" className="gb-ref" dir="ltr">{b.confirmationNo}</p>
        <p><strong>{b.guestName}</strong></p>
        <dl className="gb-grid">
          <div><dt>{t('gp.checkIn')}</dt><dd>{b.arrival && date(b.arrival)}<br /><span className="muted" dir="ltr">{t('gp.from')} {clock12(p.checkInTime)}</span></dd></div>
          <div><dt>{t('gp.checkOut')}</dt><dd>{b.departure && date(b.departure)}<br /><span className="muted" dir="ltr">{t('gp.until')} {clock12(p.checkOutTime)}</span></dd></div>
          <div><dt>{t('gp.stay')}</dt><dd>{t('d.nights', { n: nights })} · {t('gp.guests', { n: guests })}</dd></div>
        </dl>
      </section>

      {page.preCheckin && !cancelled && <PreCheckinBlock token={token} pre={page.preCheckin} guestName={b.guestName} onChange={(x) => setPage({ ...page, preCheckin: x })} />}
      {page.stay && !cancelled && <StayBlock s={page.stay} />}
      {page.roomService && !cancelled && <RoomServiceBlock token={token} rs={page.roomService} upcoming={b.status === 'CONFIRMED' || b.status === 'OPTION'} onChange={(x) => setPage((p) => (p ? { ...p, roomService: x } : p))} />}
      {page.problems && !cancelled && <ProblemsBlock token={token} data={page.problems} onChange={(x) => setPage((p) => (p ? { ...p, problems: x } : p))} />}

      {page.rooms.map((r, i) => (
        <section key={i} className="gb-room" aria-label={r.roomType.name}>
          <h2>{r.roomType.name}</h2>
          <p className="gb-roomno">{r.roomNumber ? <>{t('gp.yourRoom')}: <strong dir="ltr">{r.roomNumber}</strong>{r.floor ? ` · ${r.floor}` : ''}</> : <span className="muted">{t('gp.roomLater')}</span>}</p>
          {r.media.length > 0 && <div className="gb-media">{r.media.map((m, k) => m.kind === 'IMAGE' ? <img key={k} src={m.url} alt={m.caption ?? r.roomType.name} loading="lazy" /> : <video key={k} src={m.url} controls preload="metadata" />)}</div>}
          {r.roomType.description && <p>{r.roomType.description}</p>}
          <p className="muted small">{[r.roomType.bedConfig, r.roomType.sizeSqm ? `${r.roomType.sizeSqm} m²` : null, t('gp.sleeps', { n: r.roomType.maxOccupancy })].filter(Boolean).join(' · ')}</p>
          {r.amenities.length > 0 && <ul className="chips" aria-label={t('gp.amenities')}>{r.amenities.map((a) => <li key={a.en} className="chip">{locale === 'ur' && a.ur ? a.ur : a.en}</li>)}</ul>}
        </section>
      ))}

      {page.pricing && <PriceBlock pricing={page.pricing} rooms={page.rooms} />}

      <section className="gb-block" aria-labelledby="gb-dir"><h2 id="gb-dir">{t('gp.directions')}</h2>
        <p>{where}</p>
        {p.mapsUrl ? <a className="button primary" href={p.mapsUrl} target="_blank" rel="noreferrer">{t('gp.openMap')}</a> : <p className="muted small">{t('gp.callForDirections')}</p>}
        {p.mapsUrl && <p className="muted small print-only" dir="ltr">{p.mapsUrl}</p>}
      </section>

      {b.canRequest && (
        <section className="gb-block noprint" aria-labelledby="gb-req"><h2 id="gb-req">{t('gp.services')}</h2>
          <p className="muted small">{t('gp.servicesHint')}</p>
          <div className="gb-kinds">{KINDS.map((k) => <button key={k} className={kind === k ? 'primary' : ''} aria-pressed={kind === k} onClick={() => setKind(kind === k ? null : k)}>{t(`gp.k.${k}` as Key)}</button>)}</div>
          {kind && <RequestForm key={kind} token={token} kind={kind} arrival={b.arrival ?? ''} departure={b.departure ?? ''} onSent={() => { setKind(null); load(); }} />}
        </section>
      )}
      {page.requests.length > 0 && (
        <section className="gb-block" aria-labelledby="gb-mine"><h2 id="gb-mine">{t('gp.yourRequests')}</h2>
          <ul className="plain">{page.requests.map((q) => (
            <li key={q.id} className="gb-reqrow"><strong>{t(`gp.k.${q.kind}` as Key)}</strong>
              {q.neededOn && <span className="muted small"> · {date(q.neededOn)}{q.neededTime ? ` ${clock12(q.neededTime)}` : ''}{q.flightNo ? ` · ${q.flightNo}` : ''}</span>}
              <span className={`st st-${q.status === 'DONE' ? 'ok' : q.status === 'DECLINED' ? 'danger' : 'warn'}`}>{t(`gp.s.${q.status}` as Key)}</span>
              {q.staffNote && <p className="small">{q.staffNote}</p>}</li>))}</ul>
        </section>
      )}

      {b.canRequest && (
        <section className="gb-block noprint" aria-labelledby="gb-slip"><h2 id="gb-slip">{t('doc.guestTitle')}</h2>
          {(page.slips ?? []).length > 0 && <ul className="plain">{page.slips!.map((x) => <li key={x.id} className="gb-reqrow"><strong>{x.claimed ? `${x.claimed.currency} ${x.claimed.amount}` : t('doc.slipSent')}</strong>{x.reference ? <span className="muted small"> · {x.reference}</span> : null}<span className={`st st-${x.status === 'LINKED' ? 'ok' : x.status === 'REJECTED' ? 'danger' : 'warn'}`}>{t(`doc.gs.${x.status}` as Key)}</span>{x.rejectReason && <p className="small">{x.rejectReason}</p>}</li>)}</ul>}
          <GuestSlipUpload token={token} onSent={load} accounts={page.payInto} />
        </section>
      )}

      {page.feedback && (page.feedback.canGive || page.feedback.given) && <FeedbackBlock token={token} given={page.feedback.given} onDone={load} />}

      <section className="gb-block" aria-labelledby="gb-terms"><h2 id="gb-terms">{t('gp.terms')}</h2>
        {page.rooms.some((r) => policyLines(t, r.policy).length > 0) && <ul>{[...new Set(page.rooms.flatMap((r) => policyLines(t, r.policy)))].map((l) => <li key={l}>{l}</li>)}</ul>}
        {p.terms ? <p className="gb-terms">{p.terms}</p> : <p className="muted small">{t('gp.noTerms')}</p>}
      </section>
      {page.account && <p className="center noprint"><a href={`#/my/${page.account.code}`}>{t('ga.allStays', { business: page.account.business })}</a></p>}
      <footer className="muted small gb-foot">{where} · {t('gp.footer')}</footer>
    </main>
  );
}

const neg = (a: Amt): Amt => ({ ...a, amount: a.amount.startsWith('-') ? a.amount.slice(1) : `-${a.amount}` });
/** What the stay costs: each room's rate a night, taxes, the total, what has been paid and what is left to pay. A company booking only says who is billed. */
function PriceBlock({ pricing: pr, rooms }: { pricing: Pricing; rooms: Room[] }) {
  const { t, locale } = useT();
  if (pr.billedTo === 'COMPANY') return (
    <section className="gb-block" aria-labelledby="gb-price"><h2 id="gb-price">{t('gp.price')}</h2>
      <p>{pr.company ? t('gp.billedTo', { company: pr.company }) : t('gp.billedToCompany')}</p>
    </section>);
  const short = (d: string) => shortDate(d, locale);
  const credit = isNegative(pr.balance);
  const due = (iso: string) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  return (
    <section className="gb-block gb-price" aria-labelledby="gb-price"><h2 id="gb-price">{t('gp.price')}</h2>
      <table className="bill"><caption className="sr-only">{t('gp.price')}</caption>
        <tbody>
          {pr.rooms.map((r, i) => (
            <Fragment key={i}>
              <tr><th colSpan={2} scope="colgroup"><strong>{rooms[i]?.roomType.name}</strong>{[r.ratePlan, r.mealPlan ? t(`gp.meal.${r.mealPlan}` as Key) : null].filter(Boolean).map((x) => <span key={x} className="muted small"> · {x}</span>)}</th></tr>
              {r.periods.map((p) => <tr key={p.from}><th scope="row">{short(p.from)} – {short(p.to)}: {t('gp.nightsAt', { n: p.nights, rate: money(p.rate) })}</th><td className="num" dir="ltr">{money(p.amount)}</td></tr>)}
              {r.discount && <tr><th scope="row">{t('gp.discount')}</th><td className="num" dir="ltr">{money(neg(r.discount))}</td></tr>}
            </Fragment>
          ))}
          <tr><th scope="row">{t('gp.roomCharges')}</th><td className="num" dir="ltr">{money(pr.roomTotal)}</td></tr>
          {pr.taxes.map((x) => <tr key={`${x.name}${x.ratePercent}`} className="tax"><th scope="row">{x.name.includes(`${x.ratePercent}%`) ? x.name : `${x.name} ${x.ratePercent}%`}</th><td className="num" dir="ltr">{money(x.amount)}</td></tr>)}
          <tr className="final"><th scope="row"><strong>{pr.taxes.length ? t('gp.totalIncTax') : t('gp.total')}</strong></th><td className="num" dir="ltr"><strong>{money(pr.total)}</strong></td></tr>
          {pr.other && <tr><th scope="row">{t('gp.other')}</th><td className="num" dir="ltr">{money(pr.other)}</td></tr>}
          {!isZero(pr.paid) && <tr><th scope="row">{t('gp.paid')}</th><td className="num" dir="ltr">{money(neg(pr.paid))}</td></tr>}
        </tbody>
        <tfoot><tr className="final"><th scope="row">{credit ? t('gp.credit') : t('gp.balance')}</th><td className="num" dir="ltr">{money(credit ? neg(pr.balance) : pr.balance)}</td></tr></tfoot>
      </table>
      {pr.checking && <p className="small">{t('gp.checking', { amount: money(pr.checking) })}</p>}
      {pr.deposit?.received && <p className="small ok">✓ {t('gp.depositPaid', { amount: money(pr.deposit.required) })}</p>}
      {pr.deposit?.outstanding && <p className="small warnbox">{pr.deposit.dueBy ? t('gp.depositDueBy', { amount: money(pr.deposit.outstanding), when: due(pr.deposit.dueBy) }) : t('gp.depositDue', { amount: money(pr.deposit.outstanding) })}</p>}
      <p className="muted small">{pr.taxes.length ? t('gp.priceNote') : t('gp.priceNoteNoTax')}</p>
    </section>
  );
}

function RequestForm({ token, kind, arrival, departure, onSent }: { token: string; kind: Kind; arrival: string; departure: string; onSent: () => void }) {
  const { t } = useT();
  const transfer = kind === 'AIRPORT_PICKUP' || kind === 'AIRPORT_DROP';
  const [f, setF] = useState({ neededOn: kind === 'AIRPORT_DROP' ? departure : arrival, neededTime: '', flightNo: '', passengers: '2', note: '' });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const need = kind === 'OTHER' && f.note.trim().length < 3;
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      await api('POST', `/v1/guest/booking/${token}/requests`, { kind, ...(transfer ? { neededOn: f.neededOn, neededTime: f.neededTime, ...(f.flightNo.trim() ? { flightNo: f.flightNo.trim() } : {}), passengers: Number(f.passengers) || 1 } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) });
      onSent();
    } catch (e) { setErr(e instanceof ApiError ? e.code : 'ERROR'); } finally { setBusy(false); }
  };
  return (
    <div className="card inner stack">
      <p className="muted small">{t(`gp.h.${kind}` as Key)}</p>
      {transfer && (<div className="grid2">
        <label>{t('gp.date')}<input type="date" value={f.neededOn} min={addDays(arrival, -7)} onChange={(e) => setF({ ...f, neededOn: e.target.value })} dir="ltr" /></label>
        <label>{t('gp.time')}<input type="time" value={f.neededTime} onChange={(e) => setF({ ...f, neededTime: e.target.value })} dir="ltr" /></label>
        <label>{t('gp.flight')}<input value={f.flightNo} maxLength={20} onChange={(e) => setF({ ...f, flightNo: e.target.value.toUpperCase() })} dir="ltr" placeholder="PK 301" /></label>
        <label>{t('gp.passengers')}<input type="number" min={1} max={20} value={f.passengers} onChange={(e) => setF({ ...f, passengers: e.target.value })} dir="ltr" /></label>
      </div>)}
      <label>{kind === 'OTHER' ? t('gp.whatNeed') : t('gp.noteOpt')}<textarea rows={3} maxLength={500} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      {err && <p className="warnbox" role="alert">{t(`err.${err}` as Key) === `err.${err}` ? t('err.generic') : t(`err.${err}` as Key)}</p>}
      <div className="actions"><button className="primary" disabled={busy || need || (transfer && (!f.neededOn || !f.neededTime))} onClick={() => void send()}>{t('gp.send')}</button></div>
    </div>
  );
}

const PARTS = ['cleanliness', 'staff', 'comfort', 'value'] as const;
/** After the stay: how it was, in the guest's own words and a few stars. Asked once. */
function FeedbackBlock({ token, given, onDone }: { token: string; given: boolean; onDone: () => void }) {
  const { t } = useT();
  const [r, setR] = useState<Record<string, number>>({}); const [rec, setRec] = useState<boolean | null>(null); const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const stars = (key: string, label: string) => (
    <fieldset className="gb-stars"><legend>{label}</legend>
      <div className="row">{[1, 2, 3, 4, 5].map((n) => <label key={n} className="check"><input type="radio" name={`fb-${key}`} checked={r[key] === n} onChange={() => setR({ ...r, [key]: n })} /> <span aria-label={t('gp.fb.outOf', { n })}>{n}</span></label>)}</div>
    </fieldset>);
  const send = async () => {
    setBusy(true); setErr(null);
    try { await api('POST', `/v1/guest/booking/${token}/feedback`, { overall: r.overall, ...Object.fromEntries(PARTS.filter((k) => r[k]).map((k) => [k, r[k]])), ...(rec === null ? {} : { wouldRecommend: rec }), ...(comment.trim() ? { comment: comment.trim() } : {}) }); onDone(); }
    catch (e) { setErr(e instanceof ApiError ? e.code : 'ERROR'); } finally { setBusy(false); }
  };
  return (
    <section className="gb-block" aria-labelledby="gb-fb"><h2 id="gb-fb">{t('gp.fb.title')}</h2>
      {given ? <p className="ok" role="status">✓ {t('gp.fb.thanks')}</p> : (<div className="card inner stack">
        <p className="muted small">{t('gp.fb.help')}</p>
        {stars('overall', t('gp.fb.overall'))}
        {PARTS.map((k) => <div key={k}>{stars(k, t(`gp.fb.${k}` as Key))}</div>)}
        <fieldset><legend>{t('gp.fb.recommend')}</legend><div className="row"><label className="check"><input type="radio" name="fb-rec" checked={rec === true} onChange={() => setRec(true)} /> {t('gp.fb.yes')}</label><label className="check"><input type="radio" name="fb-rec" checked={rec === false} onChange={() => setRec(false)} /> {t('gp.fb.no')}</label></div></fieldset>
        <label>{t('gp.fb.comment')}<textarea rows={4} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} /></label>
        {err && <p className="warnbox" role="alert">{t(`err.${err}` as Key) === `err.${err}` ? t('err.generic') : t(`err.${err}` as Key)}</p>}
        <div className="actions"><button className="primary" disabled={busy || !r.overall} onClick={() => void send()}>{t('gp.fb.send')}</button></div>
      </div>)}
    </section>
  );
}

/** What the branch tells its guests: the Wi-Fi (once checked in), how to reach the front desk, meal times, parking, house rules. Shown only where filled in. */
function StayBlock({ s }: { s: Stay }) {
  const { t } = useT();
  const [copied, setCopied] = useState<number | null>(null);
  const copy = async (k: number, v: string) => { try { await navigator.clipboard.writeText(v); setCopied(k); } catch { /* the password is on the screen to type */ } };
  const wa = whatsappNumber(s.whatsapp);
  const texts = ([['mealTimes', s.mealTimes], ['parking', s.parking], ['houseRules', s.houseRules], ['goodToKnow', s.goodToKnow]] as const).filter(([, v]) => !!v);
  if (!s.wifi?.length && !s.wifiAtCheckIn && !s.callNumber && !wa && !texts.length) return null;
  return (
    <section className="gb-block" aria-labelledby="gb-stay"><h2 id="gb-stay">{t('gp.stayInfo')}</h2>
      {s.wifi && s.wifi.length > 0 && (<div className="stack"><h3>{t('gp.wifi')}</h3>
        <ul className="plain">{s.wifi.map((w, k) => (
          <li key={k} className="gb-wifi">{w.label && <span className="muted small">{w.label}</span>}
            <div><span className="muted small">{t('gp.wifiNetwork')}</span> <strong dir="ltr">{w.network}</strong></div>
            <div>{w.password ? <><span className="muted small">{t('gp.wifiPassword')}</span> <strong dir="ltr" className="mono">{w.password}</strong> <button className="link noprint" onClick={() => copy(k, w.password!)}>{copied === k ? t('gp.copied') : t('gp.copy')}</button></> : <span className="muted small">{t('gp.wifiOpen')}</span>}</div>
          </li>))}</ul></div>)}
      {s.wifiAtCheckIn && <p className="muted small">{t('gp.wifiAtCheckIn')}</p>}
      {(s.callNumber || wa) && <div className="actions noprint">
        {s.callNumber && <a className="button" href={`tel:${s.callNumber.replace(/[^0-9+]/g, '')}`}>{t('gp.call')} <span dir="ltr">{s.callNumber}</span></a>}
        {wa && <a className="button" href={`https://wa.me/${wa}`} target="_blank" rel="noreferrer">{t('gp.whatsapp')}</a>}
      </div>}
      {texts.map(([k, v]) => <div key={k}><h3>{t(`gp.${k}` as Key)}</h3><p className="pre-line">{v}</p></div>)}
    </section>
  );
}
