import { useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { GIcon } from './icons.js';
import { clock, dayMonth, errText, Section, Tag, useOwn } from './kit.js';
import { M } from './Payments.js';
import type { Offers, OfferItem } from './types.js';

/**
 * Phase 2, work package D3, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): offers for the guest's stay (24.01, 01.06). An upgrade to a better
 * room, a late check-out, or an extra at an offer price. Taking one adds it to the booking and the bill; it is paid with the stay, as nothing is paid
 * online here.
 */
export function OffersSection({ token, offers, onDone }: { token: string; offers: Offers; onDone: () => void }) {
  const { t } = useT();
  const [busy, setBusy] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null); const [done, setDone] = useState<string | null>(null);
  const take = async (o: OfferItem) => {
    setBusy(o.id); setErr(null); setDone(null);
    try { await api('POST', `/v1/guest/booking/${token}/offers/${o.id}`); setDone(o.id); onDone(); }
    catch (e) { setErr(errText(t, e)); }
    finally { setBusy(null); }
  };
  return (
    <Section id="bk-upsell" icon="star" title={t('gof.title')} lead={t('gof.lead')} noprint>
      <ul className="bk-upsell">
        {offers.items.map((o) => <Offer key={`${o.id}:${o.lineId}`} o={o} busy={busy === o.id} disabled={!!busy} onTake={() => void take(o)} />)}
      </ul>
      {done && <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{t('gof.done')}</span></p>}
      {err && <p className="err" role="alert">{err}</p>}
      <p className="muted small">{t('gof.payLater')}</p>
    </Section>
  );
}

function Offer({ o, busy, disabled, onTake }: { o: OfferItem; busy: boolean; disabled: boolean; onTake: () => void }) {
  const { t, locale } = useT(); const own = useOwn();
  const when = o.kind === 'UPGRADE' ? t(o.nights === 1 ? 'gof.upgradeOne' : 'gof.upgradeFor', { nights: o.nights, room: own(o.roomType?.name ?? '') })
    : o.kind === 'LATE_CHECKOUT' ? t('gof.lateUntil', { time: clock(o.untilTime ?? '', locale), date: dayMonth(o.day, locale) })
    : t('gof.extraOn', { date: dayMonth(o.day, locale) });
  return (
    <li className={`bk-upsell-item${o.taken ? ' taken' : ''}`}>
      <div className="bk-upsell-text">
        <strong>{own(o.name)}</strong>
        {o.description && <span className="muted">{own(o.description)}</span>}
        <span className="small">{when}</span>
      </div>
      <div className="bk-upsell-price">
        <span><M a={o.price} />{o.per === 'NIGHT' ? <> {t('gof.aNight')}</> : null}</span>
        {(o.per === 'NIGHT' || o.withTax) && <span className="muted small">{t(o.withTax ? 'gof.totalTax' : 'gof.total')} <M a={o.total} /></span>}
        {o.taken ? <Tag tone="ok"><GIcon name="tick" size={14} />{t('gof.taken')}</Tag>
          : <button type="button" className="primary" disabled={disabled} aria-busy={busy || undefined} onClick={onTake}>{t(o.kind === 'UPGRADE' ? 'gof.takeUpgrade' : 'gof.take')}</button>}
      </div>
    </li>
  );
}
