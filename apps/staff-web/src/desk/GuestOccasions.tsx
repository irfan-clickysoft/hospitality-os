import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): special occasions (14.10) on the guest's profile. When a date falls
 * in a stay, the desk gets a task a few days before the guest arrives and an alert at check-in. Guests can add their own on the booking page.
 */
interface Occasion { id: string; kind: 'BIRTHDAY' | 'ANNIVERSARY' | 'OTHER'; month: number; day: number; year: number | null; note: string | null; source: 'STAFF' | 'GUEST'; addedBy: string | null }
const KINDS = ['BIRTHDAY', 'ANNIVERSARY', 'OTHER'] as const;
const LAST = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function GuestOccasions({ guestId, editable }: { guestId: string; editable: boolean }) {
  const { t, locale } = useT();
  const path = `/v1/guests/${guestId}/occasions`;
  const d = useLive<{ items: Occasion[] }>(path, 120_000);
  const a = useAction();
  const [f, setF] = useState<{ kind: Occasion['kind']; month: number; day: number; year: string; note: string } | null>(null);
  if (!d.data) return <Waiting on={d} rows={1} />;
  const fmt = new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  const when = (o: { month: number; day: number }) => fmt.format(new Date(Date.UTC(2024, o.month - 1, o.day)));
  const monthName = (m: number) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-GB', { month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(2024, m - 1, 1)));
  const add = async () => {
    if (!f) return;
    const out = await a.run(() => api('POST', path, { kind: f.kind, month: f.month, day: f.day, ...(f.year.trim() ? { year: Number(f.year) } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) }));
    if (out) { setF(null); d.reload(); }
  };
  const remove = async (id: string) => { if (await a.run(() => api('DELETE', `${path}/${id}`))) d.reload(); };
  return (
    <section className="card inner stack" aria-labelledby={`occ-${guestId}`}>
      <h3 id={`occ-${guestId}`}>{t('occ.title')}</h3>
      <p className="muted small">{t('occ.help')}</p>
      {d.data.items.length === 0 ? <p className="muted small">{t('occ.none')}</p> : (
        <ul className="plain small" aria-label={t('occ.title')}>{d.data.items.map((o) => (
          <li key={o.id} className="row between wrap">
            <span>{t(`occ.kind.${o.kind}` as Key)}: {when(o)}{o.year ? ` ${o.year}` : ''}{o.note ? <span className="muted"> · {o.note}</span> : null}
              <span className="muted"> · {o.source === 'GUEST' ? t('occ.fromGuest') : o.addedBy ?? ''}</span></span>
            {editable && <button className="small" aria-label={t('occ.removeOf', { what: `${t(`occ.kind.${o.kind}` as Key)} ${when(o)}` })} disabled={a.busy} onClick={() => void remove(o.id)}>{t('occ.remove')}</button>}
          </li>))}</ul>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {editable && (f ? (
        <div className="stack" role="group" aria-label={t('occ.add')}>
          <label>{t('occ.which')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Occasion['kind'] })}>{KINDS.map((k) => <option key={k} value={k}>{t(`occ.kind.${k}` as Key)}</option>)}</select></label>
          <div className="row wrap">
            <label>{t('occ.day')}<select value={f.day} onChange={(e) => setF({ ...f, day: Number(e.target.value) })}>{Array.from({ length: LAST[f.month - 1]! }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
            <label>{t('occ.month')}<select value={f.month} onChange={(e) => { const m = Number(e.target.value); setF({ ...f, month: m, day: Math.min(f.day, LAST[m - 1]!) }); }}>{LAST.map((_, i) => <option key={i} value={i + 1}>{monthName(i + 1)}</option>)}</select></label>
            <label>{t('occ.year')}<input inputMode="numeric" dir="ltr" maxLength={4} size={6} value={f.year} onChange={(e) => setF({ ...f, year: e.target.value.replace(/\D/g, '') })} /></label>
          </div>
          <label>{t('occ.note')}<input value={f.note} maxLength={100} placeholder={t('occ.notePh')} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
          <div className="actions"><button onClick={() => setF(null)}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || (!!f.year && f.year.length !== 4)} onClick={() => void add()}>{t('occ.save')}</button></div>
        </div>
      ) : <div><button onClick={() => setF({ kind: 'BIRTHDAY', month: 1, day: 1, year: '', note: '' })}>{t('occ.add')}</button></div>)}
    </section>
  );
}
