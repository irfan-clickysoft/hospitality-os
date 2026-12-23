import { useEffect } from 'react';
import { useT } from '../i18n/index.js';
import { holdUnsaved } from '../lib/unsaved.js';
import { StatusBadge } from './ds.js';

/** The Save of one part of a page. It says what it saves, and shows when something in that part is typed but not saved yet, so that one part's Save is not taken for another's; leaving the page then asks first. */
export function SaveRow({ label, unsaved, saved, busy, disabled, primary, className = '', onSave }: { label: string; unsaved: boolean; saved: string | null; busy: boolean; disabled?: boolean; primary?: boolean; className?: string; onSave: () => void }) {
  const { t } = useT();
  const ask = t('common.leaveUnsaved');
  useEffect(() => { if (!unsaved) return; const letGo = holdUnsaved(ask); const stop = (e: BeforeUnloadEvent) => e.preventDefault(); window.addEventListener('beforeunload', stop); return () => { letGo(); window.removeEventListener('beforeunload', stop); }; }, [unsaved, ask]);
  return <div className={`actions ${className}`}><button type="button" className={primary ? 'primary' : undefined} disabled={busy || disabled} onClick={onSave}>{label}</button>
    <span role="status">{unsaved ? <StatusBadge tone="warn" icon="alert">{t('common.notSaved')}</StatusBadge> : saved && <StatusBadge tone="ok" icon="check">{saved}</StatusBadge>}</span></div>;
}
