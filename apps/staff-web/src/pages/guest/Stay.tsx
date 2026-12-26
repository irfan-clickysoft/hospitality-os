import { Fragment, useState } from 'react';
import { api, ApiError } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { addDays } from '../../lib/format.js';
import { GIcon, type GuestIcon } from './icons.js';
import { dirOf } from '../../lib/own-words.js';
import { clock, comma, dayMonth, Dialog, errText, Section, Tag, useOwn } from './kit.js';
import type { Page, StayInfo } from './types.js';

const KINDS = ['AIRPORT_PICKUP', 'AIRPORT_DROP', 'EARLY_CHECKIN', 'LATE_CHECKOUT', 'EXTRA_BED', 'GROUND_FLOOR', 'WHEELCHAIR', 'OTHER'] as const;
type Kind = (typeof KINDS)[number];
const KIND_ICON: Record<Kind, GuestIcon> = { AIRPORT_PICKUP: 'planeIn', AIRPORT_DROP: 'planeOut', GROUND_FLOOR: 'stairs', WHEELCHAIR: 'wheelchair', EARLY_CHECKIN: 'sunrise', LATE_CHECKOUT: 'sunset', EXTRA_BED: 'bedPlus', OTHER: 'ask' };

export const hasStayInfo = (s: StayInfo) => !!(s.wifi?.length || s.wifiAtCheckIn || s.mealTimes || s.parking || s.goodToKnow);
/** What the branch tells its guests: the Wi-Fi (once checked in), meal times, parking and anything good to know. Shown only where filled in. */
export function StaySection({ s }: { s: StayInfo }) {
  const { t, locale } = useT(); const own = useOwn(); const [copied, setCopied] = useState<number | null>(null);
  const copy = async (k: number, v: string) => { try { await navigator.clipboard.writeText(v); setCopied(k); } catch { /* the password is on the screen to type */ } };
  const texts = ([['mealTimes', 'meal', s.mealTimes], ['parking', 'parking', s.parking], ['goodToKnow', 'star', s.goodToKnow]] as Array<['mealTimes' | 'parking' | 'goodToKnow', GuestIcon, string | null]>).filter(([, , v]) => !!v);
  return (
    <Section id="bk-stay" icon="bell" title={t('gp.stayInfo')} className="bk-stay">
      {s.wifi && s.wifi.length > 0 && s.wifi.map((w, k) => (
        <div key={k} className="bk-wifi"><span className="bk-ic"><GIcon name="wifi" size={26} /></span>
          <div><small>{t('gp.wifi')}{w.label ? <>{comma(locale)}<bdi>{own(w.label)}</bdi></> : ''}</small><strong dir="ltr">{w.network}</strong></div>
          {w.password ? <div className="bk-pass"><small>{t('gp.wifiPassword')}</small><strong dir="ltr">{w.password}</strong></div> : <div><small>{t('gp.wifiOpen')}</small></div>}
          {w.password && <button type="button" className="noprint" onClick={() => void copy(k, w.password!)}><GIcon name={copied === k ? 'tick' : 'copy'} size={18} />{t(copied === k ? 'gp.copied' : 'gp.copy')}</button>}
        </div>))}
      {s.wifiAtCheckIn && <p className="bk-hint"><GIcon name="wifi" size={20} /><span>{t('gp.wifiAtCheckIn')}</span></p>}
      {texts.length > 0 && <div className="bk-infos">{texts.map(([k, icon, v]) => <div key={k} className={k}><h3><GIcon name={icon} size={20} />{t(`gp.${k}` as Key)}</h3><Told text={own(v!)} /></div>)}</div>}
    </Section>
  );
}

/** One thing a line. "Breakfast: 7:30 to 10:30" stands as a name and its time; other lines are points when there are several. */
function Told({ text }: { text: string }) {
  const rows = text.split('\n').map((x) => x.replace(/^\s*[-–—•*·▪●]\s+/, '').trim()).filter(Boolean); const pairs = rows.map((x) => /^([^:0-9]{2,28}):\s+(.+)$/.exec(x));
  if (rows.length > 1 && pairs.every(Boolean)) return <dl className="bk-times">{pairs.map((m, i) => <div key={i}><dt><bdi>{m![1]}</bdi></dt><dd><bdi>{m![2]}</bdi></dd></div>)}</dl>;
  return rows.length > 1 ? <ul className="bk-list">{rows.map((x, i) => <li key={i} dir={dirOf(x)}>{x}</li>)}</ul> : <p dir={dirOf(rows[0] ?? '')}>{rows[0]}</p>;
}

