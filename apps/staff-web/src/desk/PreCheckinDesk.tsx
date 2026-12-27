import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import type { ReservationDetail } from './types.js';

export type PreView = { sent: false } | {
  sent: true; at: string; firstAt: string; usedAt: string | null; checked?: { at: string; by: string | null } | null; arrivalTime: string | null; purposeOfVisit: string | null; note: string | null;
  guests: Array<{ index: number; fullName: string; ageGroup: 'ADULT' | 'CHILD'; nationality: string | null; idType: string | null; idMasked: string | null; idExpiry: string | null; relationship: string | null; hasId: boolean }>;
  files: Array<{ id: string; guestIndex: number | null; side: string; contentType: string }>;
};

/** The guest sent their details before arriving: who is coming, their IDs (shown masked) and photos of the cards. One tap fills the card; the desk still checks each card in hand. */
export function PreCheckinOffer({ data, reservationId, onUse }: { data: Extract<PreView, { sent: true }>; reservationId: string; onUse: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const when = new Date(data.at).toLocaleString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const file = (id: string) => `/v1/properties/${property!.id}/reservations/${reservationId}/pre-checkin/files/${id}`;
  return (
    <div className="card inner stack" role="group" aria-label={t('pci.title')}>
      <div className="row between wrap"><strong>{t('pci.title')}</strong><span className="muted small">{t('pci.sentAt', { when })}</span></div>
      <ul className="plain small">{data.guests.map((g) => (
        <li key={g.index}>{g.fullName}{g.ageGroup === 'CHILD' ? ` · ${t('ci.child')}` : ''}{g.relationship ? ` · ${g.relationship}` : ''}{g.idType ? ` · ${t(`ci.id.${g.idType}` as Key)} ` : ''}{g.idMasked && <span dir="ltr">{g.idMasked}</span>}{g.nationality ? ` · ${g.nationality}` : ''}
          {can('frontdesk.check_in') && data.files.filter((f) => f.guestIndex === g.index).map((f) => <a key={f.id} className="link" style={{ marginInlineStart: 8 }} href={file(f.id)} target="_blank" rel="noreferrer">{t(`pci.side.${f.side}` as Key)}</a>)}
        </li>))}</ul>
      {(data.arrivalTime || data.purposeOfVisit) && <p className="small">{[data.arrivalTime ? t('pci.arriving', { time: data.arrivalTime }) : null, data.purposeOfVisit].filter(Boolean).join(' · ')}</p>}
      <p className="hint">{t('pci.checkCards')}</p>
      <div className="actions"><button type="button" className="primary" onClick={onUse}>{t('pci.use')}</button></div>
    </div>
  );
}

/** What replaces the ID fields for a person taken from the guest's details: the number stays on the server. */
export function PreIdUsed({ type, masked, onClear }: { type: string; masked: string; onClear: () => void }) {
  const { t } = useT();
  return <p className="row between wrap" role="status"><span>✓ {t('pci.used', { type: t(`ci.id.${type}` as Key) })} <span dir="ltr">{masked}</span></span><button type="button" className="link" onClick={onClear}>{t('ci.enterOther')}</button></p>;
}

/**
 * Phase 2, D3 slice 2: on the booking, what the guest sent before arriving, and the desk's mark that it was looked at and agrees with the ID photos.
 * Where the branch offers self check-in, the mark is what lets the guest check in on their booking page. New details from the guest take it off.
 */
export function PreCheckinBlock({ r }: { r: ReservationDetail }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const base = `/v1/properties/${property!.id}/reservations/${r.id}/pre-checkin`;
  const pre = useLive<PreView>(base, 120_000);
  if (!pre.data?.sent || pre.data.usedAt || r.status !== 'CONFIRMED') return null;
  const d = pre.data; const may = can('frontdesk.check_in');
  const file = (id: string) => `${base}/files/${id}`;
  const mark = async (on: boolean) => { if (await a.run(() => api(on ? 'PUT' : 'DELETE', `${base}/checked`))) pre.reload(); };
  return (<section className="block" aria-labelledby="h-pre"><h2 id="h-pre">{t('pci.title')}</h2>
    <p className="muted small">{t('pci.sentAt', { when: dateTime(d.at, locale, property!.timezone) })}</p>
    <ul className="plain small">{d.guests.map((g) => (
      <li key={g.index}>{g.fullName}{g.ageGroup === 'CHILD' ? ` · ${t('ci.child')}` : ''}{g.idType ? ` · ${t(`ci.id.${g.idType}` as Key)} ` : ''}{g.idMasked && <span dir="ltr">{g.idMasked}</span>}{g.nationality ? ` · ${g.nationality}` : ''}
        {may && d.files.filter((f) => f.guestIndex === g.index).map((f) => <a key={f.id} className="link" style={{ marginInlineStart: 8 }} href={file(f.id)} target="_blank" rel="noreferrer">{t(`pci.side.${f.side}` as Key)}</a>)}
      </li>))}</ul>
    {d.checked ? <p className="okbox" role="status">✓ {t('pci.checkedBy', { who: d.checked.by ?? '—', when: dateTime(d.checked.at, locale, property!.timezone) })}</p> : <p className="hint">{t('pci.checkHint')}</p>}
    <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    {may && <div className="actions">{d.checked ? <button type="button" disabled={a.busy} onClick={() => void mark(false)}>{t('pci.uncheck')}</button>
      : <button type="button" className="primary" disabled={a.busy || !d.guests[0]?.hasId} onClick={() => void mark(true)}>{t('pci.check')}</button>}</div>}
  </section>);
}
