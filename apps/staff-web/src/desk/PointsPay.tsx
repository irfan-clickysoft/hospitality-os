import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, newKey } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import type { Amount } from './types.js';

/** What the bill's guest may pay with loyalty points (D9 slice 3), and the points already used on it. */
export interface BillPoints {
  reason: 'PROGRAMME_OFF' | 'NO_POINT_VALUE' | 'NOT_A_MEMBER' | 'MEMBERSHIP_CLOSED' | 'OTHER_CURRENCY' | 'BILL_NOT_OPEN' | null;
  member: { id: string; memberNo: string } | null; points: number; pointValue: Amount | null; owed: Amount; most: number; mostWorth: Amount | null;
  used: Array<{ id: string; points: number; amount: Amount; at: string; by: string | null; memberNo: string; givenBack: boolean }>;
}

/** The points a bill could use: asked once when the payment sheet opens. Nothing is offered while the guest is no member and no points were used. */
export function useBillPoints(path: string | null) {
  const p = useLive<BillPoints>(path, 120_000);
  const offered = !!p.data && (!!p.data.member || p.data.used.length > 0);
  return { ...p, offered };
}

/**
 * Phase 2 D9 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): the member pays part of the bill with points, at the value the programme gives one
 * point. The key is made once per opening, so a double tap never spends them twice. Points used here go back only with the right to cancel payments.
 */
export function PointsPay({ path, data, onDone, onPaid }: { path: string; data: BillPoints; onDone: () => void; onPaid: () => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const key = useMemo(newKey, []);
  const a = useAction(); const back = useAction(); const withStepUp = useStepUp();
  const [points, setPoints] = useState(data.most > 0 ? String(data.most) : '');
  const [note, setNote] = useState('');
  const [giving, setGiving] = useState<string | null>(null); const [reason, setReason] = useState('');
  const n = Number(points);
  const num = (x: number) => new Intl.NumberFormat(intlTag(locale)).format(x);
  const worth = data.pointValue && Number.isInteger(n) && n > 0 ? { amount: (Math.round(Number(data.pointValue.amount) * n * 100) / 100).toFixed(2), currency: data.pointValue.currency } : null;
  const ok = Number.isInteger(n) && n >= 1 && n <= data.most;
  const pay = async () => { if (await a.run(() => api('POST', path, { points: n, ...(note.trim() ? { note: note.trim() } : {}) }, { 'idempotency-key': key }))) onPaid(); };
  const giveBack = async (id: string) => {
    if (await back.run(() => withStepUp(() => api('POST', path.replace(/\/(folios|reservations)\/[^/]+\/points$/, `/loyalty/points/${id}/give-back`), { reason: reason.trim() })))) { setGiving(null); setReason(''); onDone(); }
  };
  return (
    <div className="stack" data-points-pay>
      {data.member && <p className="small" data-points-member={data.member.memberNo}><span dir="ltr"><strong>{data.member.memberNo}</strong></span> · {t('pts.held', { n: num(data.points) })}{data.pointValue ? ` · ${t('pts.value', { amount: money(data.pointValue) })}` : ''}</p>}
      {data.reason ? <p className="muted small" data-points-reason={data.reason}>{t(`pts.reason.${data.reason}` as Key)}</p>
        : data.most === 0 ? <p className="muted small">{data.points === 0 ? t('pts.none') : t('pts.nothingOwed')}</p> : (<>
          <p className="small">{t('pts.most', { n: num(data.most), amount: money(data.mostWorth!) })}</p>
          <label>{t('pts.points')}<input inputMode="numeric" dir="ltr" value={points} autoFocus onChange={(e) => setPoints(e.target.value.replace(/\D/g, ''))} /></label>
          {worth && <p><strong>{t('pts.worth', { amount: money(worth) })}</strong></p>}
          <label>{t('common.note')} ({t('common.optional')})<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || !ok} onClick={() => void pay()}>{t('pts.pay')}</button></div>
        </>)}
      {data.used.length > 0 && (
        <div className="stack" data-points-used>
          <h4>{t('pts.used')}</h4>
          <ErrorLine code={back.problem?.code} detail={back.problem?.detail} />
          <ul className="plain small">{data.used.map((u) => (
            <li key={u.id} className={u.givenBack ? 'struck' : ''} data-points-used-line={u.givenBack ? 'back' : 'kept'}>
              {t('pts.usedLine', { n: num(u.points), amount: money(u.amount) })}<span className="muted"> · {u.memberNo}{u.by ? ` · ${u.by}` : ''}{u.givenBack ? ` · ${t('loy.givenBack')}` : ''}</span>
              {!u.givenBack && can('payment.void') && !data.reason?.startsWith('BILL') && (giving === u.id ? (
                <div className="row wrap">
                  <label>{t('loy.giveBackReason')}<input value={reason} maxLength={300} autoFocus onChange={(e) => setReason(e.target.value)} /></label>
                  <button className="small" disabled={back.busy || reason.trim().length < 3} onClick={() => void giveBack(u.id)}>{t('loy.giveBack')}</button>
                  <button className="small" onClick={() => { setGiving(null); setReason(''); }}>{t('common.cancel')}</button>
                </div>
              ) : <> <button className="small" aria-label={t('loy.giveBackOf', { n: num(u.points) })} onClick={() => { setGiving(u.id); setReason(''); }}>{t('loy.giveBack')}</button></>)}
            </li>))}</ul>
        </div>)}
    </div>
  );
}
