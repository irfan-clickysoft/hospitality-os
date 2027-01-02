import { useT } from '../i18n/index.js';
import { Field } from '../ui/ds.js';

export interface Address { line: string | null; city: string | null; region: string | null; postalCode: string | null; country: string | null }
export type AddressForm = Record<keyof Address, string>;
export const addressForm = (a: Address | null | undefined): AddressForm => ({ line: a?.line ?? '', city: a?.city ?? '', region: a?.region ?? '', postalCode: a?.postalCode ?? '', country: a?.country ?? '' });
/** What to send: null when nothing is filled in, and no country code until it has both letters. */
export const addressBody = (f: AddressForm): Address | null => {
  const a = { line: f.line.trim() || null, city: f.city.trim() || null, region: f.region.trim() || null, postalCode: f.postalCode.trim() || null, country: /^[A-Z]{2}$/.test(f.country) ? f.country : null };
  return Object.values(a).some(Boolean) ? a : null;
};

/** Where a guest lives: every part may be left empty. */
export function AddressFields({ value, disabled, onChange }: { value: AddressForm; disabled?: boolean; onChange: (patch: Partial<AddressForm>) => void }) {
  const { t } = useT();
  return (
    <fieldset className="stack" disabled={disabled}>
      <legend>{t('addr.title')}</legend>
      <Field label={t('addr.line')}>{(p) => <input {...p} value={value.line} maxLength={200} autoComplete="off" onChange={(e) => onChange({ line: e.target.value })} />}</Field>
      <div className="grid2">
        <Field label={t('addr.city')}>{(p) => <input {...p} value={value.city} maxLength={100} autoComplete="off" onChange={(e) => onChange({ city: e.target.value })} />}</Field>
        <Field label={t('addr.region')}>{(p) => <input {...p} value={value.region} maxLength={100} autoComplete="off" onChange={(e) => onChange({ region: e.target.value })} />}</Field>
        <Field label={t('addr.postal')}>{(p) => <input {...p} dir="ltr" value={value.postalCode} maxLength={20} autoComplete="off" onChange={(e) => onChange({ postalCode: e.target.value })} />}</Field>
        <Field label={t('addr.country')}>{(p) => <input {...p} dir="ltr" value={value.country} maxLength={2} autoComplete="off" onChange={(e) => onChange({ country: e.target.value.replace(/[^A-Za-z]/g, '').toUpperCase() })} />}</Field>
      </div>
    </fieldset>
  );
}
