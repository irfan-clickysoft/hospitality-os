import { RelationshipField } from './RegExtras.js';
import { useState } from 'react';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { checkOccupant, formatId, parseRoster, type Matrix, type Occupant } from '../lib/occupants.js';
import { OccupantDocs } from './OccupantDocs.js';
import { IdOnFileOffer, IdOnFileUsed, useIdOnFile } from './IdOnFile.js';
import { Field } from '../ui/ds.js';
import { homeCountry, idTypes, usualId } from '../lib/home.js';

export type { Occupant };
export const blankOccupant = (name = '', foreign = false): Occupant => ({ fullName: name, idType: usualId(foreign), idNumber: '', nationality: foreign ? '' : homeCountry(), idExpiry: '', ageGroup: 'ADULT', guestType: '', docs: {}, foreign: {}, guardian: null, relationship: '' });
/** What is sent for one guest. An ID is sent only when one was entered: children and family members covered by the main guest's ID have none. */
export const occupantBody = (o: Occupant, primary: boolean) => ({ fullName: o.fullName.trim(), isPrimary: primary, ageGroup: o.ageGroup, ...(o.onFile ? { useIdOnFile: true } : o.pre !== undefined ? { fromPreCheckin: o.pre } : o.idNumber.trim() ? { idType: o.idType, idNumber: o.idNumber.trim() } : {}), ...(o.nationality.trim() ? { nationality: o.nationality.trim().toUpperCase() } : {}), ...(o.idExpiry && o.idNumber.trim() ? { idExpiry: o.idExpiry } : {}),
  ...(o.guestType ? { guestType: o.guestType } : {}), documents: o.docs, ...(Object.values(o.foreign).some((v) => v !== '' && v !== false) ? { foreign: Object.fromEntries(Object.entries(o.foreign).filter(([, v]) => v !== '')) } : {}), ...(o.guardian !== null ? { guardianIndex: o.guardian } : {}), ...(!primary && o.relationship.trim() ? { relationship: o.relationship.trim() } : {}) });

