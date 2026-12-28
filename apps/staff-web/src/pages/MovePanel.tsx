import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, houseCurrency } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive, useWork } from '../state.js';
import type { Amount, RackRoom } from '../desk/types.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from '../desk/DiscountApproval.js';
import { Banner, Field, RoomState, SidePanel } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { ErrorLine } from '../ui/kit.js';
import type { Stay } from './useStay.js';

type Group = 'ready' | 'cleaning' | 'unavailable';
interface Option { room: RackRoom; group: Group; why?: Key; who?: string }
const REASONS: Key[] = ['mv.r.notReady', 'mv.r.repair', 'mv.r.request', 'mv.r.noise', 'mv.r.ac', 'mv.r.tv', 'mv.r.power', 'mv.r.internet'];

/**
 * Choose another room for this guest, in a panel beside the booking so the guest, dates and bill stay in view.
 * The same panel serves an in-house move (a recorded action with a reason) and a room (re)assignment before arrival.
 */
export function MovePanel({ stay, onClose, onDone }: { stay: Stay; onClose: () => void; onDone: (kind: 'move') => void }) {
  const { t } = useT();
  const { property, can } = useAuth();
  const work = useWork(); const withStepUp = useStepUp();
  const { r, line, businessDate, rack } = stay;
  const res = r!, ln = line!;
  const inHouse = ln.status === 'CHECKED_IN';
  const from = inHouse && businessDate > ln.arrival ? businessDate : ln.arrival;
  const free = useLive<{ items: Array<{ id: string }> }>(from < ln.departure ? `/v1/properties/${property!.id}/available-rooms?roomTypeId=${ln.roomType.id}&arrival=${from}&departure=${ln.departure}` : null, 20_000);
  const [fault, setFault] = useState(false); const [faultKind, setFaultKind] = useState<'AC' | 'ELECTRICAL' | 'APPLIANCE' | 'PLUMBING' | 'OTHER'>('AC'); const [backOn, setBackOn] = useState(addDays(businessDate, 2));
  const canLogFault = inHouse && (can('maintenance.approve') || can('maintenance.manage'));
  const [other, setOther] = useState(false);      // show rooms of other types too: a free upgrade or downgrade
  const [pick, setPick] = useState<string | null>(null); const [reason, setReason] = useState(''); const [accept, setAccept] = useState(false);
  const { busy, problem, run, clear } = useAction();
  const [pm, setPm] = useState<'KEEP' | 'ADD' | 'NEW_RATE'>('KEEP'); const [pAmt, setPAmt] = useState(''); const [pOff, setPOff] = useState<'PCT' | 'AMT'>('PCT'); const [pWhy, setPWhy] = useState<DiscountWhy>(noWhy); const [pErr, setPErr] = useState<string | null>(null);
  const allowed = inHouse ? can('frontdesk.check_in') : can('reservation.modify');
  const canOverride = can('frontdesk.override_room');
  const canChangeType = inHouse && canOverride;
  const freeAll = useLive<{ items: Array<{ id: string }> }>(other && from < ln.departure ? `/v1/properties/${property!.id}/available-rooms?arrival=${from}&departure=${ln.departure}` : null, 20_000);

  const options = useMemo<Option[]>(() => {
    const ids = new Set(((other ? freeAll.data : free.data)?.items ?? []).map((x) => x.id));
    return (rack.data?.rooms ?? []).filter((x) => (other || x.roomTypeId === ln.roomType.id) && x.id !== ln.assignedRoom?.id).map((room): Option => {
      if (room.blocks.some((b) => b.from < ln.departure && b.to > from)) return { room, group: 'unavailable', why: 'mv.w.outOfService' };
      if (!ids.has(room.id)) return { room, group: 'unavailable', why: room.occupancy === 'OCCUPIED' ? 'mv.w.occupied' : 'mv.w.booked', who: room.occupancy === 'OCCUPIED' ? room.inHouse?.guestName : room.stays.find((s) => s.status === 'CONFIRMED')?.guestName };
      return { room, group: room.hkStatus === 'DIRTY' || room.hkStatus === 'CLEANING' ? 'cleaning' : 'ready' };
    }).sort((a, b) => a.room.number.localeCompare(b.room.number, undefined, { numeric: true }));
  }, [free.data, freeAll.data, other, rack.data, ln, from]);
  const chosen = options.find((o) => o.room.id === pick) ?? null;
  const typeName = (id: string) => rack.data?.roomTypes.find((x) => x.id === id)?.name ?? '';
  const diffType = !!chosen && chosen.room.roomTypeId !== ln.roomType.id;
  const pre = useLive<{ currentType: string; newType: string; changesType: boolean; nights: Array<{ date: string; current: Amount; newRate: Amount | null }> }>(inHouse && diffType && chosen ? `/v1/properties/${property!.id}/reservations/${res.id}/rooms/${ln.id}/move-price?roomId=${chosen.room.id}` : null, 60_000, `movep-${ln.id}-${chosen?.room.id ?? ''}`);
  const cents = (a: string) => Math.round(Number(a) * 100);
  const amtOk = /^\d{1,9}(\.\d{1,2})?$/.test(pAmt.trim()) && Number(pAmt) > 0;
  const down = !!pre.data && !!chosen && (pre.data.nights[0]?.newRate ? cents(pre.data.nights[0].newRate.amount) < cents(pre.data.nights[0].current.amount) : false);
  const priceKind = pm === 'ADD' ? (down ? 'LESS' : 'ADD') : pm === 'NEW_RATE' ? (pOff === 'PCT' ? 'NEW_RATE' : 'NEW_RATE_OFF') : null;
  const priceVal = pm === 'NEW_RATE' && pAmt.trim() === '' ? '0' : pAmt.trim();
  /** the night's price after the change, in minor units: the same arithmetic the server does */
  const result = (n: { current: Amount; newRate: Amount | null }): number | null => {
    const cur = cents(n.current.amount), v = Math.round(Number(priceVal || '0') * 100);
    if (pm === 'ADD') return down ? Math.max(0, cur - v) : cur + v;
    if (pm === 'NEW_RATE') { if (!n.newRate) return null; const r = cents(n.newRate.amount); return pOff === 'PCT' ? r - Math.floor((r * Math.round(Number(priceVal || '0') * 100)) / 10000) : Math.max(0, r - v); }
    return cur;
  };
  const priceOk = pm === 'KEEP' || (!!pre.data && !!pre.data.nights.length && (pm === 'ADD' ? amtOk : (pAmt.trim() === '' || (/^\d{1,9}(\.\d{1,2})?$/.test(pAmt.trim()) && (pOff !== 'PCT' || Number(pAmt) <= 100)))) && (pm !== 'NEW_RATE' || pre.data.nights.every((n) => n.newRate)) && !!pWhy.code);
  const showMoney = (minor: number) => money({ amount: (minor / 100).toFixed(2), currency: pre.data?.nights[0]?.current.currency ?? houseCurrency() });
  const needAccept = !!chosen && chosen.group === 'cleaning';
  const dueOut = (rack.data?.rooms ?? []).filter((x) => x.roomTypeId === ln.roomType.id && x.dueOutToday).length;
  const age = rack.updatedAt ? Math.max(0, Math.round((Date.now() - rack.updatedAt) / 1000)) : null;
  const conflict = stay.changes.length > 0;
  const gone = problem?.code === 'ROOM_NOT_FREE' || problem?.code === 'ROOM_OCCUPIED' || problem?.code === 'ROOM_BLOCKED';
  const submitOk = !!chosen && allowed && work.online && !conflict && !busy && (!inHouse || reason.trim().length >= 3) && (!diffType || priceOk) && (!needAccept || (accept && (!inHouse || canOverride)));

  const go = async () => {
    if (!chosen) return; clear();
    const base = `/v1/properties/${property!.id}/reservations/${res.id}/rooms/${ln.id}`;
    const out = await run(() => withStepUp(() => inHouse
      ? api('POST', `${base}/move`, { roomId: chosen.room.id, reason: reason.trim(), allowNotReady: needAccept && accept, ...(diffType ? { changeRoomType: true } : {}) })
      : api('PUT', `${base}/assignment`, { roomId: chosen.room.id })));
    if (out) {
      // the room the guest left has a fault: log the repair and keep the room from being sold until it is mended
      if (fault && canLogFault && ln.assignedRoom) await run(() => api('POST', `/v1/properties/${property!.id}/work-orders`, { title: reason.trim().slice(0, 160), category: faultKind, priority: 2, roomId: ln.assignedRoom!.id, description: `Guest moved to room ${chosen.room.number}.`, outOfOrder: { startDate: businessDate, endDate: backOn, type: 'OUT_OF_ORDER' } }));
      if (inHouse && diffType && priceKind) {
        try { await api('POST', `${base}/stay-discount`, { from: businessDate, kind: priceKind, value: priceVal, reason: whyBody(pWhy) }); }
        catch (e) { setPErr((e as { code?: string }).code ?? 'generic'); void stay.refresh(); return; }
      }
      onDone('move');
    }
    else if (problem === null) { /* error already shown */ }
  };
  const reload = () => { rack.reload(); free.reload(); };
  const where = (o: Option) => o.room.floor ?? '';

  const groupTitle: Record<Group, Key> = { ready: 'mv.g.ready', cleaning: 'mv.g.cleaning', unavailable: 'mv.g.unavailable' };
  const title = inHouse ? t('mv.titleMove', { name: res.guest.fullName }) : t('mv.titleAssign', { name: res.guest.fullName });
  return (
    <SidePanel title={title} subtitle={`${ln.roomType.name} · ${t('d.nights', { n: ln.nights })}${ln.assignedRoom ? ` · ${t('mv.current', { room: ln.assignedRoom.number })}` : ''}`} onClose={onClose}
      footer={<div className="actions">
        <button className="primary" disabled={!submitOk} onClick={() => void go()}>{chosen ? t(inHouse ? 'mv.confirmMove' : 'mv.confirmAssign', { room: chosen.room.number }) : t('mv.choose')}</button>
        <button onClick={onClose}>{t('common.cancel')}</button>
      </div>}>
      {!allowed && <Banner level="INFO" title={t('mv.readOnly')}>{inHouse ? t('perm.needFrontDesk') : t('perm.needModify')}</Banner>}
      {conflict && <Banner level="BLOCKER" title={t('conflict.title')} action={<button className="primary" onClick={stay.acknowledge}>{t('conflict.review')}</button>}>{t('mv.conflictText')}</Banner>}
      {!work.online && <Banner level="ACTION" title={t('sys.offlineShort')}>{t('mv.offline')}</Banner>}
      {gone && <Banner level="BLOCKER" title={t(`err.${problem!.code}` as Key)}>{t('mv.taken')}</Banner>}
      <div className="row between"><span className="muted small" role="status">{age !== null ? t('mv.updated', { s: age }) : ''}</span><button className="small" onClick={reload}><Icon name="clock" size={14} /> {t('common.refresh')}</button></div>
      {from >= ln.departure && <Banner level="INFO" title={t('mv.endsToday')}>{inHouse ? t('mv.endsTodayHelp') : null}</Banner>}
      {(!rack.data || (!(other ? freeAll.data : free.data) && from < ln.departure)) ? <p className="muted" role="status">{t('common.loading')}</p> : (<>
        {!options.some((o) => o.group !== 'unavailable') && from < ln.departure && (
          <Banner level="ACTION" title={t('mv.noneFree', { type: ln.roomType.name })}>{dueOut > 0 ? t('mv.dueOut', { n: dueOut }) : t('mv.noneDue')}</Banner>)}
        {(['ready', 'cleaning', 'unavailable'] as const).map((g) => {
          const list = options.filter((o) => o.group === g); if (!list.length) return null;
          return (
            <section key={g} aria-labelledby={`g-${g}`}><h3 id={`g-${g}`}>{t(groupTitle[g])} <span className="muted">({list.length})</span></h3>
              <ul className="plain roomlist" aria-label={t(groupTitle[g])}>{list.map((o) => {
                const disabled = o.group === 'unavailable' || !allowed || (inHouse && o.group === 'cleaning' && !canOverride);
                return (
                  <li key={o.room.id}><button aria-pressed={pick === o.room.id} disabled={disabled} className={`roomopt${pick === o.room.id ? ' on' : ''}`} onClick={() => { setPick(o.room.id); setAccept(false); clear(); }}>
                    <strong>{o.room.number}</strong>{other && <span className="muted small">{typeName(o.room.roomTypeId)}</span>}<span className="muted small">{where(o)}</span><RoomState hk={o.room.hkStatus} />
                    {o.why && <span className="muted small">{t(o.why)}{o.who ? `: ${o.who}` : ''}</span>}{inHouse && o.group === 'cleaning' && !canOverride && <span className="muted small">{t('mv.needsManager')}</span>}
                  </button></li>);
              })}</ul></section>);
        })}
        {canChangeType && <label className="check"><input type="checkbox" checked={other} onChange={(e) => { setOther(e.target.checked); setPick(null); clear(); }} /> {t('mv.otherTypes')}</label>}
        {inHouse && !canOverride && <p className="muted small">{t('mv.upgradeWhy')}</p>}
        {chosen && (
          <section className="consequence" aria-labelledby="h-cons"><h3 id="h-cons">{t('mv.summary')}</h3>
            <ul className="plain">
              <li><Icon name="swap" size={16} /> {ln.assignedRoom ? t('mv.sum.from', { from: ln.assignedRoom.number, to: chosen.room.number }) : t('mv.sum.assign', { to: chosen.room.number })}</li>
              <li><Icon name="check" size={16} /> {diffType ? t('mv.sum.typeFree', { from: ln.roomType.name, to: typeName(chosen.room.roomTypeId) }) : t('mv.sum.rate')}</li>
              {inHouse && ln.assignedRoom && <li><Icon name="housekeeping" size={16} /> {t('mv.sum.release', { from: ln.assignedRoom.number })}</li>}
              <li><Icon name="info" size={16} /> {t('mv.sum.notify')}</li>
            </ul>
            {needAccept && <label className="check warnbox"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> {t('mv.accept', { room: chosen.room.number })}</label>}
            {inHouse && diffType && (<div className="card inner stack" aria-labelledby="h-mvp"><h3 id="h-mvp">{t('mp.title')}</h3>
              {!pre.data && !pre.error && <p className="muted" role="status">{t('common.loading')}</p>}
              {pre.data && pre.data.nights[0] && (<>
                <p>{t('mp.rates', { from: pre.data.currentType, now: money(pre.data.nights[0].current), to: pre.data.newType, rate: pre.data.nights[0].newRate ? money(pre.data.nights[0].newRate) : '—' })}</p>
                <label>{t('mp.how')}<select value={pm} onChange={(e) => { setPm(e.target.value as typeof pm); setPAmt(''); setPErr(null); }}>
                  <option value="KEEP">{t('mp.keep')}</option>
                  <option value="ADD">{down ? t('mp.less') : t('mp.add')}</option>
                  <option value="NEW_RATE" disabled={!pre.data.nights.every((n) => n.newRate)}>{t('mp.newRate')}</option></select></label>
                {pm === 'NEW_RATE' && <label>{t('mp.offKind')}<select value={pOff} onChange={(e) => { setPOff(e.target.value as 'PCT' | 'AMT'); setPAmt(''); }}><option value="PCT">{t('ex.kindPct')}</option><option value="AMT">{t('ex.kindOff')}</option></select></label>}
                {pm !== 'KEEP' && <label>{pm === 'ADD' ? (down ? t('mp.lessAmt') : t('mp.addAmt')) : pOff === 'PCT' ? t('mp.pctOff') : t('mp.amtOff')}<input value={pAmt} onChange={(e) => setPAmt(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" dir="ltr" placeholder="0" /></label>}
                {pm !== 'KEEP' && priceOk && <ul className="plain">{pre.data.nights.slice(0, 7).map((n) => <li key={n.date} className="row between"><span>{n.date}</span><span dir="ltr"><s className="muted">{money(n.current)}</s> → <strong>{showMoney(result(n) ?? 0)}</strong></span></li>)}{pre.data.nights.length > 7 && <li className="muted small">…</li>}</ul>}
                {pm !== 'KEEP' && <DiscountReasonField value={pWhy} onChange={setPWhy} />}
                <p className="muted small">{pm === 'KEEP' ? t('mp.keepNote') : t('mp.note')}</p>
              </>)}
              {pErr && <p className="error" role="alert">{t('mp.failed', { code: pErr })}</p>}
            </div>)}
            {inHouse && (<>
              <Field label={t('common.reason')} required>{(p) => <input {...p} value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
              <div className="chips" role="group" aria-label={t('mv.suggest')}>{REASONS.map((k) => <button key={k} type="button" className="chip" onClick={() => setReason(t(k))}>{t(k)}</button>)}</div>
              {canLogFault && ln.assignedRoom && <div className="stack"><label className="check"><input type="checkbox" checked={fault} onChange={(e) => setFault(e.target.checked)} /> {t('mv.logFault', { room: ln.assignedRoom.number })}</label>
                {fault && <div className="grid2"><label>{t('mv.faultKind')}<select value={faultKind} onChange={(e) => setFaultKind(e.target.value as typeof faultKind)}>{(['AC', 'ELECTRICAL', 'APPLIANCE', 'PLUMBING', 'OTHER'] as const).map((k) => <option key={k} value={k}>{t(`mv.fk.${k}` as Key)}</option>)}</select></label>
                  <label>{t('mv.backOn')}<input type="date" min={businessDate} value={backOn} onChange={(e) => setBackOn(e.target.value)} dir="ltr" /></label></div>}</div>}
            </>)}
          </section>)}
      </>)}
      {problem && !gone && <ErrorLine code={problem.code} detail={problem.detail} />}
    </SidePanel>
  );
}
