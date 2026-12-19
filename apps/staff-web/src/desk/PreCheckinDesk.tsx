import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAuth } from '../state.js';

export type PreView = { sent: false } | {
  sent: true; at: string; firstAt: string; usedAt: string | null; arrivalTime: string | null; purposeOfVisit: string | null; note: string | null;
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
