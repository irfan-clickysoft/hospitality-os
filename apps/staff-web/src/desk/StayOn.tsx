import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { DueAlerts, dueAlerts } from './Alerts.js';
import { ApprovalBox } from './ComplianceBits.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from './DiscountApproval.js';
import { OpenFood, type OpenOrder } from './OpenFood.js';
import type { Amount, Line, ReservationDetail } from './types.js';

interface Preview {
  group: { code: string; name: string }; groupBooking: string; from: string; departure: string; price: 'RATE' | 'GROUP'; groupPrice: Amount | null;
  nights: Array<{ date: string; rate: string; price: string }>; subtotal: Amount; discount: { pct: number; amount: string; status: string } | null; total: Amount; taxTotal?: Amount; totalIncTax?: Amount;
  bookable: boolean; reasons: Array<{ code: string; message: string }>; approvalRequired: boolean;
  room: { number: string; free: boolean; conflictFrom: string | null; conflictBooking: string | null; blocked: boolean };
  existing: { reservationId: string; confirmationNo: string; status: string } | null;
}

/**
 * A guest of a group who stays on after the group: the group booking stays as agreed, and the extra nights become a booking of the guest's own,
 * in the same room, that the guest pays for. Today's rate by default; the desk can give the group's price or a discount within its limit.
 */
