import { useEffect, type ReactNode } from 'react';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';

export const Spinner = () => { const { t } = useT(); return <p className="muted center" role="status">{t('common.loading')}</p>; };
export const Empty = ({ text }: { text: string }) => <p className="muted center empty">{text}</p>;
export const ErrorLine = ({ code, detail }: { code?: string; detail?: string }) => { const { err, t } = useT(); if (!code) return null; const known = err(code); return <p className="error" role="alert">{known === t('err.generic') && detail ? detail : known}</p>; };
/** One state for "what went wrong" that keeps the server's message as a fallback. */
export interface Problem { code: string; detail?: string; /** anything more the server said, e.g. which booking is in the way */ body?: Record<string, unknown> }
export const problemOf = (e: unknown): Problem => (e instanceof Error && 'code' in e ? { code: String((e as { code: unknown }).code), detail: (e as Error).message } : { code: 'generic' });

export function Chip({ active, onClick, children }: { active?: boolean; onClick?: () => void; children: ReactNode }) {
  return <button type="button" className={`chip${active ? ' on' : ''}`} onClick={onClick} aria-pressed={!!active}>{children}</button>;
}
/** Status badges always show a word as well as a colour. */
export function Badge({ tone, children }: { tone: 'dirty' | 'cleaning' | 'clean' | 'inspected' | 'urgent' | 'high' | 'neutral' | 'warn'; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}
export const hkTone = (s: string) => (s === 'DIRTY' ? 'dirty' : s === 'CLEANING' || s === 'PICKUP' ? 'cleaning' : s === 'INSPECTED' ? 'inspected' : 'clean') as 'dirty' | 'cleaning' | 'inspected' | 'clean';
/** A room that is not ready for a guest: dirty, being cleaned, or waiting for a touch-up. */
export const hkNotReady = (s: string | null | undefined) => s === 'DIRTY' || s === 'CLEANING' || s === 'PICKUP';
export const HkBadge = ({ status }: { status: string }) => { const { t } = useT(); return <Badge tone={hkTone(status)}>{t(`hk.${status}` as Key)}</Badge>; };
export const PriorityBadge = ({ p }: { p: number }) => { const { t } = useT(); return p <= 2 ? <Badge tone={p === 1 ? 'urgent' : 'high'}>{t(`priority.${p}` as Key)}</Badge> : null; };

/** Bottom sheet (full width on a phone). Escape and the backdrop close it. With `sticky` (forms that take a while to fill in) only the ✕ closes it, so a stray click or key press outside cannot throw the form away. */
export function Sheet({ title, onClose, children, wide, sticky }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean; sticky?: boolean }) {
  const { t } = useT();
  useEffect(() => { if (sticky) return; const f = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', f); return () => window.removeEventListener('keydown', f); }, [onClose, sticky]);
  return (
    <div className="sheet-wrap" role="dialog" aria-modal="true" aria-label={title}>
      {sticky ? <div className="sheet-backdrop" aria-hidden="true" /> : <button className="sheet-backdrop" aria-label={t('common.close')} onClick={onClose} />}
      <div className={`sheet${wide ? ' wide' : ''}`}><div className="sheet-head"><h2>{title}</h2><button className="icon" onClick={onClose} aria-label={t('common.close')}>✕</button></div>{children}</div>
    </div>
  );
}
