import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from './DiscountApproval.js';
import type { Amount, Line } from './types.js';

interface Preview { currentDeparture: string; newDeparture: string; nights: Array<{ date: string; price: Amount }>; subtotal: Amount; previousTotal: Amount; newTotal: Amount; room: { number: string; free: boolean; conflictFrom: string | null; blocked: boolean } | null }

/**
 * Keep a guest who is in the house for more nights. The extra nights are priced at the rates in force now, the guest's own room is kept when it is free for them,
 * and a discount for the extra nights can be given in the same step (it is the stay discount, with the same limits and the same reason).
 */
export function ExtendStaySheet({ reservationId, line, onDone, onClose }: { reservationId: string; line: Line; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const base = `/v1/properties/${property!.id}/reservations/${reservationId}/rooms/${line.id}`;
  const [departure, setDeparture] = useState(addDays(line.departure, 1));
  const [mode, setMode] = useState<'PCT' | 'OFF'>('PCT'); const [pct, setPct] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const [extended, setExtended] = useState<{ nights: number; newTotal: Amount } | null>(null); const [discountError, setDiscountError] = useState<string | null>(null);
  const { busy, problem, run } = useAction();
  const ok = departure > line.departure;
  const pre = useLive<Preview>(ok ? `${base}/extend-preview?departure=${departure}` : null, 60_000, `extend-${line.id}-${departure}`);
  const pctNum = pct.trim() === '' ? 0 : Number(pct);
  const pctOk = pct.trim() === '' || (mode === 'PCT' ? /^\d{1,3}(\.\d{1,2})?$/.test(pct.trim()) && pctNum > 0 && pctNum <= 100 : /^\d{1,9}(\.\d{1,2})?$/.test(pct.trim()) && pctNum > 0);
  const cents = (a: string) => Math.round(Number(a) * 100);
  /** what one extra night costs after the discount, in minor units: the same arithmetic the server does */
  const after = (rate: string): number => { const g = cents(rate); if (!(pctNum > 0 && pctOk)) return g; return mode === 'PCT' ? g - Math.floor((g * Math.round(pctNum * 100)) / 10000) : Math.max(0, g - Math.round(pctNum * 100)); };
  const shown = (minor: number) => money({ amount: (minor / 100).toFixed(2), currency: pre.data?.subtotal.currency ?? 'PKR' });
  const discounted = pctNum > 0 && pctOk && !!pre.data;
  const extraAfter = pre.data ? pre.data.nights.reduce((a, n) => a + after(n.price.amount), 0) : 0;
  const newBillAfter = pre.data ? cents(pre.data.newTotal.amount) - cents(pre.data.subtotal.amount) + extraAfter : 0;
  const roomOk = !pre.data?.room || pre.data.room.free;
  const ready = ok && !!pre.data && roomOk && pctOk && (pctNum === 0 || !!why.code) && !busy;
  const go = async () => {
    const r = await run(() => api<{ change: { nights: number; newTotal: Amount; firstNewNight: string } }>('POST', `${base}/extend`, { departure }));
    if (!r) return;
    setExtended({ nights: r.change.nights, newTotal: r.change.newTotal }); onDone();
    if (pctNum > 0) {
      try { const d = await api<{ change: { newTotal: Amount } }>('POST', `${base}/stay-discount`, { from: r.change.firstNewNight, kind: mode, value: String(pctNum), reason: whyBody(why) }); setExtended({ nights: r.change.nights, newTotal: d.change.newTotal }); onDone(); }
      catch (e) { setDiscountError((e as { code?: string }).code ?? 'generic'); }
    }
  };
  return (
    <Sheet title={t('ex.title')} onClose={onClose}>
      {extended ? (<div className="stack">
        <p className="ok big" role="status">✓ {t('ex.done', { n: extended.nights })}</p>
        {discountError && <p className="error" role="alert">{t('ex.discountFailed', { code: discountError })}</p>}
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
          <ul className="plain">{pre.data.nights.map((n) => <li key={n.date} className="row between"><span>{shortDate(n.date, locale)}</span><span dir="ltr">{discounted ? <><s className="muted">{money(n.price)}</s> → <strong>{shown(after(n.price.amount))}</strong></> : money(n.price)}</span></li>)}</ul>
          <div className="row between"><span>{t('ex.extra')}</span><strong>{discounted ? shown(extraAfter) : money(pre.data.subtotal)}</strong></div>
          <div className="row between"><span>{t('ex.newBill')}</span><strong>{discounted ? shown(newBillAfter) : money(pre.data.newTotal)}</strong></div>
          <p className="muted small">{t('ex.rateNote')}</p>
          {pre.data.room && <p className={pre.data.room.free ? 'muted small' : 'error'} role={pre.data.room.free ? undefined : 'alert'}>{pre.data.room.free ? t('ex.roomFree', { room: pre.data.room.number }) : pre.data.room.blocked ? t('ex.roomBlocked', { room: pre.data.room.number }) : t('ex.roomTaken', { room: pre.data.room.number, date: shortDate(pre.data.room.conflictFrom ?? '', locale) })}</p>}
        </div>)}
        <div className="grid2">
          <label>{t('ex.discountKind')}<select value={mode} onChange={(e) => { setMode(e.target.value as 'PCT' | 'OFF'); setPct(''); }}><option value="PCT">{t('ex.kindPct')}</option><option value="OFF">{t('ex.kindOff')}</option></select></label>
          <label>{mode === 'PCT' ? t('ex.discount') : t('ex.discountOff')}<input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="decimal" dir="ltr" placeholder="0" /></label>
        </div>
        {discounted && pre.data!.nights[0] && <p className="ok" role="status">{t('ex.after', { rate: money(pre.data!.nights[0].price), off: mode === 'PCT' ? `${pctNum}%` : shown(Math.round(pctNum * 100)), now: shown(after(pre.data!.nights[0].price.amount)) })}</p>}
        {pctNum > 0 && <DiscountReasonField value={why} onChange={setWhy} />}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ready} onClick={() => void go()}>{t('ex.confirm', { date: shortDate(departure, locale) })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
