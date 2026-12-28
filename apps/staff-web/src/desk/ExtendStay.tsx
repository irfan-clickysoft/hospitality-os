import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { bookingLink } from '../lib/booking-link.js';
import { addDays, money, shortDate, houseCurrency } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { navigate } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Banner, RoomState } from '../ui/ds.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from './DiscountApproval.js';
import type { Amount, Line } from './types.js';

interface Preview { currentDeparture: string; newDeparture: string; nights: Array<{ date: string; price: Amount; guestPrice?: Amount }>; subtotal: Amount; previousTotal: Amount; newTotal: Amount; room: { number: string; free: boolean; conflictFrom: string | null; blocked: boolean;
    conflict?: { guestName: string; confirmationNo: string; reservationId: string; lineId: string; status: string; from: string } | null; others?: Array<{ id: string; number: string; hkStatus: string }> } | null;
  /** the guest's own price, when their stay has a discount: the extra nights keep it unless the desk chooses today's rate */
  guest?: { discountPct: number; rate: Amount; discount: Amount; price: Amount; subtotal: Amount; newTotal: Amount } | null }

/**
 * Keep a guest who is in the house for more nights. A guest with a discount keeps their price for the extra nights (a guest given 7,000 off a 14,000 room
 * goes on paying 7,000); otherwise, or when the desk chooses, the extra nights are at today's rate, with a discount if one is given here. The extension and
 * its price are one step: both happen or neither does. The guest's own room is kept when it is free for the extra nights; when it is given to someone else,
 * the screen says to whom, and the guest can be moved to a free room of the same type in the same step.
 */
