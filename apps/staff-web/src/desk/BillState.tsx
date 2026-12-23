import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { isZero, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { isOpenRequest } from './RefundRequests.js';
import type { FolioView, ReservationDetail } from './types.js';

/** Whether the bill is closed, and the way back in: a closed bill takes no changes until someone who may correct bills reopens it. Once everyone has left, a settled bill can be closed here. */
export function BillState({ f, r, onChanged }: { f: FolioView; r: ReservationDetail; onChanged: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const [reopening, setReopening] = useState(false);
  const { busy, problem, run } = useAction();
  const folio = f.folio;
  if (!folio) return null;
  if (folio.status === 'CLOSED') return (
    <div className="card inner row between bill-state">
      <span>{folio.closedAt ? t('fo.billClosedOn', { date: shortDate(folio.closedAt.slice(0, 10), locale) }) : t('fo.billClosed')}</span>
      {can('folio.adjust') && <button onClick={() => setReopening(true)}>{t('fo.reopen')}</button>}
      {reopening && <ReopenSheet folioId={folio.id} onDone={onChanged} onClose={() => setReopening(false)} />}
    </div>);
  if (folio.status !== 'OPEN' || r.status !== 'CHECKED_OUT' || (f.requests ?? []).some(isOpenRequest)) return null;
  if (!isZero(folio.balance)) return <p className="muted small bill-state">{t('fo.openOwing')}</p>;
  const close = async () => { if (await run(() => api('POST', `/v1/properties/${property!.id}/folios/${folio.id}/close`))) onChanged(); };
  return (
    <div className="card inner stack bill-state">
      <div className="row between"><span>{t('fo.settledOpen')}</span>{(can('folio.post') || can('folio.adjust')) && <button className="primary" disabled={busy} onClick={() => void close()}>{t('fo.closeBill')}</button>}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>);
}

function ReopenSheet({ folioId, onDone, onClose }: { folioId: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const withStepUp = useStepUp();
  const [reason, setReason] = useState('');
  const { busy, problem, run } = useAction();
  const go = async () => { if (await run(() => withStepUp(() => api('POST', `/v1/properties/${property!.id}/folios/${folioId}/reopen`, { reason: reason.trim() })))) { onDone(); onClose(); } };
  return (
    <Sheet title={t('fo.reopen')} onClose={onClose}>
      <p className="muted small">{t('fo.reopenHelp')}</p>
      <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus maxLength={300} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || reason.trim().length < 3} onClick={() => void go()}>{t('fo.reopen')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>);
}
