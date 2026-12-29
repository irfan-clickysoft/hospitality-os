import type { Key } from '../i18n/en.js';

/** An hour of the morning as people say it: "05:00" → "5 AM", and midnight by name. */
export function hourText(t: (k: Key, v?: Record<string, string | number>) => string, hhmm: string | number): string {
  const h = typeof hhmm === 'number' ? hhmm : Number(hhmm.slice(0, 2));
  return h === 0 ? t('nra.midnight') : t('nra.am', { h });
}
