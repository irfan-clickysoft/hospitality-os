import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Banner } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Ask { clientName: string; redirectHost: string; scopes: string[]; expiresAt: string }

/**
 * The page an outside app (the voice agent) sends a manager to: "Vapi wants to read your branches, rooms, prices…". The manager picks the branches
 * and presses Allow; the browser goes back to the app with a one-time code. Shown on its own, outside the usual screens.
 */
export function Connect() {
  const { t } = useT(); const { properties, can, me, logout } = useAuth(); const withStepUp = useStepUp();
  const id = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('request') ?? '';
  const ask = useLive<Ask>(id ? `/v1/oauth/requests/${encodeURIComponent(id)}` : null, 600_000);
  const [ids, setIds] = useState<string[]>(properties.map((p) => p.id)); const [scopes, setScopes] = useState<string[] | null>(null);
  const { busy, problem, run } = useAction();
  const chosen = scopes ?? ask.data?.scopes ?? [];
  const leave = (url: string) => { window.location.assign(url); };
  const allow = async () => { const r = await run(() => withStepUp(() => api<{ redirect: string }>('POST', `/v1/oauth/requests/${encodeURIComponent(id)}/approve`, { propertyIds: ids, scopes: chosen }))); if (r) leave(r.redirect); };
  const deny = async () => { const r = await run(() => api<{ redirect: string }>('POST', `/v1/oauth/requests/${encodeURIComponent(id)}/deny`)); if (r) leave(r.redirect); };
  return (
    <main className="stack" style={{ maxWidth: 560, margin: '3rem auto', padding: '0 16px' }}>
      <h1>{t('oc.title')}</h1>
      {!id || ask.error ? <Banner level="BLOCKER" title={t('oc.expired')}>{t('oc.expiredText')}</Banner> : !ask.data ? <Waiting on={ask} /> : (<>
        <p><strong>{ask.data.clientName}</strong> {t('oc.wants')}</p>
        <ul>{ask.data.scopes.map((s) => <li key={s}>{t(s === 'callback.write' ? 'va.sc.callback' : 'va.sc.read')}</li>)}</ul>
        <p className="muted small">{t('oc.never')}</p>
        <p className="small">{t('oc.back', { host: ask.data.redirectHost })}</p>
        <p className="muted small">{t('oc.as', { name: me?.user.fullName ?? '' })} <button type="button" className="link" onClick={() => void logout()}>{t('oc.other')}</button></p>
        {!can('integration.manage') ? <Banner level="ACTION" title={t('oc.noRight')}>{t('oc.noRightText')}</Banner> : (<>
          <fieldset className="stack"><legend>{t('va.branches')}</legend>{properties.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={ids.includes(p.id)} onChange={(e) => setIds(e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id))} /> {p.name}</label>)}</fieldset>
          {ask.data.scopes.includes('callback.write') && <label className="check"><input type="checkbox" checked={chosen.includes('callback.write')} onChange={(e) => setScopes(e.target.checked ? [...new Set([...chosen, 'callback.write'])] : chosen.filter((x) => x !== 'callback.write'))} /> {t('va.sc.callback')}</label>}
          <StepUpSlot />
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button className="primary" disabled={busy || ids.length === 0 || !chosen.includes('guest_info.read')} onClick={() => void allow()}>{t('oc.allow')}</button><button disabled={busy} onClick={() => void deny()}>{t('oc.deny')}</button></div>
        </>)}
      </>)}
    </main>
  );
}
