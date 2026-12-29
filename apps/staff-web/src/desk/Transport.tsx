import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Field, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';

/**
 * Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): pick-ups and drop-offs (14.06). A transfer is booked on a stay as an
 * extra; on the day's list the desk gives it a driver from the branch's list, sends the driver the details by WhatsApp and marks the trip done.
 */
export interface Driver { id: string; name: string; phone: string | null; vehicle: string | null; active: boolean }
export interface TransferDue {
  id: string; confirmationNo: string; guest: string; phone: string | null; room: string | null; name: string; serviceDate: string; serviceTime: string | null;
  transfer: { direction: 'ARRIVAL' | 'DEPARTURE'; flight: string | null; place: string | null; passengers?: number | null } | null;
  driver: { id: string; name: string; phone: string | null; vehicle: string | null } | null; tripDone: boolean;
}

/** A WhatsApp address from a phone number as people write it here: 0300 1234567 is 92 300 1234567. */
export function waNumber(phone: string | null | undefined): string | null {
  if (!phone) return null;
  let d = phone.replace(/[^\d]/g, '');
  if (d.startsWith('00')) d = d.slice(2); else if (d.startsWith('0')) d = `92${d.slice(1)}`;
  return d.length >= 10 ? d : null;
}

/** The driver, the message to the driver and the trip done, on one transfer of the day's list. */
export function TransferControls({ x, drivers, onChanged }: { x: TransferDue; drivers: Driver[]; onChanged: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const may = can('reservation.modify');
  const base = `/v1/properties/${property!.id}/extras/${x.id}`;
  const setDriver = async (id: string) => { if (await a.run(() => api('PUT', `${base}/driver`, { driverId: id || null }))) onChanged(); };
  const setDone = async (done: boolean) => { if (await a.run(() => api('POST', `${base}/trip`, { done }))) onChanged(); };
  const tr = x.transfer;
  const text = [
    `${x.name}: ${shortDate(x.serviceDate, locale)}${x.serviceTime ? ` ${x.serviceTime}` : ''}`,
    `${t('tp.m.guest')}: ${x.guest}${x.phone ? ` (${x.phone})` : ''}`,
    tr?.flight ? `${t('tp.m.flight')}: ${tr.flight}` : null,
    tr?.place ? `${t('tp.m.place')}: ${tr.place}` : null,
    tr?.passengers ? `${t('tp.m.people')}: ${tr.passengers}` : null,
    `${t('tp.m.booking')}: ${x.confirmationNo}${x.room ? ` · ${t('common.room')} ${x.room}` : ''}`,
  ].filter(Boolean).join('\n');
  const wa = waNumber(x.driver?.phone);
  const active = drivers.filter((d) => d.active || d.id === x.driver?.id);
  return (
    <div className="stack" style={{ gap: 4 }}>
      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
        {may ? (
          <label className="small">{t('tp.driver')}{' '}
            <select value={x.driver?.id ?? ''} disabled={a.busy} onChange={(e) => void setDriver(e.target.value)} aria-label={`${t('tp.driver')}: ${x.name}`}>
              <option value="">{t('tp.noDriver')}</option>
              {active.map((d) => <option key={d.id} value={d.id}>{d.name}{d.vehicle ? ` · ${d.vehicle}` : ''}</option>)}
            </select>
          </label>
        ) : <span className="small">{t('tp.driver')}: {x.driver?.name ?? t('tp.noDriver')}</span>}
        {x.driver && wa && <a className="button small" href={`https://wa.me/${wa}?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer">{t('tp.send')}</a>}
        {x.tripDone ? <StatusBadge tone="ok" icon="check">{t('tp.isDone')}</StatusBadge> : null}
        {may && (x.tripDone ? <button className="small link" disabled={a.busy} onClick={() => void setDone(false)}>{t('tp.undo')}</button>
          : <button className="small" disabled={a.busy} onClick={() => void setDone(true)}>{t('tp.done')}</button>)}
      </div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

/** The branch's drivers: add one, change one, take one off the list. Shown under the day's transfers. */
export function DriversPanel({ drivers, onChanged }: { drivers: Driver[]; onChanged: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const a = useAction();
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ name: '', phone: '', vehicle: '' });
  const base = `/v1/properties/${property!.id}/drivers`;
  if (!can('reservation.modify')) return null;
  const add = async () => {
    const x = await a.run(() => api('POST', base, { name: f.name.trim(), phone: f.phone.trim() || null, vehicle: f.vehicle.trim() || null }));
    if (x) { setF({ name: '', phone: '', vehicle: '' }); onChanged(); }
  };
  const toggle = async (d: Driver) => { if (await a.run(() => api('PATCH', `${base}/${d.id}`, { active: !d.active }))) onChanged(); };
  return (
    <details open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>{t('tp.drivers')} ({drivers.filter((d) => d.active).length})</summary>
      <div className="stack">
        {drivers.length > 0 && <ul className="plain stack" aria-label={t('tp.drivers')}>{drivers.map((d) => (
          <li key={d.id} className="row between wrap">
            <span className={d.active ? '' : 'muted'}><strong>{d.name}</strong>{d.phone ? <> · <span dir="ltr">{d.phone}</span></> : null}{d.vehicle ? ` · ${d.vehicle}` : ''}</span>
            <button className="small link" disabled={a.busy} onClick={() => void toggle(d)}>{t(d.active ? 'tp.off' : 'tp.on')}</button>
          </li>))}</ul>}
        <div className="grid3">
          <Field label={t('tp.name')}>{(p) => <input {...p} value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} />}</Field>
          <Field label={t('tp.phone')}>{(p) => <input {...p} value={f.phone} dir="ltr" inputMode="tel" maxLength={20} onChange={(e) => setF({ ...f, phone: e.target.value })} />}</Field>
          <Field label={t('tp.vehicle')}>{(p) => <input {...p} value={f.vehicle} maxLength={60} placeholder={t('tp.vehicleEx')} onChange={(e) => setF({ ...f, vehicle: e.target.value })} />}</Field>
        </div>
        <div className="actions"><button disabled={a.busy || f.name.trim().length < 2} onClick={() => void add()}>{t('tp.add')}</button></div>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      </div>
    </details>
  );
}

/** The branch's drivers, loaded once for the day's list when it has a transfer. */
export function useDrivers(on: boolean) {
  const { property } = useAuth();
  return useLive<{ items: Driver[] }>(on && property ? `/v1/properties/${property.id}/drivers` : null, 300_000);
}