export function ExtendStaySheet({ reservationId, line, onDone, onClose }: { reservationId: string; line: Line; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const withStepUp = useStepUp();
  const base = `/v1/properties/${property!.id}/reservations/${reservationId}/rooms/${line.id}`;
  const [departure, setDeparture] = useState(addDays(line.departure, 1));
  const [mode, setMode] = useState<'PCT' | 'OFF'>('PCT'); const [pct, setPct] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const [basis, setBasis] = useState<'GUEST' | 'RATE'>('GUEST');
  const [extended, setExtended] = useState<{ nights: number; newTotal: Amount; movedTo: string | null } | null>(null);
  const { busy, problem, run } = useAction(); const [room, setRoom] = useState<string | null>(null);
  const ok = departure > line.departure;
  const pre = useLive<Preview>(ok ? `${base}/extend-preview?departure=${departure}` : null, 60_000, `extend-${line.id}-${departure}`);
  const pctNum = pct.trim() === '' ? 0 : Number(pct);
  const pctOk = pct.trim() === '' || (mode === 'PCT' ? /^\d{1,3}(\.\d{1,2})?$/.test(pct.trim()) && pctNum > 0 && pctNum <= 100 : /^\d{1,9}(\.\d{1,2})?$/.test(pct.trim()) && pctNum > 0);
  const cents = (a: string) => Math.round(Number(a) * 100);
  /** what one extra night costs after the discount, in minor units: the same arithmetic the server does */
  const after = (rate: string): number => { const g = cents(rate); if (!(pctNum > 0 && pctOk)) return g; return mode === 'PCT' ? g - Math.floor((g * Math.round(pctNum * 100)) / 10000) : Math.max(0, g - Math.round(pctNum * 100)); };
  const shown = (minor: number) => money({ amount: (minor / 100).toFixed(2), currency: pre.data?.subtotal.currency ?? houseCurrency() });
  const carry = pre.data?.guest ?? null;
  const keep = !!carry && basis === 'GUEST';           // the guest's own price carries on: no discount to give here
  const discounted = !keep && pctNum > 0 && pctOk && !!pre.data;
  const extraAfter = pre.data ? pre.data.nights.reduce((a, n) => a + after(n.price.amount), 0) : 0;
  const newBillAfter = pre.data ? cents(pre.data.newTotal.amount) - cents(pre.data.subtotal.amount) + extraAfter : 0;
  const own = pre.data?.room ?? null; const others = own && !own.free ? own.others ?? [] : [];
  const notReady = (hk: string) => hk === 'DIRTY' || hk === 'CLEANING'; const canOverride = can('frontdesk.override_room');
  const moveTo = others.find((x) => x.id === room && (canOverride || !notReady(x.hkStatus))) ?? null;
  const roomOk = !own || own.free || !!moveTo;
  const ready = ok && !!pre.data && roomOk && (keep || (pctOk && (pctNum === 0 || !!why.code))) && !busy;
  const go = async () => {
    const give = !keep && pctNum > 0 ? { discount: { kind: mode, value: pct.trim(), reason: whyBody(why) } } : {};
    const r = await run(() => withStepUp(() => api<{ change: { nights: number; newTotal: Amount; movedTo?: string | null } }>('POST', `${base}/extend`, { departure, keepPrice: keep, ...give, ...(moveTo ? { roomId: moveTo.id, allowNotReady: notReady(moveTo.hkStatus) } : {}) })));
    if (r) { setExtended({ nights: r.change.nights, newTotal: r.change.newTotal, movedTo: r.change.movedTo ?? null }); onDone(); } else pre.reload();
  };
  const price = (n: Preview['nights'][number]) => (keep && n.guestPrice ? <><s className="muted">{money(n.price)}</s> → <strong>{money(n.guestPrice)}</strong></> : discounted ? <><s className="muted">{money(n.price)}</s> → <strong>{shown(after(n.price.amount))}</strong></> : money(n.price));
  return (
    <Sheet title={t('ex.title')} onClose={onClose}>
      {extended ? (<div className="stack">
        <p className="ok big" role="status">✓ {t('ex.done', { n: extended.nights })}</p>
        {extended.movedTo && own && <p>{t('ex.moved', { room: extended.movedTo })}</p>}
        <p>{t('ex.newTotal')}: <strong>{money(extended.newTotal)}</strong> <span className="muted small">{t('d.exTax')}</span></p>
        <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
      </div>) : (<div className="stack">
        <p className="muted small">{t('ex.help')}</p>
        <p>{t('ex.now', { date: shortDate(line.departure, locale) })}</p>
        <label>{t('ex.newDeparture')}<input type="date" min={addDays(line.departure, 1)} value={departure} onChange={(e) => setDeparture(e.target.value)} dir="ltr" /></label>
        {ok && !pre.data && !pre.error && <p className="muted" role="status">{t('common.loading')}</p>}
        {ok && pre.error && <ErrorLine code={pre.error.code} detail={pre.error.message} />}
        {pre.data && (<div className="card inner stack" role="status">
          <strong>{t('ex.nights', { n: pre.data.nights.length })}</strong>
          <ul className="plain">{pre.data.nights.map((n) => <li key={n.date} className="row between"><span>{shortDate(n.date, locale)}</span><span dir="ltr">{price(n)}</span></li>)}</ul>
          <div className="row between"><span>{t('ex.extra')}</span><strong>{keep ? money(carry!.subtotal) : discounted ? shown(extraAfter) : money(pre.data.subtotal)}</strong></div>
          <div className="row between"><span>{t('ex.newBill')}</span><strong>{keep ? money(carry!.newTotal) : discounted ? shown(newBillAfter) : money(pre.data.newTotal)}</strong></div>
          <p className="muted small">{t('ex.rateNote')}</p>
          {own?.free && <p className="muted small">{t('ex.roomFree', { room: own.number })}</p>}
        </div>)}
        {own && !own.free && (<>
          <Banner level="ACTION" title={own.conflict ? t('ex.takenBy', { room: own.number, guest: own.conflict.guestName, no: own.conflict.confirmationNo, date: shortDate(own.conflict.from, locale) }) : own.blocked ? t('ex.roomBlocked', { room: own.number }) : t('ex.roomTaken', { room: own.number, date: shortDate(own.conflictFrom ?? '', locale) })}
            action={own.conflict ? <button onClick={() => { const c = own.conflict!; onClose(); navigate(bookingLink(c.reservationId, c.lineId)); }}>{t('ex.openOther')}</button> : undefined}>{own.conflict && own.conflict.status !== 'CHECKED_IN' ? t('ex.takenHelp', { room: own.number }) : null}</Banner>
          {others.length === 0 ? <p className="muted" role="status">{t('ex.noOther')}</p> : (<fieldset className="stack"><legend>{t('ex.moveTo')}</legend>
            {others.map((x) => <label key={x.id} className="check"><input type="radio" name="ex-room" checked={moveTo?.id === x.id} disabled={notReady(x.hkStatus) && !canOverride} onChange={() => setRoom(x.id)} /> <span><strong>{t('d.room')} {x.number}</strong> <RoomState hk={x.hkStatus} />{notReady(x.hkStatus) && !canOverride && <span className="muted small"> {t('ex.cleanFirst')}</span>}</span></label>)}
          </fieldset>)}
        </>)}
        {carry && (<fieldset className="stack"><legend>{t('ex.priceFor')}</legend>
          <label className="check"><input type="radio" name="ex-basis" checked={basis === 'GUEST'} onChange={() => setBasis('GUEST')} /> <span>{t('ex.keepPrice', { price: money(carry.price), rate: money(carry.rate), off: money(carry.discount) })}</span></label>
          <label className="check"><input type="radio" name="ex-basis" checked={basis === 'RATE'} onChange={() => setBasis('RATE')} /> <span>{t('ex.todayRate')}</span></label>
        </fieldset>)}
        {!keep && <><div className="grid2">
          <label>{t('ex.discountKind')}<select value={mode} onChange={(e) => { setMode(e.target.value as 'PCT' | 'OFF'); setPct(''); }}><option value="PCT">{t('ex.kindPct')}</option><option value="OFF">{t('ex.kindOff')}</option></select></label>
          <label>{mode === 'PCT' ? t('ex.discount') : t('ex.discountOff')}<input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="decimal" dir="ltr" placeholder="0" /></label>
        </div>
        {discounted && pre.data!.nights[0] && <p className="ok" role="status">{t('ex.after', { rate: money(pre.data!.nights[0].price), off: mode === 'PCT' ? `${pctNum}%` : shown(Math.round(pctNum * 100)), now: shown(after(pre.data!.nights[0].price.amount)) })}</p>}
        {pctNum > 0 && <DiscountReasonField value={why} onChange={setWhy} />}</>}
        {keep && problem?.code === 'APPROVAL_REQUIRED' ? <p className="error" role="alert">{t('ex.keepAboveLimit', { pct: carry!.discountPct })}</p> : <ErrorLine code={problem?.code} detail={problem?.detail} />}
        <div className="actions"><button className="primary" disabled={!ready} onClick={() => void go()}>{moveTo ? t('ex.confirmMove', { room: moveTo.number, date: shortDate(departure, locale) }) : t('ex.confirm', { date: shortDate(departure, locale) })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
