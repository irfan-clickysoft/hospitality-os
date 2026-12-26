import type { ReactNode } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import type { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Banner, InlineConfirm } from '../ui/ds.js';
import type { Amount } from './types.js';

/** Food from the kitchen as the check-out sees it: not on the bill yet. */
export interface WaitingFood { id: string; number: string; room: string; what: string; total: Amount }
export interface OpenOrder extends WaitingFood { status: 'NEW' | 'PREPARING' | 'READY' }

/** The guest is leaving and nobody marked these orders as handed over, so they are not on the bill. The front desk says for each one what became of it: the guest had it, or (`canDrop`) it never came. */
export function OpenFood({ items, title, children, canDrop, busy, offline, run, onChanged }: { items: OpenOrder[]; title: string; children: ReactNode; canDrop?: boolean; busy: boolean; offline?: boolean; run: ReturnType<typeof useAction>['run']; onChanged: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  if (items.length === 0) return null;
  const say = async (o: OpenOrder, body: { had: true } | { had: false; reason: string }) => { await run(() => api('POST', `/v1/properties/${property!.id}/fnb/orders/${o.id}/at-check-out`, body)); onChanged(); };   // also after a refusal: somebody else may have answered in the meantime
  return (
    <Banner level="ACTION" title={title}>
      <p>{children}</p>
      <ul className="plain openfood">{items.map((x) => (
        <li key={x.id} aria-label={x.what}>
          <span><strong>{x.what}</strong> · <strong dir="ltr">{money(x.total)}</strong> <span className="muted small">{t('d.room')} {x.room} · {t(`kt.s.${x.status}` as Key)} · <span dir="ltr">{x.number}</span></span></span>
          <div className="row wrap">
            <button className="primary" disabled={busy || offline} onClick={() => void say(x, { had: true })}>{t('co.hadIt')}</button>
            {canDrop && <InlineConfirm trigger={t('co.notDelivered')} consequence={t('co.notDeliveredText')} confirmLabel={t('co.notDeliveredConfirm')} needReason busy={busy || offline} tone="danger" onConfirm={(reason) => void say(x, { had: false, reason })} />}
          </div>
        </li>))}</ul>
    </Banner>
  );
}