/** The registration card: who is staying. Each field is checked as the person leaves it, and the problem is shown next to it. */
export function OccupantsForm({ occupants, onChange, foreign, businessDate, attempted, matrix = null, corporate = false, guestId = null }: { guestId?: string | null; occupants: Occupant[]; onChange: (o: Occupant[]) => void; foreign: boolean; businessDate: string; attempted: boolean; matrix?: Matrix | null; corporate?: boolean }) {
  const { t } = useT(); const onFile = useIdOnFile(guestId);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [roster, setRoster] = useState<string | null>(null); const [skipped, setSkipped] = useState<string[]>([]);
  const addRoster = () => {
    const r = parseRoster(roster ?? '', homeCountry()); setSkipped(r.skipped);
    const kept = occupants.filter((o, i) => i === 0 || o.fullName.trim() || o.idNumber.trim());          // the booking's main guest stays where it is
    if (r.people.length) { onChange([...kept, ...r.people].slice(0, 12)); if (!r.skipped.length) setRoster(null); }
  };
  const set = (i: number, patch: Partial<Occupant>) => onChange(occupants.map((o, k) => (k === i ? { ...o, ...patch } : o)));
  const blur = (i: number, k: string) => setTouched((x) => ({ ...x, [`${i}.${k}`]: true }));
  return (
    <div className="stack">
      {occupants.map((o, i) => {
        const e = checkOccupant(o, i, foreign, businessDate);
        const show = (k: keyof typeof e) => ((attempted || touched[`${i}.${k}`]) && e[k] ? t(e[k]!) : undefined);
        const child = o.ageGroup === 'CHILD';
        return (
          <fieldset key={i} className="guestcard"><legend>{i === 0 ? t('ci.primary') : t('ci.companion', { n: i })}</legend>
            <Field label={t('ci.name')} required error={show('fullName')}>{(p) => <input {...p} value={o.fullName} readOnly={!!o.onFile} onChange={(x) => set(i, { fullName: x.target.value })} onBlur={() => blur(i, 'fullName')} autoComplete="off" />}</Field>
            {i > 0 && <label className="check"><input type="checkbox" checked={child} onChange={(x) => set(i, { ageGroup: x.target.checked ? 'CHILD' : 'ADULT' })} /> {t('ci.child')}</label>}
            {i > 0 && <RelationshipField id={`w${i}`} value={o.relationship} onChange={(v) => set(i, { relationship: v })} />}
            {i === 0 && onFile?.found && !o.onFile && <IdOnFileOffer info={onFile} onUse={() => set(0, { fullName: onFile.fullName ?? o.fullName, idType: onFile.idType ?? o.idType, idNumber: onFile.masked ?? '', nationality: onFile.nationality ?? o.nationality, idExpiry: onFile.expiry ?? '', onFile: true })} />}
            {o.onFile ? <IdOnFileUsed type={o.idType} masked={o.idNumber} onClear={() => set(i, { onFile: false, idNumber: '', idExpiry: '' })} /> : <div className="grid2">
              <Field label={t('ci.idType')} error={show('idType')}>{(p) => <select {...p} value={o.idType} onChange={(x) => set(i, { idType: x.target.value })} onBlur={() => blur(i, 'idType')}>{idTypes().map((x) => <option key={x} value={x}>{t(`ci.id.${x}` as Key)}</option>)}</select>}</Field>
              <Field label={t('ci.idNumber')} required={i === 0} hint={i === 0 ? (o.idType === 'CNIC' ? t('ci.cnicHint') : undefined) : child ? t('ci.h.childNoId') : t('ci.h.sharedId')} error={show('idNumber')}>
                {(p) => <input {...p} value={o.idNumber} dir="ltr" inputMode={o.idType === 'CNIC' || o.idType === 'NICOP' ? 'numeric' : 'text'} placeholder={o.idType === 'CNIC' ? '35202-1234567-1' : ''}
                  onChange={(x) => set(i, { idNumber: x.target.value })} onBlur={() => { set(i, { idNumber: formatId(o.idType, o.idNumber) }); blur(i, 'idNumber'); }} />}
              </Field>
            </div>}
            <div className="grid2">
              <Field label={t('ci.nationality')} required={i === 0} error={show('nationality')}>{(p) => <input {...p} value={o.nationality} maxLength={2} onChange={(x) => set(i, { nationality: x.target.value.toUpperCase() })} onBlur={() => blur(i, 'nationality')} dir="ltr" placeholder={homeCountry()} />}</Field>
              {o.idType === 'PASSPORT' && o.idNumber.trim() !== '' && <Field label={t('ci.expiry')} error={show('idExpiry')}>{(p) => <input {...p} type="date" value={o.idExpiry} onChange={(x) => set(i, { idExpiry: x.target.value })} onBlur={() => blur(i, 'idExpiry')} dir="ltr" />}</Field>}
            </div>
            <OccupantDocs index={i} all={occupants} matrix={matrix} corporate={corporate} onChange={(patch) => set(i, patch)} />
            {i > 0 && <button type="button" className="link" onClick={() => onChange(occupants.filter((_, k) => k !== i).map((x) => ({ ...x, guardian: x.guardian === null ? null : x.guardian === i ? null : x.guardian > i ? x.guardian - 1 : x.guardian })))}>{t('ci.remove')}</button>}
          </fieldset>
        );
      })}
      <div className="row">
        <button type="button" onClick={() => onChange([...occupants, blankOccupant('', foreign)])}>{t('ci.addGuest')}</button>
        <button type="button" onClick={() => setRoster(roster === null ? '' : null)}>{t('ci.pasteList')}</button>
      </div>
      {roster !== null && (
        <div className="card inner stack">
          <label>{t('ci.rosterLabel')}<textarea rows={5} value={roster} onChange={(e) => setRoster(e.target.value)} dir="ltr" placeholder={t('ci.rosterEx')} /></label>
          <p className="muted small">{t('ci.rosterHelp')}</p>
          {skipped.length > 0 && <p className="error" role="alert">{t('ci.rosterSkipped', { n: skipped.length })}: {skipped.join(' | ')}</p>}
          <div className="actions"><button type="button" className="primary" disabled={!roster.trim()} onClick={addRoster}>{t('ci.rosterAdd')}</button></div>
        </div>)}
      {foreign && <p className="muted small">{t('ci.foreignNote')}</p>}
    </div>
  );
}