/** "Late check-out" may break before check-out, never inside it. */
const whole = (x: string) => x.split(' ').map((w, i) => <Fragment key={i}>{i > 0 && ' '}{w.includes('-') ? <span className="bk-nobr">{w}</span> : w}</Fragment>);

/** Only of use before the guest is in the room; the front desk is not reminded of them after that. */
const ARRIVAL = new Set<string>(['AIRPORT_PICKUP', 'EARLY_CHECKIN']);
/** Things the hotel can arrange, each with a picture, and where every request the guest has sent stands. */
export function AskSection({ page, token, reload }: { page: Page; token: string; reload: () => void }) {
  const { t, locale } = useT(); const [kind, setKind] = useState<Kind | null>(null); const mine = page.requests.filter((q) => !q.change); const b = page.booking;
  if (!b.canRequest && !mine.length) return null;
  return (
    <Section id="bk-ask" icon="bell" title={b.canRequest ? t('gp.services') : t('gp.yourRequests')} lead={b.canRequest ? t('gp.servicesHint') : undefined} className="bk-ask" noprint={mine.length === 0}>
      {b.canRequest && <div className="bk-asks noprint">{KINDS.filter((k) => b.status !== 'CHECKED_IN' || !ARRIVAL.has(k)).map((k) => <button key={k} type="button" onClick={() => setKind(k)}><GIcon name={KIND_ICON[k]} size={24} /><span>{whole(t(`gp.k.${k}` as Key))}</span></button>)}</div>}
      {mine.length > 0 && <div>{b.canRequest && <h3>{t('gp.yourRequests')}</h3>}
        <ul className="bk-past">{mine.map((q) => (
          <li key={q.id} className="gb-reqrow"><div className="bk-payhead"><strong className="bk-withicon">{q.kind in KIND_ICON && <GIcon name={KIND_ICON[q.kind as Kind]} size={20} />}{t(`gp.k.${q.kind}` as Key)}</strong><Tag tone={q.status === 'DONE' ? 'ok' : q.status === 'DECLINED' ? 'bad' : 'warn'}>{t(`gp.s.${q.status}` as Key)}</Tag></div>
            {(q.neededOn || q.note) && <small className="muted">{[q.neededOn ? `${dayMonth(q.neededOn, locale)}${q.neededTime ? ` ${clock(q.neededTime, locale)}` : ''}` : null, q.flightNo, q.note].filter(Boolean).join(comma(locale))}</small>}
            {q.staffNote && <p>{q.staffNote}</p>}</li>))}</ul></div>}
      {kind && <Dialog title={t(`gp.k.${kind}` as Key)} onClose={() => setKind(null)}><RequestForm token={token} kind={kind} arrival={b.arrival ?? ''} departure={b.departure ?? ''} onSent={() => { setKind(null); reload(); }} /></Dialog>}
    </Section>
  );
}

