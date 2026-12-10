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
  const [pct, setPct] = useState(''); const [why, setWhy] = useState<DiscountWhy>(noWhy);
  const [extended, setExtended] = useState<{ nights: number; newTotal: Amount } | null>(null); const [discountError, setDiscountError] = useState<string | null>(null);
  const { busy, problem, run } = useAction();
  const ok = departure > line.departure;
  const pre = useLive<Preview>(ok ? `${base}/extend-preview?departure=${departure}` : null, 60_000, `extend-${line.id}-${departure}`);
  const pctNum = pct.trim() === '' ? 0 : Number(pct);
  const pctOk = pct.trim() === '' || (/^\d{1,3}(\.\d{1,2})?$/.test(pct.trim()) && pctNum > 0 && pctNum <= 100);
  const roomOk = !pre.data?.room || pre.data.room.free;
  const ready = ok && !!pre.data && roomOk && pctOk && (pctNum === 0 || !!why.code) && !busy;
  const go = async () => {
    const r = await run(() => api<{ change: { nights: number; newTotal: Amount; firstNewNight: string } }>('POST', `${base}/extend`, { departure }));
    if (!r) return;
    setExtended({ nights: r.change.nights, newTotal: r.change.newTotal }); onDone();
    if (pctNum > 0) {
      try { const d = await api<{ change: { newTotal: Amount } }>('POST', `${base}/stay-discount`, { from: r.change.firstNewNight, kind: 'PCT', value: String(pctNum), reason: whyBody(why) }); setExtended({ nights: r.change.nights, newTotal: d.change.newTotal }); onDone(); }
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
          <ul className="plain">{pre.data.nights.map((n) => <li key={n.date} className="row between"><span>{shortDate(n.date, locale)}</span><span dir="ltr">{money(n.price)}</span></li>)}</ul>
          <div className="row between"><span>{t('ex.extra')}</span><strong>{money(pre.data.subtotal)}</strong></div>
          <div className="row between"><span>{t('ex.newBill')}</span><strong>{money(pre.data.newTotal)}</strong></div>
          <p className="muted small">{t('ex.rateNote')}</p>
          {pre.data.room && <p className={pre.data.room.free ? 'muted small' : 'error'} role={pre.data.room.free ? undefined : 'alert'}>{pre.data.room.free ? t('ex.roomFree', { room: pre.data.room.number }) : pre.data.room.blocked ? t('ex.roomBlocked', { room: pre.data.room.number }) : t('ex.roomTaken', { room: pre.data.room.number, date: shortDate(pre.data.room.conflictFrom ?? '', locale) })}</p>}
        </div>)}
        <label>{t('ex.discount')}<input value={pct} onChange={(e) => setPct(e.target.value)} inputMode="decimal" dir="ltr" placeholder="0" /></label>
        {pctNum > 0 && <DiscountReasonField value={why} onChange={setWhy} />}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ready} onClick={() => void go()}>{t('ex.confirm', { date: shortDate(departure, locale) })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
