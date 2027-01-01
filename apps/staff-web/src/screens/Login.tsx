import { useState, type FormEvent } from 'react';
import { api, ApiError, NetworkError } from '../api/client.js';
import { useT, OtherLanguages } from '../i18n/index.js';
import { useAuth } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Logo } from '../ui/Logo.js';
import { ThemeToggle } from '../shell/DisplaySettings.js';

export function Login() {
  const { t } = useT();
  const { status, login, verifyMfa } = useAuth();
  const [tenant, setTenant] = useState(() => { try { return localStorage.getItem('hos.tenant') ?? ''; } catch { return ''; } });
  const [email, setEmail] = useState(''); const [password, setPassword] = useState(''); const [code, setCode] = useState('');
  const [err, setErr] = useState<string>(); const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState<'no' | 'ask' | 'sent'>('no');

  const submit = async (e: FormEvent) => {
    e.preventDefault(); setBusy(true); setErr(undefined);
    try {
      if (status === 'mfa') await verifyMfa(code.trim());
      else if (forgot === 'ask') { await api('POST', '/v1/auth/forgot-password', { tenant: tenant.trim().toLowerCase(), email: email.trim() }); setForgot('sent'); }
      else { await login(tenant.trim().toLowerCase(), email.trim(), password); try { localStorage.setItem('hos.tenant', tenant.trim().toLowerCase()); } catch { /* ignore */ } }
    } catch (x) { setErr(x instanceof ApiError ? x.code : x instanceof NetworkError ? 'network' : 'generic'); } finally { setBusy(false); }
  };
  const asking = status !== 'mfa' && forgot === 'ask';
  const back = () => { setErr(undefined); setPassword(''); setForgot('no'); };
  return (
    <main className="login">
      <div className="lang row" role="group" aria-label={t('lang.label')}><OtherLanguages className="link" /></div>
      <div className="login-theme"><ThemeToggle /></div>
      <h1 className="login-logo"><Logo height={92} title={t('app.name')} /></h1>
      {status !== 'mfa' && forgot === 'sent' ? (
        <div className="card stack" role="status">
          <h2>{t('login.forgotTitle')}</h2><p>{t('login.forgotSent')}</p>
          <button className="primary" onClick={back}>{t('login.back')}</button>
        </div>
      ) : (
      <form onSubmit={submit} className="card stack">
        <h2>{status === 'mfa' ? t('login.mfa') : asking ? t('login.forgotTitle') : t('login.title')}</h2>
        {asking && <p className="muted small">{t('login.forgotHelp')}</p>}
        {status === 'mfa' ? (
          <label>{t('login.mfa')}<input inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value)} dir="ltr" /></label>
        ) : (<>
          <label>{t('login.tenant')}<input value={tenant} onChange={(e) => setTenant(e.target.value)} autoCapitalize="none" autoComplete="organization" dir="ltr" required /></label>
          <label>{t('login.email')}<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" dir="ltr" required /></label>
          {!asking && <label>{t('login.password')}<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" dir="ltr" required /></label>}
        </>)}
        <ErrorLine code={err} />
        <button className="primary" disabled={busy}>{status === 'mfa' ? t('login.mfaSubmit') : asking ? t('login.forgotSend') : t('login.submit')}</button>
        {status !== 'mfa' && (asking
          ? <button type="button" className="link" onClick={back}>{t('login.back')}</button>
          : <button type="button" className="link" onClick={() => { setErr(undefined); setForgot('ask'); }}>{t('login.forgot')}</button>)}
      </form>)}
    </main>
  );
}