function RequestForm({ token, kind, arrival, departure, onSent }: { token: string; kind: Kind; arrival: string; departure: string; onSent: () => void }) {
  const { t } = useT(); const transfer = kind === 'AIRPORT_PICKUP' || kind === 'AIRPORT_DROP';
  const [f, setF] = useState({ neededOn: kind === 'AIRPORT_DROP' ? departure : arrival, neededTime: '', flightNo: '', passengers: '2', note: '' });
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const need = kind === 'OTHER' && f.note.trim().length < 3;
  const send = async () => {
    setBusy(true); setErr(null);
    try {
      await api('POST', `/v1/guest/booking/${token}/requests`, { kind, ...(transfer ? { neededOn: f.neededOn, neededTime: f.neededTime, ...(f.flightNo.trim() ? { flightNo: f.flightNo.trim() } : {}), passengers: Number(f.passengers) || 1 } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) });
      onSent();
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <div className="bk-form">
      <p className="muted">{t(`gp.h.${kind}` as Key)}</p>
      {transfer && (<div className="grid2">
        <label>{t('gp.date')}<input type="date" value={f.neededOn} min={addDays(arrival, -7)} onChange={(e) => setF({ ...f, neededOn: e.target.value })} dir="ltr" /></label>
        <label>{t('gp.time')}<input type="time" value={f.neededTime} onChange={(e) => setF({ ...f, neededTime: e.target.value })} dir="ltr" /></label>
        <label>{t('gp.flight')}<input value={f.flightNo} maxLength={20} onChange={(e) => setF({ ...f, flightNo: e.target.value.toUpperCase() })} dir="ltr" placeholder="PK 301" /></label>
        <label>{t('gp.passengers')}<input type="number" min={1} max={20} value={f.passengers} onChange={(e) => setF({ ...f, passengers: e.target.value })} dir="ltr" /></label>
      </div>)}
      <label>{kind === 'OTHER' ? t('gp.whatNeed') : t('gp.noteOpt')}<textarea rows={3} maxLength={500} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      {err && <p className="warnbox" role="alert">{err}</p>}
      <div className="actions"><button type="button" className="primary" disabled={busy || need || (transfer && (!f.neededOn || !f.neededTime))} onClick={() => void send()}>{t('gp.send')}</button></div>
    </div>
  );
}

const PARTS = ['cleanliness', 'staff', 'comfort', 'value'] as const;
/** After the stay: how it was, in a few stars and the guest's own words. Asked once. */
export function FeedbackSection({ token, given, onDone }: { token: string; given: boolean; onDone: () => void }) {
  const { t } = useT(); const [r, setR] = useState<Record<string, number>>({}); const [rec, setRec] = useState<boolean | null>(null); const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  const stars = (key: string, label: string) => (
    <fieldset key={key} className={`bk-stars${key === 'overall' ? ' big' : ''}`}><legend>{label}</legend>
      <div>{[1, 2, 3, 4, 5].map((n) => <label key={n} className={(r[key] ?? 0) >= n ? 'on' : ''}><input type="radio" name={`fb-${key}`} checked={r[key] === n} onChange={() => setR({ ...r, [key]: n })} aria-label={t('gp.fb.outOf', { n })} /><GIcon name="star" size={key === 'overall' ? 34 : 26} fill={(r[key] ?? 0) >= n} /></label>)}</div>
    </fieldset>);
  const send = async () => {
    setBusy(true); setErr(null);
    try { await api('POST', `/v1/guest/booking/${token}/feedback`, { overall: r.overall, ...Object.fromEntries(PARTS.filter((k) => r[k]).map((k) => [k, r[k]])), ...(rec === null ? {} : { wouldRecommend: rec }), ...(comment.trim() ? { comment: comment.trim() } : {}) }); onDone(); }
    catch (e) { setErr(e instanceof ApiError ? errText(t, e) : t('err.generic')); } finally { setBusy(false); }
  };
  return (
    <Section id="bk-fb" icon="star" title={t('gp.fb.title')} lead={given ? undefined : t('gp.fb.help')} noprint>
      {given ? <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{t('gp.fb.thanks')}</span></p> : (<div className="bk-form">
        {stars('overall', t('gp.fb.overall'))}
        <div className="bk-parts">{PARTS.map((k) => stars(k, t(`gp.fb.${k}` as Key)))}</div>
        <fieldset className="bk-choose row"><legend>{t('gp.fb.recommend')}</legend><label className="check"><input type="radio" name="fb-rec" checked={rec === true} onChange={() => setRec(true)} /> {t('gp.fb.yes')}</label><label className="check"><input type="radio" name="fb-rec" checked={rec === false} onChange={() => setRec(false)} /> {t('gp.fb.no')}</label></fieldset>
        <label>{t('gp.fb.comment')}<textarea rows={4} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} /></label>
        {err && <p className="warnbox" role="alert">{err}</p>}
        <div className="actions"><button type="button" className="primary" disabled={busy || !r.overall} onClick={() => void send()}>{t('gp.fb.send')}</button></div>
      </div>)}
    </Section>
  );
}