export function StayOnSheet({ r, line, onDone, onClose }: { r: ReservationDetail; line: Line; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const base = `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${line.id}`;
  const [departure, setDeparture] = useState(addDays(line.departure, 1)); const [price, setPrice] = useState<'RATE' | 'GROUP'>('RATE');
  const [kind, setKind] = useState<'PCT' | 'OFF'>('PCT'); const [value, setValue] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const [made, setMade] = useState<{ id: string; confirmationNo: string; nights: number; room: string } | null>(null);
  const { busy, problem, run } = useAction();
  const v = value.trim(); const n = Number(v);
  const valueOk = v === '' || (kind === 'PCT' ? /^\d{1,3}(\.\d{1,2})?$/.test(v) && n > 0 && n <= 100 : /^\d{1,9}(\.\d{1,2})?$/.test(v) && n > 0);
  const giving = price === 'RATE' && v !== '' && valueOk;
  const later = departure > line.departure;
  const q = `departure=${departure}&price=${price}${giving ? `&discountKind=${kind}&discountValue=${encodeURIComponent(v)}` : ''}`;
  const pre = useLive<Preview>(later && valueOk ? `${base}/stay-on-preview?${q}` : null, 60_000);
  const p = pre.data && !pre.error && pre.data.departure === departure && pre.data.price === price ? pre.data : null;
  const ready = !!p && p.bookable && !p.approvalRequired && p.room.free && !p.existing && (!giving || !!why.code) && !busy;
  const go = async () => {
    const out = await run(() => api<{ reservation: ReservationDetail }>('POST', `${base}/stay-on`, { departure, price, ...(giving ? { discount: { kind, value: v, reason: whyBody(why) } } : {}) }));
    if (out) { setMade({ id: out.reservation.id, confirmationNo: out.reservation.confirmationNo, nights: out.reservation.lines[0]?.nights ?? 0, room: p?.room.number ?? '' }); onDone(); }
  };
  const priced = (x: Preview['nights'][number]) => (x.price !== x.rate
    ? <><s className="muted">{money({ amount: x.rate, currency: p!.total.currency })}</s> → <strong>{money({ amount: x.price, currency: p!.total.currency })}</strong></>
    : money({ amount: x.price, currency: p!.total.currency }));
  return (
    <Sheet title={t('so.title')} onClose={onClose}>
      {made ? (<div className="stack">
        <p className="ok big" role="status">✓ {t('so.done', { no: made.confirmationNo, n: made.nights, room: made.room })}</p>
        <p>{t('so.doneNext', { date: shortDate(line.departure, locale), no: made.confirmationNo })}</p>
        <div className="actions"><Link className="button primary" to={`/reservations/${made.id}`}>{t('so.openIt', { no: made.confirmationNo })}</Link><button onClick={onClose}>{t('common.close')}</button></div>
      </div>) : (<div className="stack">
        <p className="muted small">{t('so.help', { group: r.group ? `${r.group.code} · ${r.group.name}` : '' })}</p>
        <p>{t('so.until', { date: shortDate(line.departure, locale) })}</p>
        <label>{t('so.departure')}<input type="date" min={addDays(line.departure, 1)} value={departure} onChange={(e) => setDeparture(e.target.value)} dir="ltr" /></label>
        <fieldset className="stack"><legend>{t('so.priceFor')}</legend>
          <label className="check"><input type="radio" name="so-price" checked={price === 'RATE'} onChange={() => setPrice('RATE')} /> <span>{t('so.rate')}</span></label>
          {p?.groupPrice !== null && <label className="check"><input type="radio" name="so-price" checked={price === 'GROUP'} onChange={() => { setPrice('GROUP'); setValue(''); }} /> <span>{p?.groupPrice ? t('so.group', { price: money(p.groupPrice) }) : t('so.groupPlain')}</span></label>}
        </fieldset>
        {price === 'RATE' && <><div className="grid2">
          <label>{t('ex.discountKind')}<select value={kind} onChange={(e) => { setKind(e.target.value as 'PCT' | 'OFF'); setValue(''); }}><option value="PCT">{t('ex.kindPct')}</option><option value="OFF">{t('ex.kindOff')}</option></select></label>
          <label>{kind === 'PCT' ? t('ex.discount') : t('ex.discountOff')}<input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" dir="ltr" placeholder="0" aria-invalid={!valueOk || undefined} /></label>
        </div>
        {giving && <DiscountReasonField value={why} onChange={setWhy} />}</>}
        {later && !p && !pre.error && <p className="muted" role="status">{t('common.loading')}</p>}
        {pre.error && <ErrorLine code={pre.error.code} detail={pre.error.message} />}
        {p && (<div className="card inner stack" role="status">
          <strong>{t('so.nights', { n: p.nights.length })}</strong>
          <ul className="plain">{p.nights.map((x) => <li key={x.date} className="row between"><span>{shortDate(x.date, locale)}</span><span dir="ltr">{priced(x)}</span></li>)}</ul>
          <div className="row between"><span>{t('so.total')}</span><strong>{money(p.total)}</strong></div>
          {p.totalIncTax && p.taxTotal && Number(p.taxTotal.amount) > 0 && <div className="row between"><span>{t('so.totalInc')}</span><strong>{money(p.totalIncTax)}</strong></div>}
          <p className={p.room.free ? 'muted small' : 'error'} role={p.room.free ? undefined : 'alert'}>{p.room.free ? t('so.roomFree', { room: p.room.number }) : p.room.blocked ? t('so.roomBlocked', { room: p.room.number }) : t('so.roomTaken', { room: p.room.number, date: shortDate(p.room.conflictFrom ?? departure, locale), booking: p.room.conflictBooking ?? '' })}</p>
        </div>)}
        {p?.existing && <p className="warnbox">{t('so.exists', { no: p.existing.confirmationNo })} <Link to={`/reservations/${p.existing.reservationId}`}>{t('so.openIt', { no: p.existing.confirmationNo })}</Link></p>}
        {p?.approvalRequired && <p className="warnbox" role="alert">{t('so.approval')}</p>}
        {p && !p.bookable && !p.approvalRequired && p.reasons.length > 0 && <p className="error" role="alert">{p.reasons.map((x) => x.message).join(' ')}</p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ready} onClick={() => void go()}>{t('so.confirm', { date: shortDate(departure, locale) })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}

/**
 * On the last day of the group booking: the guest is checked out of the group booking and into their own booking in one step, in the same room.
 * Housekeeping is not asked to clean the room and the guest keeps the key; the people registered on the group booking are carried over.
 * Kitchen orders that nobody marked as handed over go with the guest, unless the desk puts them on the group booking's bill here.
 */
export function ChangeoverSheet({ r, line, today, onDone, onChanged, onClose }: { r: ReservationDetail; line: Line; /** the day it is at the branch, also while last night's audit is late */ today: string; onDone: () => void; onChanged: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const next = line.stayOn!;
  const [done, setDone] = useState<{ id: string; confirmationNo: string; room: string } | null>(null);
  const { busy, problem, run } = useAction();
  const pre = useLive<{ foodOpen?: OpenOrder[] }>(can('frontdesk.check_out') && !done ? `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${line.id}/check-out-preview` : null, 15_000);
  const orders = (pre.data?.foodOpen ?? []).filter((o) => o.room === line.assignedRoom?.number);   // only this room's go with the guest
  // the guest leaves the group booking and arrives on their own: what the desk was asked to do at each moment is done first, as at check-out and check-in
  const own = useLive<ReservationDetail>(!done ? `/v1/properties/${property!.id}/reservations/${next.reservationId}` : null, 30_000);
  const waiting = dueAlerts(r, 'CHECK_OUT').length + dueAlerts(own.data, 'CHECK_IN').length > 0 || (!own.data && !own.error);   // the server checks again
  const go = async (complianceReason?: string) => {
    const out = await run(() => api<{ reservation: ReservationDetail }>('POST', `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${line.id}/changeover`, complianceReason ? { complianceApproval: { reason: complianceReason } } : {}));
    if (!out) { onChanged(); own.reload(); }                                                       // an alert added meanwhile shows up
    // the room is read from the guest's own booking: the group booking, now checked out, no longer holds one
    if (out) { setDone({ id: out.reservation.id, confirmationNo: out.reservation.confirmationNo, room: out.reservation.lines[0]?.assignedRoom?.number ?? line.assignedRoom?.number ?? '' }); onDone(); }
  };
  const early = today < line.departure; const onHold = next.status === 'OPTION';
  return (
    <Sheet title={t('cv.title')} onClose={onClose}>
      {done ? (<div className="stack">
        <p className="ok big" role="status">✓ {t('cv.done', { no: done.confirmationNo, room: done.room })}</p>
        <div className="actions"><Link className="button primary" to={`/reservations/${done.id}`}>{t('so.openIt', { no: done.confirmationNo })}</Link><button onClick={onClose}>{t('common.close')}</button></div>
      </div>) : (<div className="stack">
        <p>{t('cv.help', { no: next.confirmationNo, room: line.assignedRoom?.number ?? '' })}</p>
        <p className="muted small">{t('cv.bill')}</p>
        {early && <p className="warnbox">{t('cv.onDay', { date: shortDate(line.departure, locale) })}</p>}
        {onHold && <p className="warnbox">{t('cv.hold', { no: next.confirmationNo })} <Link to={`/reservations/${next.reservationId}`}>{t('so.openIt', { no: next.confirmationNo })}</Link></p>}
        <OpenFood items={orders} title={t('cv.foodTitle')} busy={busy} run={run} onChanged={pre.reload}>{t('cv.food', { no: next.confirmationNo })}</OpenFood>
        <DueAlerts r={r} moment="CHECK_OUT" onChanged={onChanged} />
        {own.data && <DueAlerts r={own.data} moment="CHECK_IN" onChanged={own.reload} />}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        {problem?.code === 'BALANCE_DUE' && <p className="small">{t('cv.balance')}{r.group && <> <Link to="/reservations?tab=groups">{t('grp.title')}</Link></>}</p>}
        <ApprovalBox problem={problem} busy={busy} onApprove={(reason) => void go(reason)} />
        <div className="actions"><button className="primary" disabled={busy || early || onHold || waiting} onClick={() => void go()}>{t('cv.confirm', { no: next.confirmationNo })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
