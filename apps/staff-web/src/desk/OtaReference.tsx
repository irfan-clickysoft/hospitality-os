import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { ErrorLine, type Problem } from '../ui/kit.js';
import { navigate } from '../shell/router.js';
import { useAuth } from '../state.js';
import type { ReservationDetail } from './types.js';

/** What went wrong; when the OTA reference already belongs to another booking, which one, with a button that opens it. */
export function ReferenceProblem({ problem, onOpen }: { problem: Problem | null; onOpen: (id: string) => void }) {
  const { t } = useT();
  const other = problem?.code === 'OTA_REFERENCE_EXISTS' ? (problem.body?.existing as { id: string; confirmationNo: string; guest: string } | undefined) : undefined;
  if (!other) return <ErrorLine code={problem?.code} detail={problem?.detail} />;
  return (
    <div className="warnbox stack" role="alert"><span>{t('bk.refExists', { no: other.confirmationNo, guest: other.guest })}</span>
      <div className="actions"><button type="button" onClick={() => onOpen(other.id)}>{t('bk.refOpen', { no: other.confirmationNo })}</button></div></div>
  );
}

/** The OTA's own number for this booking. Saved with a button, not while typing: half a number could belong to another booking. */
export function OtaReference({ r, onSaved }: { r: ReservationDetail; onSaved: () => void }) {
  const { t } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction();
  const [ref, setRef] = useState(r.externalRef ?? '');
  useEffect(() => { setRef(r.externalRef ?? ''); }, [r.externalRef]);
  if (!r.source.startsWith('OTA_') && !r.externalRef) return null;
  const save = () => run(async () => { await api('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { externalRef: ref.trim() || null, version: r.version }); onSaved(); });
  const changed = ref.trim() !== (r.externalRef ?? '');
  return (
    <section className="block" aria-label={t('bk.extRef')}>
      <div className="field"><label htmlFor="n-ref">{t('bk.extRef')}</label>
        {can('reservation.modify')
          ? <div className="row"><input id="n-ref" value={ref} maxLength={80} onChange={(e) => setRef(e.target.value)} dir="ltr" />{changed && <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{t('common.save')}</button>}</div>
          : <p id="n-ref" className="readonly" dir="ltr">{r.externalRef ?? t('common.none')}</p>}
      </div>
      <ReferenceProblem problem={problem} onOpen={(id) => navigate(`/reservations/${id}`)} />
    </section>
  );
}
