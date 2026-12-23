import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Banner } from '../ui/ds.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Conn { id: string; name: string; kind: 'KEY' | 'OAUTH'; propertyIds: string[]; scopes: string[]; approvedBy: string | null; createdAt: string; revokedAt: string | null; lastUsedAt: string | null; calls: number; lastWeek: { n: number; failed: number } }

/** Outside apps (the Vapi voice agent) connected to the business: what each may read, at which branches, how much it is used, and a way to cut it off. */
export function VoiceAgent() {
  const { t, locale } = useT(); const { properties } = useAuth();
  const list = useLive<{ items: Conn[]; enabled: boolean; mcpUrl: string }>('/v1/integrations', 60_000);
  const [adding, setAdding] = useState(false); const [shown, setShown] = useState<{ key: string; url: string } | null>(null);
  const { busy, problem, run } = useAction();
  if (!list.data) return <Waiting on={list} />;
  const name = (id: string) => properties.find((p) => p.id === id)?.name ?? '?';
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : t('va.never'));
  const live = list.data.items.filter((c) => !c.revokedAt); const gone = list.data.items.filter((c) => c.revokedAt).slice(0, 10);
  const disconnect = async (c: Conn) => { if (window.confirm(t('va.confirmOff', { name: c.name }))) { if (await run(() => api('POST', `/v1/integrations/${c.id}/disconnect`))) list.reload(); } };
  return (
    <section className="stack">
      <h2>{t('va.title')}</h2>
      <p className="muted small">{t('va.intro')}</p>
      {!list.data.enabled && <Banner level="INFO" title={t('va.off')}>{t('va.offText')}</Banner>}
      <div className="card inner stack"><strong>{t('va.address')}</strong><code dir="ltr">{list.data.mcpUrl}</code>
        <div className="actions"><button onClick={() => { void navigator.clipboard?.writeText(list.data!.mcpUrl).catch(() => undefined); }}>{t('va.copy')}</button></div>
        <p className="muted small">{t('va.loginNote')}</p></div>
      <div className="actions"><button className="primary" onClick={() => setAdding(true)}>{t('va.add')}</button></div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {live.length === 0 ? <p className="muted center">{t('va.none')}</p> : (
        <ul className="plain stack">{live.map((c) => (
          <li key={c.id} className="card inner stack">
            <div className="row between"><strong>{c.name}</strong><span className="muted small">{c.kind === 'KEY' ? t('va.kindKey') : t('va.kindLogin')}</span></div>
            <span className="small">{t('va.branches')}: {c.propertyIds.map(name).join(', ')}</span>
            <span className="small">{t('va.may')}: {c.scopes.map((s) => t(s === 'callback.write' ? 'va.sc.callback' : 'va.sc.read')).join(', ')}</span>
            <span className="muted small">{t('va.meta', { who: c.approvedBy ?? '', created: when(c.createdAt), last: when(c.lastUsedAt), n: c.lastWeek.n, failed: c.lastWeek.failed })}</span>
            <div className="actions"><button disabled={busy} onClick={() => void disconnect(c)}>{t('va.disconnect')}</button></div>
          </li>))}</ul>)}
      {gone.length > 0 && <section className="stack"><h3>{t('va.past')}</h3><ul className="plain small">{gone.map((c) => <li key={c.id} className="muted">{c.name} · {t('va.offOn', { date: when(c.revokedAt) })}</li>)}</ul></section>}
      {adding && <AddKey url={list.data.mcpUrl} onClose={() => setAdding(false)} onDone={(key) => { setAdding(false); setShown({ key, url: list.data!.mcpUrl }); list.reload(); }} />}
      {shown && <ShowKey shown={shown} onClose={() => setShown(null)} />}
    </section>
  );
}

function AddKey({ onClose, onDone }: { url: string; onClose: () => void; onDone: (key: string) => void }) {
  const { t } = useT(); const { properties } = useAuth(); const withStepUp = useStepUp();
  const mine = properties;
  const [name, setName] = useState('Vapi receptionist'); const [ids, setIds] = useState<string[]>(mine.map((p) => p.id)); const [callbacks, setCallbacks] = useState(true);
  const { busy, problem, run } = useAction();
  const ok = name.trim().length >= 2 && ids.length > 0;
  const go = async () => { const r = await run(() => withStepUp(() => api<{ key: string }>('POST', '/v1/integrations/keys', { name: name.trim(), propertyIds: ids, scopes: ['guest_info.read', ...(callbacks ? ['callback.write'] : [])] }))); if (r) onDone(r.key); };
  return (
    <Sheet title={t('va.add')} onClose={onClose}>
      <div className="stack">
        <p className="muted small">{t('va.addHelp')}</p>
        <label>{t('va.name')}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <fieldset className="stack"><legend>{t('va.branches')}</legend>{mine.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={ids.includes(p.id)} onChange={(e) => setIds(e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id))} /> {p.name}</label>)}</fieldset>
        <label className="check"><input type="checkbox" checked disabled /> {t('va.sc.read')}</label>
        <label className="check"><input type="checkbox" checked={callbacks} onChange={(e) => setCallbacks(e.target.checked)} /> {t('va.sc.callback')}</label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!ok || busy} onClick={() => void go()}>{t('va.create')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}

function ShowKey({ shown, onClose }: { shown: { key: string; url: string }; onClose: () => void }) {
  const { t } = useT(); const [copied, setCopied] = useState(false);
  return (
    <Sheet title={t('va.keyTitle')} onClose={onClose}>
      <div className="stack">
        <Banner level="ACTION" title={t('va.once')}>{t('va.onceText')}</Banner>
        <code dir="ltr" style={{ wordBreak: 'break-all' }} aria-label={t('va.keyTitle')}>{shown.key}</code>
        <div className="actions"><button className="primary" onClick={() => { void navigator.clipboard?.writeText(shown.key).then(() => setCopied(true)).catch(() => undefined); }}>{copied ? t('va.copied') : t('va.copy')}</button></div>
        <h3>{t('va.howTitle')}</h3>
        <ol className="small"><li>{t('va.how1')}</li><li>{t('va.how2', { url: shown.url })}</li><li>{t('va.how3')}</li><li>{t('va.how4')}</li></ol>
        <div className="actions"><button onClick={onClose}>{t('common.close')}</button></div>
      </div>
    </Sheet>
  );
}
