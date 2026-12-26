import { useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { Account } from '../desk/Account.js';
import { useT } from '../i18n/index.js';
import { useAuth, type Live } from '../state.js';
import { Banner, Skeleton } from './ds.js';
import { ErrorLine, Spinner } from './kit.js';

type Read = Pick<Live<unknown>, 'data' | 'error' | 'reload'>;

/**
 * What stands in the place of something still being fetched. It says "Loading" only while that is true. If the server refused, it says why and what to do: give the 6-digit code (some lists,
 * such as the staff, are only shown soon after one), set up the authenticator first, or try again. Use it wherever a screen has nothing to draw yet; a bare spinner would turn for ever.
 */
export function Waiting({ on, rows }: { on: Read | readonly Read[]; rows?: number }) {
  const reads = Array.isArray(on) ? (on as readonly Read[]) : [on as Read]; const { t, err } = useT();
  const refused = reads.filter((r) => r.error && !r.data); const why = refused.find((r) => r.error!.code === 'MFA_REQUIRED') ?? refused[0];
  const again = () => refused.forEach((r) => r.reload());
  if (!why) return rows ? <Skeleton rows={rows} /> : <Spinner />;
  if (why.error!.code === 'MFA_REQUIRED') return <CodeFirst onDone={again} />;
  return (
    <Banner level="BLOCKER" title={t('state.errorTitle')} action={<button onClick={again}>{t('common.retry')}</button>}>{err(why.error!.code) === t('err.generic') && why.error!.message ? why.error!.message : err(why.error!.code)}</Banner>
  );
}

function CodeFirst({ onDone }: { onDone: () => void }) {
  const { t } = useT(); const { me } = useAuth();
  const [code, setCode] = useState(''); const [err, setErr] = useState<string>(); const [busy, setBusy] = useState(false); const [setup, setSetup] = useState(false);
  const none = me?.user.mfaEnabled === false || err === 'MFA_NOT_ENROLLED';
  const verify = async () => {
    setBusy(true); setErr(undefined);
    try { await api('POST', '/v1/auth/mfa/verify', { code: code.trim() }); setCode(''); onDone(); } catch (e) { setErr(e instanceof ApiError ? e.code : 'generic'); } finally { setBusy(false); }
  };
  return (
    <section className="card stack" aria-labelledby="wait-code">
      <h3 id="wait-code">{t(none ? 'wait.noAppTitle' : 'stepup.title')}</h3>
      {none ? (<>
        <p>{t('wait.noApp')}</p>
        <div className="actions"><button className="primary" onClick={() => setSetup(true)}>{t('wait.setUp')}</button><button onClick={onDone}>{t('common.retry')}</button></div>
      </>) : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void verify(); }}>
          <p>{t('wait.code')}</p>
          <label>{t('login.mfa')}<input inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} dir="ltr" maxLength={16} /></label>
          <ErrorLine code={err} />
          <div className="actions"><button className="primary" disabled={busy || code.trim().length < 6}>{t('login.mfaSubmit')}</button></div>
        </form>)}
      {/* outside the "no app yet" branch, so the window does not hang on it: it stays open to show the recovery codes until the person closes it */}
      {setup && <Account onClose={() => { setSetup(false); onDone(); }} />}
    </section>
  );
}
