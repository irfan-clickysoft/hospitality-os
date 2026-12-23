import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount, Line, ReservationDetail } from './types.js';

interface Change { previousTotal: Amount; newTotal: Amount; difference: Amount; note: string | null }
const hhmm = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Change a booking that has not arrived: the dates, the number of guests and the expected arrival time. A preview shows what it would cost before anything is saved:
 * the nights that stay keep their price; new nights are priced at the rates in force now. The price of the nights themselves is changed with "Change the price".
 */
export function EditBookingSheet({ r, line, businessDate, onDone, onClose }: { r: ReservationDetail; line: Line; businessDate: string; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction();
  const base = `/v1/properties/${property!.id}/reservations/${r.id}`;
  const [arrival, setArrival] = useState(line.arrival); const [departure, setDeparture] = useState(line.departure);
  const [adults, setAdults] = useState(String(line.adults)); const [children, setChildren] = useState(String(line.children)); const [eta, setEta] = useState(r.expectedArrival ?? '');
  const [reason, setReason] = useState(''); const [keep, setKeep] = useState(false);
  const [pre, setPre] = useState<Change | null>(null); const [preErr, setPreErr] = useState<string | null>(null); const [saved, setSaved] = useState<Change | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const a = Number(adults), c = Number(children);
  const nightsOk = departure > arrival; const guestsOk = Number.isInteger(a) && a >= 1 && Number.isInteger(c) && c >= 0; const etaOk = eta === '' || hhmm.test(eta);
  const body = () => ({ ...(arrival !== line.arrival ? { arrival } : {}), ...(departure !== line.departure ? { departure } : {}), ...(a !== line.adults ? { adults: a } : {}), ...(c !== line.children ? { children: c } : {}), keepRate: keep, version: line.version });
  const bookingChanged = arrival !== line.arrival || departure !== line.departure || a !== line.adults || c !== line.children;
  const etaChanged = (eta || '') !== (r.expectedArrival ?? '');

  // the preview follows the choices (after a short pause, so typing does not ask the server on every key)
  useEffect(() => {
    setPre(null); setPreErr(null);
    if (!bookingChanged || !nightsOk || !guestsOk) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { api<Change>('POST', `${base}/rooms/${line.id}/modify-preview`, { ...body(), reason: 'preview' }).then(setPre).catch((e) => setPreErr(e instanceof ApiError ? e.code : 'generic')); }, 400);
    return () => { if (timer.current) clearTimeout(timer.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [arrival, departure, adults, children, keep]);

  const ready = (bookingChanged || etaChanged) && nightsOk && guestsOk && etaOk && reason.trim().length >= 3 && (!bookingChanged || !!pre) && !busy;
  const save = async () => {
    let out: Change | null = null;
    if (bookingChanged) { const x = await run(() => api<{ change: Change }>('PATCH', `${base}/rooms/${line.id}`, { ...body(), reason: reason.trim() })); if (!x) return; out = x.change; }
    if (etaChanged) { const y = await run(() => api('PATCH', base, { expectedArrival: eta === '' ? null : eta, version: r.version + (bookingChanged ? 1 : 0) })); if (!y && !bookingChanged) return; }
    setSaved(out ?? { previousTotal: line.total, newTotal: line.total, difference: { amount: '0.00', currency: line.total.currency }, note: null }); onDone();
  };
  const diff = (c: Change) => `${Number(c.difference.amount) > 0 ? '+' : ''}${money(c.difference)}`;
  return (
    <Sheet title={t('eb.title')} onClose={onClose}>
      {saved ? (<div className="stack">
        <p className="ok big" role="status">✓ {t('eb.saved')}</p>
        {bookingChanged && <p>{t('eb.newTotal')}: <strong>{money(saved.newTotal)}</strong> <span className="muted small">({diff(saved)})</span></p>}
        {saved.note && <p className="muted small">{saved.note}</p>}
        <p className="muted small">{t('eb.priceHint')}</p>
        <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
      </div>) : (<div className="stack">
        <p className="muted small">{t('eb.help')}</p>
        <p>{line.roomType.name} · {shortDate(line.arrival, locale)} → {shortDate(line.departure, locale)} · {t('d.nights', { n: line.nights })} · <strong>{money(line.total)}</strong></p>
        <div className="grid2">
          <label>{t('eb.arrival')}<input type="date" min={businessDate} value={arrival} onChange={(e) => { setArrival(e.target.value); if (departure <= e.target.value) setDeparture(addDays(e.target.value, 1)); }} dir="ltr" /></label>
          <label>{t('eb.departure')}<input type="date" min={addDays(arrival, 1)} value={departure} onChange={(e) => setDeparture(e.target.value)} dir="ltr" /></label>
        </div>
        <div className="grid2">
          <label>{t('d.adults')}<input inputMode="numeric" value={adults} onChange={(e) => setAdults(e.target.value.replace(/\D/g, ''))} dir="ltr" /></label>
          <label>{t('d.children')}<input inputMode="numeric" value={children} onChange={(e) => setChildren(e.target.value.replace(/\D/g, ''))} dir="ltr" /></label>
        </div>
        <label>{t('eb.eta')}<input type="time" value={eta} onChange={(e) => setEta(e.target.value)} dir="ltr" /></label>
        {!etaOk && <p className="error small">{t('eb.etaBad')}</p>}
        {can('reservation.override_rate') && bookingChanged && <label className="check"><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> {t('eb.keepRate')}</label>}
        {bookingChanged && (pre ? (
          <div className="card inner stack" role="status"><div className="row between"><span>{t('eb.newTotal')}</span><strong className="big">{money(pre.newTotal)}</strong></div>
            <p className="small">{t('snd.was')}: <span dir="ltr">{money(pre.previousTotal)}</span> · {t('snd.change')}: <strong dir="ltr">{diff(pre)}</strong></p>
            {pre.note && <p className="muted small">{pre.note}</p>}<p className="muted small">{t('eb.rateNote')}</p></div>
        ) : preErr === 'APPROVAL_REQUIRED' ? <p className="warnbox" role="alert">{t('eb.needsManager')}</p> : preErr ? <ErrorLine code={preErr} /> : nightsOk && guestsOk ? <p className="muted small" role="status">{t('common.loading')}</p> : null)}
        <label>{t('eb.why')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={t('eb.whyHint')} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ready} onClick={() => void save()}>{t('eb.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
