import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useLive } from '../state.js';
import { Field } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';

interface Setup { expectedEnvironment: 'SANDBOX' | 'LIVE'; /** The real system, not opened for online payment yet: no keys are taken. */ locked: boolean; callbackUrl: string | null; merchant: { environment: 'SANDBOX' | 'LIVE'; merchantId: string; active: boolean; ready: boolean } | null }

/** PayFast's keys for this gateway account, so guests can pay online into it. The secured key goes in and is never shown again. Which keys (test or live) is not a choice: the system it runs on decides. */
export function GatewayKeys({ accountId, manage, onDirty }: { accountId: string; manage: boolean; onDirty: (dirty: boolean) => void }) {
  const { t } = useT(); const withStepUp = useStepUp(); const { busy, problem, run } = useAction();
  const path = `/v1/payment-accounts/${accountId}/gateway`; const live = useLive<Setup>(path, 0);
  const [d, setD] = useState<Setup | null>(null); const [id, setId] = useState(''); const [key, setKey] = useState(''); const [active, setActive] = useState(true); const [saved, setSaved] = useState(false); const [copied, setCopied] = useState(false);
  const show = (x: Setup) => { setD(x); setId(x.merchant?.merchantId ?? ''); setActive(x.merchant?.active ?? true); setKey(''); };
  useEffect(() => { if (live.data) show(live.data); }, [live.data]);
  const dirty = !!d && (id.trim() !== (d.merchant?.merchantId ?? '') || !!key || active !== (d.merchant?.active ?? true)); useEffect(() => { onDirty(dirty); }, [dirty, onDirty]);
  if (!d) return live.error ? <ErrorLine code={live.error.code} detail={live.error.message} /> : null;
  if (d.locked) return <fieldset className="guestcard"><legend>{t('gw.title')}</legend><p>{t('gw.locked')}</p>{d.merchant && <p className="warnbox small">{t('gw.lockedKeys')}</p>}</fieldset>;
  const m = d.merchant; const other = !!m && m.environment !== d.expectedEnvironment; const keep = !!m && !other && m.merchantId === id.trim();      // the saved key stays only for the same merchant id
  const save = async () => { setSaved(false); const x = await run(() => withStepUp(() => api<Setup>('PUT', path, { environment: d.expectedEnvironment, merchantId: id.trim(), active, ...(key.trim() ? { securedKey: key.trim() } : {}) }))); if (x) { show(x); setSaved(true); } };
  return (
    <fieldset className="guestcard" disabled={!manage}><legend>{t('gw.title')}</legend>
      <p>{t(d.expectedEnvironment === 'LIVE' ? 'gw.live' : 'gw.sandbox')}</p>
      {m && !m.ready && <p className="warnbox small">{t('gw.notReady')}</p>}
      {other && <p className="warnbox small">{t('gw.otherKeys')}</p>}
      <Field label={t('gw.merchantId')}>{(p) => <input {...p} value={id} dir="ltr" autoComplete="off" onChange={(e) => setId(e.target.value)} />}</Field>
      <Field label={t('gw.key')} hint={keep ? t('gw.keySaved') : t('gw.keyHint')}>{(p) => <input {...p} type="password" value={key} dir="ltr" autoComplete="new-password" onChange={(e) => setKey(e.target.value)} />}</Field>
      <label className="check"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> {t('gw.active')}</label>
      {d.callbackUrl ? <div className="field"><span>{t('gw.callback')}</span><div className="row between"><bdi dir="ltr" className="op-url">{d.callbackUrl}</bdi><button type="button" onClick={() => { void navigator.clipboard?.writeText(d.callbackUrl!); setCopied(true); }}>{copied ? t('wa.copied') : t('gw.copy')}</button></div><p className="hint">{t('gw.callbackHint')}</p></div>
        : <p className="warnbox small">{t('op.why.NO_PUBLIC_ADDRESS')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {saved && !dirty && <p className="ok" role="status">{t('gw.saved')}</p>}
      {manage && <div className="actions"><button type="button" className={dirty ? 'primary' : ''} disabled={busy || !id.trim() || (!keep && key.trim().length < 4) || (key.trim().length > 0 && key.trim().length < 4)} onClick={() => void save()}>{t('gw.save')}</button></div>}
    </fieldset>
  );
}
