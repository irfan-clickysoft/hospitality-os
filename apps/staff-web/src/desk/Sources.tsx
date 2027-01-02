import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { orderSources, type BookingSource } from '../lib/sources.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

const COUNTS_AS = ['PHONE', 'WHATSAPP', 'WEBSITE', 'OTHER'] as const;
/** Booking sites many hotels work with: one press adds them. */
const READY = ['Expedia', 'Trip.com', 'Vrbo'];

/** Admin tab: where the business's bookings come from (Phase 1, B1). Whoever manages a property sees it; only someone who manages the whole business changes it. */
export function Sources() {
  const { t, setSources } = useT(); const { me } = useAuth();
  const list = useLive<{ items: BookingSource[] }>('/v1/booking-sources', 600_000); const { busy, problem, run, clear } = useAction();
  const [draft, setDraft] = useState({ name: '', nameUr: '', kind: 'OTA', reportsAs: 'OTHER' }); const [edit, setEdit] = useState<{ code: string; name: string; nameUr: string; reportsAs: string } | null>(null); const [saved, setSaved] = useState('');
  useEffect(() => { if (list.data) setSources(list.data.items); }, [list.data, setSources]);
  if (!list.data) return <Waiting on={[list]} />;
  const items = list.data.items; const editable = !!me?.grants.some((g) => g.permission === 'property.manage' && g.scopeType === 'TENANT');
  const sorted = orderSources(items).map((c) => items.find((s) => s.code === c)!).filter(Boolean);
  const send = async (fn: () => Promise<unknown>, done: string) => { clear(); setSaved(''); if (await run(fn)) { setSaved(done); setEdit(null); list.reload(); return true; } return false; };
  const add = (b: Record<string, unknown>) => send(() => api('POST', '/v1/booking-sources', b), t('bs.added', { name: String(b.name) }));
  const ready = READY.filter((n) => !items.some((s) => s.name.toLowerCase() === n.toLowerCase()));
  const counts = (v: string, on: (v: string) => void) => <label>{t('bs.countsAs')}<select value={v} onChange={(e) => on(e.target.value)}>{COUNTS_AS.map((c) => <option key={c} value={c}>{t(`src.${c}` as Key)}</option>)}</select></label>;
  const group = (title: string, rows: BookingSource[]) => (
    <section className="stack"><h3>{title}</h3>
      <ul className="plain">{rows.map((s) => (
        <li key={s.code} className={`card inner stack${s.active ? '' : ' struck'}`}>
          <div className="row between wrap"><span><strong>{t(`src.${s.code}` as Key)}</strong>{!s.builtIn && !s.ota && <span className="muted small"> · {t('bs.countedAs', { name: t(`src.${s.reportsAs}` as Key) })}</span>}{!s.active && <> <Badge tone="neutral">{t('bs.off')}</Badge></>}</span>
            {editable && edit?.code !== s.code && <span className="actions">
              {!s.builtIn && <button className="small" aria-label={`${t('bs.edit')}: ${t(`src.${s.code}` as Key)}`} onClick={() => { clear(); setEdit({ code: s.code, name: s.name, nameUr: s.nameUr ?? '', reportsAs: s.reportsAs }); }}>{t('bs.edit')}</button>}
              {s.canSwitchOff && <button className="small" disabled={busy} aria-label={`${s.active ? t('bs.switchOff') : t('bs.switchOn')}: ${t(`src.${s.code}` as Key)}`} onClick={() => void send(() => api('PATCH', `/v1/booking-sources/${s.code}`, { active: !s.active }), t('bs.saved'))}>{s.active ? t('bs.switchOff') : t('bs.switchOn')}</button>}</span>}</div>
          {edit?.code === s.code && (<>
            <div className="grid2"><label>{t('bs.name')}<input value={edit.name} maxLength={60} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></label>
              <label>{t('bs.nameUr')} ({t('common.optional')})<input value={edit.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setEdit({ ...edit, nameUr: e.target.value })} /></label>
              {!s.ota && counts(edit.reportsAs, (v) => setEdit({ ...edit, reportsAs: v }))}</div>
            <p className="muted small">{t('bs.renameHelp')}</p>
            <div className="actions"><button className="primary" disabled={busy || edit.name.trim().length < 2} onClick={() => void send(() => api('PATCH', `/v1/booking-sources/${s.code}`, { name: edit.name.trim(), nameUr: edit.nameUr.trim() || null, ...(s.ota ? {} : { reportsAs: edit.reportsAs }) }), t('bs.saved'))}>{t('common.save')}</button><button onClick={() => setEdit(null)}>{t('common.cancel')}</button></div>
          </>)}
        </li>))}</ul></section>);
  return (
    <section className="stack">
      <h2>{t('bs.nav')}</h2>
      <p className="muted small">{t('bs.intro')}</p>
      {!editable && <p className="muted small">{t('bs.readOnly')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />{saved && <p className="okbox" role="status">{saved}</p>}
      {editable && <fieldset className="card inner stack"><legend>{t('bs.add')}</legend>
        {ready.length > 0 && <div className="row wrap" role="group" aria-label={t('bs.ready')}><span className="small">{t('bs.ready')}</span>{ready.map((n) => <button key={n} className="small" disabled={busy} onClick={() => void add({ name: n, kind: 'OTA' })}>{n}</button>)}</div>}
        <div className="grid2">
          <label>{t('bs.name')}<input value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          <label>{t('bs.nameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          <label>{t('bs.kind')}<select value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}><option value="OTA">{t('bs.kind.OTA')}</option><option value="DIRECT">{t('bs.kind.DIRECT')}</option></select></label>
          {draft.kind === 'DIRECT' && counts(draft.reportsAs, (v) => setDraft({ ...draft, reportsAs: v }))}
        </div>
        <p className="muted small">{t(draft.kind === 'OTA' ? 'bs.otaHelp' : 'bs.directHelp')}</p>
        <div className="actions"><button className="primary" disabled={busy || draft.name.trim().length < 2} onClick={async () => { if (await add({ name: draft.name.trim(), kind: draft.kind, ...(draft.nameUr.trim() ? { nameUr: draft.nameUr.trim() } : {}), ...(draft.kind === 'DIRECT' ? { reportsAs: draft.reportsAs } : {}) })) setDraft({ name: '', nameUr: '', kind: draft.kind, reportsAs: 'OTHER' }); }}>{t('bs.add')}</button></div>
      </fieldset>}
      {group(t('bs.sites'), sorted.filter((s) => s.ota))}
      {group(t('bs.others'), sorted.filter((s) => !s.ota))}
    </section>
  );
}
