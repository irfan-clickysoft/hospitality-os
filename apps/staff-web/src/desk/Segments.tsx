import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/** One of the business's market segments (Phase 1, A1). */
export interface Segment { code: string; name: string; nameUr: string | null; active: boolean; sortOrder: number }

/** The segments a booking may be given; switched-off ones only with `all`. The list belongs to the whole business, so it is cached across branches. */
export function useSegments(all = false) {
  const { can } = useAuth();
  return useLive<{ items: Segment[] }>(can('reservation.view') ? `/v1/market-segments${all ? '?all=true' : ''}` : null, 600_000, all ? undefined : 'segments');
}

/** The name of a segment in the language on screen. */
export const segName = (s: { name: string; nameUr: string | null } | null | undefined, locale: string) => (s ? (locale === 'ur' && s.nameUr ? s.nameUr : s.name) : '');

/** The segment a booking gets when the desk leaves it on automatic: the same rule as the server (apps/api/src/reservations/segments.ts). */
export function autoSegment(b: { source: string; companyId?: string | null; group?: boolean }): string {
  if (b.group) return 'GROUP';
  if (b.companyId || b.source === 'CORPORATE') return 'CORPORATE';
  if (b.source.startsWith('OTA_')) return 'OTA';
  if (b.source === 'TRAVEL_AGENT') return 'TRAVEL_AGENT';
  return 'LEISURE';
}

/** Admin tab: the business's market segments. Everyone who manages a property sees them; only someone who manages the whole business may change them (the server decides). */
export function Segments() {
  const { t, locale } = useT();
  const { me } = useAuth();
  const list = useSegments(true);
  const { busy, problem, run, clear } = useAction();
  const [draft, setDraft] = useState({ name: '', nameUr: '' });
  const [edits, setEdits] = useState<Record<string, { name: string; nameUr: string; sortOrder: string }>>({});
  const [saved, setSaved] = useState<string | null>(null);
  const editable = !!me?.grants.some((g) => g.permission === 'property.manage' && g.scopeType === 'TENANT');
  if (!list.data) return <Waiting on={[list]} />;
  const val = (s: Segment) => edits[s.code] ?? { name: s.name, nameUr: s.nameUr ?? '', sortOrder: String(s.sortOrder) };
  const change = async (s: Segment, body: Record<string, unknown>) => {
    clear(); setSaved(null);
    if (await run(() => api('PATCH', `/v1/market-segments/${s.code}`, body))) { setEdits((e) => { const { [s.code]: _, ...rest } = e; return rest; }); setSaved(s.code); list.reload(); }
  };
  const save = (s: Segment) => { const v = val(s); return change(s, { name: v.name.trim(), nameUr: v.nameUr.trim() || null, sortOrder: Math.max(0, Math.min(10000, Number(v.sortOrder) || 0)) }); };
  const add = async () => {
    clear(); setSaved(null);
    if (await run(() => api('POST', '/v1/market-segments', { name: draft.name.trim(), ...(draft.nameUr.trim() ? { nameUr: draft.nameUr.trim() } : {}) }))) { setDraft({ name: '', nameUr: '' }); list.reload(); }
  };
  return (
    <section className="stack">
      <h2>{t('seg.nav')}</h2>
      <p className="muted small">{t('seg.intro')}</p>
      {!editable && <p className="muted small">{t('seg.readOnly')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <ul className="plain">{list.data.items.map((s) => {
        const v = val(s); const dirty = !!edits[s.code];
        return (
          <li key={s.code} className={`card inner stack${s.active ? '' : ' struck'}`}>
            <div className="row between"><strong>{segName(s, locale)}</strong><span className="muted small" dir="ltr">{s.code} · {s.active ? t('seg.on') : t('seg.off')}</span></div>
            {editable && (<>
              <div className="grid2">
                <label>{t('seg.name')}<input value={v.name} maxLength={60} onChange={(e) => setEdits({ ...edits, [s.code]: { ...v, name: e.target.value } })} /></label>
                <label>{t('seg.nameUr')}<input value={v.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setEdits({ ...edits, [s.code]: { ...v, nameUr: e.target.value } })} /></label>
              </div>
              <div className="row between">
                <label className="row">{t('seg.order')}<input type="number" min={0} max={10000} value={v.sortOrder} dir="ltr" style={{ width: '6rem' }} onChange={(e) => setEdits({ ...edits, [s.code]: { ...v, sortOrder: e.target.value } })} /></label>
                <div className="actions">
                  {saved === s.code && !dirty && <span className="muted small" role="status">{t('seg.saved')}</span>}
                  <button disabled={busy} onClick={() => void change(s, { active: !s.active })}>{s.active ? t('seg.switchOff') : t('seg.switchOn')}</button>
                  {dirty && <button className="primary" disabled={busy || v.name.trim().length < 2} onClick={() => void save(s)}>{t('common.save')}</button>}
                </div>
              </div>
            </>)}
          </li>);
      })}</ul>
      {editable && (
        <fieldset className="card inner stack"><legend>{t('seg.add')}</legend>
          <div className="grid2">
            <label>{t('seg.name')}<input value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label>{t('seg.nameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          </div>
          <div className="actions"><button className="primary" disabled={busy || draft.name.trim().length < 2} onClick={() => void add()}>{t('seg.add')}</button></div>
        </fieldset>)}
    </section>
  );
}
