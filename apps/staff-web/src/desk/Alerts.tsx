import { useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useAuth } from '../state.js';
import { Banner, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import type { BookingAlert, ReservationDetail } from './types.js';

type Moment = BookingAlert['moment'];
const CLOSED = ['CHECKED_OUT', 'CANCELLED', 'NO_SHOW'];

/** The alerts still waiting on a booking that pop up at this moment. Check-in and check-out stay closed until each is marked done. */
export const dueAlerts = (r: ReservationDetail | null | undefined, moment: Moment) => (r?.alerts ?? []).filter((a) => a.moment === moment && a.state === 'OPEN');

function useAlertActions(r: ReservationDetail, onChanged: () => void) {
  const { property } = useAuth();
  const act = useAction();
  const base = `/v1/properties/${property!.id}/reservations/${r.id}/alerts`;
  // someone else already dealt with it: the error is shown and the list is fetched again
  const after = async (call: () => Promise<unknown>) => {
    const ok = await act.run(async () => { try { return await call(); } catch (e) { if (e instanceof ApiError && e.code === 'ALERT_CLOSED') onChanged(); throw e; } });
    if (ok) onChanged();
  };
  return {
    ...act,
    done: (id: string) => after(() => api('POST', `${base}/${id}/done`)),
    remove: (id: string) => after(() => api('POST', `${base}/${id}/remove`, {})),
    add: async (moment: Moment, message: string) => { const ok = await act.run(() => api('POST', base, { moment, message })); if (ok) onChanged(); return !!ok; },
  };
}

/** At check-in or check-out: what someone asked the desk to do now. Each one is marked done by whoever is at the desk, and that is recorded. */
export function DueAlerts({ r, moment, onChanged }: { r: ReservationDetail; moment: Moment; onChanged: () => void }) {
  const { t } = useT();
  const a = useAlertActions(r, onChanged);
  const due = dueAlerts(r, moment);
  if (due.length === 0) return null;
  return (
    <Banner level="BLOCKER" title={t(moment === 'CHECK_IN' ? 'alert.dueIn' : 'alert.dueOut')}>
      <p className="small">{t('alert.dueText')}</p>
      <ul className="plain stack">{due.map((x) => (
        <li key={x.id} className="row between">
          <span><strong>{x.message}</strong>{x.createdBy && <span className="muted small"> · {t('alert.by', { name: x.createdBy })}</span>}</span>
          <button className="primary" disabled={a.busy} onClick={() => void a.done(x.id)}>{t('alert.done')}</button>
        </li>))}</ul>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </Banner>
  );
}

/** On the booking's page: the alerts waiting, and a way to add one. */
export function AlertsBlock({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const a = useAlertActions(r, onChanged);
  const open = (r.alerts ?? []).filter((x) => x.state === 'OPEN');
  const inHouse = r.status === 'CHECKED_IN';
  const [moment, setMoment] = useState<Moment>(inHouse ? 'CHECK_OUT' : 'CHECK_IN'); const [message, setMessage] = useState('');
  const mayAdd = can('reservation.modify') && !CLOSED.includes(r.status);
  // marking one done lets that check-in or check-out go ahead: for whoever may do that step, or change the booking (the server checks the same)
  const mayDo = (m: Moment) => can(m === 'CHECK_IN' ? 'frontdesk.check_in' : 'frontdesk.check_out') || can('reservation.modify');
  if (open.length === 0 && !mayAdd) return null;
  const submit = async () => { if (await a.add(inHouse ? 'CHECK_OUT' : moment, message.trim())) setMessage(''); };
  return (
    <section className="block" aria-labelledby="h-alerts">
      <h2 id="h-alerts">{t('alert.title')}</h2>
      {open.length === 0 ? <p className="muted small">{t('alert.none')}</p> : (
        <ul className="plain stack">{open.map((x) => (
          <li key={x.id} className="row between">
            <span><StatusBadge tone="warn" icon="alert">{t(x.moment === 'CHECK_IN' ? 'alert.CHECK_IN' : 'alert.CHECK_OUT')}</StatusBadge> {x.message}{x.createdBy && <span className="muted small"> · {t('alert.by', { name: x.createdBy })}</span>}</span>
            <span className="actions">
              {mayDo(x.moment) && <button disabled={a.busy} onClick={() => void a.done(x.id)}>{t('alert.done')}</button>}
              {can('reservation.modify') && <button disabled={a.busy} onClick={() => void a.remove(x.id)}>{t('alert.remove')}</button>}
            </span>
          </li>))}</ul>)}
      {mayAdd && (
        <details>
          <summary>{t('alert.add')}</summary>
          <p className="muted small">{t('alert.intro')}</p>
          <div className="stack">
            {!inHouse && <label>{t('alert.when')}<select value={moment} onChange={(e) => setMoment(e.target.value as Moment)}>
              <option value="CHECK_IN">{t('alert.CHECK_IN')}</option><option value="CHECK_OUT">{t('alert.CHECK_OUT')}</option></select></label>}
            <label>{t('alert.message')}<textarea value={message} maxLength={500} onChange={(e) => setMessage(e.target.value)} /></label>
            <div className="actions"><button className="primary" disabled={a.busy || message.trim().length < 2} onClick={() => void submit()}>{t('alert.add')}</button></div>
          </div>
        </details>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}
