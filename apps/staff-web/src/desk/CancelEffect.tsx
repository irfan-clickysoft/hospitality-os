import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { cancelReading } from '../lib/cancel-payment.js';
import { isNegative, isZero, money } from '../lib/format.js';
import type { Amount, CancelFacts } from './types.js';

/**
 * What cancelling a payment will do, for whoever decides it. The count of a closed drawer is the best evidence there is of whether the cash was ever
 * received, so it is shown both ways: the difference as it stands, and without this payment.
 */
export function CancelEffect({ c }: { c: CancelFacts }) {
  const { t } = useT();
  if (!c.can) return <p className="warnbox small" role="note">{t(`err.${c.why ?? 'NOT_VOIDABLE'}` as Key)}</p>;
  const d = c.drawer;
  const diff = (a: Amount) => isZero(a) ? <strong className="ok">{t('vp.match')}</strong> : <strong className="error">{t(isNegative(a) ? 'vp.short' : 'vp.over', { amount: money({ ...a, amount: a.amount.replace('-', '') }) })}</strong>;
  const reading = d ? cancelReading(d.difference.amount, d.differenceAfter.amount) : null;
  return (<>
    {c.reopensBill && <p className="warnbox small" role="note">{t('vp.reopens', { amount: money(c.balanceAfter) })}</p>}
    {d && <div className="card inner stack small vp-drawer">
      <span>{t('vp.drawer', { register: d.register, cashier: d.cashier })}</span>
      <div className="row between"><span>{t('vp.now')}</span>{diff(d.difference)}</div>
      <div className="row between"><span>{t('vp.after')}</span>{diff(d.differenceAfter)}</div>
      {reading === 'fits' && <span className="muted">{t('vp.fits')}</span>}
      {reading === 'doubt' && <p className="warnbox" role="note">{t('vp.doubt')}</p>}
      {d.reviewed && <span className="muted">{t('vp.recheck')}</span>}
    </div>}
  </>);
}
