import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { DiscountReasonField, noWhy, whyBody, type DiscountWhy } from './DiscountApproval.js';
import type { Line } from './types.js';

type Kind = 'PCT' | 'PRICE' | 'RAISE' | 'REMOVE';
const minor = (s: string | undefined) => Math.round(Number(s ?? '0') * 100);
const amountOk = (v: string) => /^\d{1,9}(\.\d{1,2})?$/.test(v.trim());

/**
 * A checked-in guest asks for a better price from a night onwards (say, from the second day of six): every night from then to departure gets
 * the same percentage off, or the same agreed price. It replaces the discount those nights had; "take the discount off" undoes a mistake.
 * Nights already on the bill are not changed here: they are corrected on the bill (Discount / Reverse on the line).
 */
export function StayDiscountSheet({ reservationId, line, businessDate, onDone, onClose }: { reservationId: string; line: Line; businessDate: string; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const open = line.nightPrices.filter((n) => n.date >= businessDate);
  const [from, setFrom] = useState(open[0]?.date ?? businessDate);
  const [kind, setKind] = useState<Kind>('PCT'); const [value, setValue] = useState('');
  const [why, setWhy] = useState<DiscountWhy>(noWhy); const [note, setNote] = useState('');
  const [done, setDone] = useState<{ newTotal: { amount: string; currency: string }; nights: number } | null>(null);
  const { busy, problem, run } = useAction();
  const currency = line.total.currency;

  // what the stay would cost: the same arithmetic as the server (percent rounded down to the paisa; an agreed price is per night)
  const preview = useMemo(() => {
    const nights = line.nightPrices.filter((n) => n.date >= from);
    if (!nights.length) return null;
    const v = value.trim();
    if (kind === 'PCT' && (!amountOk(v) || Number(v) <= 0 || Number(v) > 100)) return null;
    if (kind === 'RAISE' && (!amountOk(v) || Number(v) <= 0 || Number(v) > 300)) return null;
    if (kind === 'PRICE' && (!amountOk(v) || Number(v) <= 0)) return null;
    let change = 0; let raises = false;
    for (const n of nights) {
      const gross = minor(n.gross ?? n.total); const now = minor(n.total);
      // the total the night should come to: below the rate it is a discount, above it the room charge goes up (the same arithmetic as the server)
      const target = kind === 'REMOVE' ? gross : kind === 'PCT' ? gross - Math.floor((gross * Math.round(Number(v) * 100)) / 10000) : kind === 'RAISE' ? now + Math.floor((now * Math.round(Number(v) * 100)) / 10000) : minor(v);
      if (target > gross) raises = true;
      change += target - now;
    }
    return { nights: nights.length, newTotal: (minor(line.total.amount) + change) / 100, change: change / 100, raises };
  }, [line, from, kind, value]);

  const needsManager = !!preview?.raises && !can('reservation.override_rate');
  const ready = !!preview && !needsManager && (kind === 'REMOVE' ? note.trim().length >= 3 : !!why.code);
  const go = async () => {
    const body = { from, kind: kind === 'REMOVE' ? 'PCT' : kind === 'RAISE' ? 'RAISE_PCT' : kind, value: kind === 'REMOVE' ? '0' : value.trim(), reason: kind === 'REMOVE' ? { code: 'OTHER', note: note.trim() } : whyBody(why) };
    const r = await run(() => api<{ change: { newTotal: { amount: string; currency: string }; nights: number } }>('POST', `/v1/properties/${property!.id}/reservations/${reservationId}/rooms/${line.id}/stay-discount`, body));
    if (r) { setDone(r.change); onDone(); }
  };

  return (
    <Sheet title={t('snd.title')} onClose={onClose}>
      {done ? (<>
        <p className="ok big" role="status">✓ {t('snd.done', { n: done.nights })}</p>
        <p>{t('snd.newTotal')}: <strong>{money(done.newTotal)}</strong> <span className="muted small">{t('d.exTax')}</span></p>
        <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
      </>) : !open.length ? (<>
        <p>{t('snd.noneLeft')}</p>
        <div className="actions"><button onClick={onClose}>{t('common.close')}</button></div>
      </>) : (<>
        <p className="muted small">{t('snd.help')}</p>
        <label>{t('snd.from')}<select value={from} onChange={(e) => setFrom(e.target.value)}>
          {open.map((n) => <option key={n.date} value={n.date}>{shortDate(n.date, locale)} · {money({ amount: n.total, currency })}{n.discount && n.discount !== '0.00' ? ` (${t('snd.hasDiscount')})` : ''}</option>)}</select></label>
        <label>{t('snd.how')}<select value={kind} onChange={(e) => { setKind(e.target.value as Kind); setValue(''); }}>
          <option value="PCT">{t('ng.pct')}</option><option value="PRICE">{t('snd.price')}</option><option value="RAISE">{t('snd.raise')}</option><option value="REMOVE">{t('snd.remove')}</option></select></label>
        {kind !== 'REMOVE' && <label>{kind === 'PCT' ? t('ng.valuePct') : kind === 'RAISE' ? t('snd.valueRaise') : t('snd.valuePrice')}
          <input value={value} onChange={(e) => setValue(e.target.value)} inputMode="decimal" dir="ltr" placeholder={kind === 'PCT' || kind === 'RAISE' ? '10' : '9000'} /></label>}
        {(kind === 'PRICE' || kind === 'RAISE') && <p className="muted small">{t('snd.raiseNote')}</p>}
        {kind === 'REMOVE' ? <label>{t('snd.why')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label> : <DiscountReasonField value={why} onChange={setWhy} />}
        {preview && (
          <div className="card inner stack" role="status">
            <div className="row between"><span>{t('snd.nights', { n: preview.nights })}</span><strong className="big">{money({ amount: preview.newTotal.toFixed(2), currency })}</strong></div>
            <p className="small">{t('snd.was')}: <span dir="ltr">{money(line.total)}</span> · {t('snd.change')}: <span dir="ltr">{money({ amount: preview.change.toFixed(2), currency })}</span></p>
            {needsManager && <p className="error small" role="alert">{t('snd.needsManager')}</p>}
          </div>)}
        <p className="muted small">{t('snd.billNote')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || !ready} onClick={() => void go()}>{kind === 'REMOVE' ? t('snd.goRemove') : kind === 'PCT' ? t('snd.go') : t('snd.goPrice')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </>)}
    </Sheet>
  );
}
