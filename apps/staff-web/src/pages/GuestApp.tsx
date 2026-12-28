import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT, intlTag, OtherLanguages, type Locale } from '../i18n/index.js';
import { setHomeScreenName } from '../lib/guest-install.js';
import type { Key } from '../i18n/en.js';

interface Config { business: string; locale?: Locale | null; channels: Array<'EMAIL' | 'PHONE'> }
interface Stay { id: string; confirmationNo: string; status: string; property: string; city: string | null; arrival: string; departure: string; rooms: number; guests: number }
interface Me { business: string; name: string | null; address: string; stays: Stay[] }

const errText = (t: (k: Key) => string, e: unknown) => {
  if (!(e instanceof ApiError)) return t('err.generic');
  const k = `err.${e.code}` as Key; const own = t(k);
  return own !== k ? own : (e.message || t('err.generic'));
};
const todayLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

/** The guest app: sign in with a code sent to your email, then see every stay you have with the business and open any of them. */
export function GuestApp({ code }: { code: string }) {
  const { t, suggest } = useT();
  const [cfg, setCfg] = useState<Config | null>(null); const [me, setMe] = useState<Me | null | undefined>(undefined); const [missing, setMissing] = useState(false);
  const loadMe = useCallback(() => { api<Me>('GET', '/v1/guest-app/me').then(setMe).catch(() => setMe(null)); }, []);
  useEffect(() => { api<Config>('GET', `/v1/guest-app/b/${code}`).then((c) => { suggest(c.locale); setCfg(c); }).catch(() => setMissing(true)); loadMe(); }, [code, loadMe]);
  useEffect(() => { if (cfg) setHomeScreenName(cfg.business); }, [cfg]); // the name an iPhone suggests for the home-screen icon
  if (missing) return <main className="gb"><p className="warnbox">{t('ga.notFound')}</p></main>;
  if (!cfg || me === undefined) return <main className="gb"><p className="muted">{t('common.loading')}</p></main>;
  const signOut = async () => { await api('POST', '/v1/guest-app/sign-out').catch(() => undefined); setMe(null); };
  return (
    <main className="gb">
      <header className="gb-head">
        <div><h1>{cfg.business}</h1><p className="muted">{me ? t('ga.yourStays') : t('ga.title')}</p></div>
        <div className="gb-tools">
          <span role="group" aria-label={t('lang.label')}><OtherLanguages className="link" /></span>
          {me && <button onClick={() => void signOut()}>{t('ga.signOut')}</button>}
        </div>
      </header>
      {me ? <Stays me={me} /> : <SignIn code={code} cfg={cfg} onIn={loadMe} />}
    </main>
  );
}

function SignIn({ code, cfg, onIn }: { code: string; cfg: Config; onIn: () => void }) {
  const { t } = useT();
  const [email, setEmail] = useState(''); const [sentTo, setSentTo] = useState<string | null>(null); const [digits, setDigits] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [wait, setWait] = useState(0);
  useEffect(() => { if (wait <= 0) return; const id = window.setTimeout(() => setWait((w) => w - 1), 1000); return () => window.clearTimeout(id); }, [wait]);
  if (!cfg.channels.includes('EMAIL')) return <section className="gb-block"><p>{t('ga.unavailable')}</p></section>;
  const send = async () => {
    setBusy(true); setErr(null);
    try { const r = await api<{ sentTo: string }>('POST', `/v1/guest-app/b/${code}/code`, { email: email.trim() }); setSentTo(r.sentTo); setDigits(''); setWait(30); }
    catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  const verify = async () => {
    setBusy(true); setErr(null);
    try { await api('POST', `/v1/guest-app/b/${code}/verify`, { email: email.trim(), code: digits.trim() }); onIn(); }
    catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <section className="gb-block stack" aria-labelledby="ga-in"><h2 id="ga-in">{t('ga.signIn')}</h2>
      {!sentTo ? (<>
        <p className="muted small">{t('ga.intro')}</p>
        <label>{t('ga.email')}<input type="email" inputMode="email" autoComplete="email" dir="ltr" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && email.includes('@')) void send(); }} /></label>
        {err && <p className="warnbox" role="alert">{err}</p>}
        <div className="actions"><button className="primary" disabled={busy || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())} onClick={() => void send()}>{busy ? t('common.loading') : t('ga.sendCode')}</button></div>
      </>) : (<>
        <p>{t('ga.codeSent', { to: sentTo })}</p>
        <label>{t('ga.code')}<input inputMode="numeric" autoComplete="one-time-code" dir="ltr" maxLength={6} value={digits} onChange={(e) => setDigits(e.target.value.replace(/\D/g, ''))} onKeyDown={(e) => { if (e.key === 'Enter' && digits.length === 6) void verify(); }} /></label>
        <p className="muted small">{t('ga.codeHint')}</p>
        {err && <p className="warnbox" role="alert">{err}</p>}
        <div className="actions">
          <button className="primary" disabled={busy || digits.length !== 6} onClick={() => void verify()}>{busy ? t('common.loading') : t('ga.verify')}</button>
          <button type="button" disabled={busy || wait > 0} onClick={() => void send()}>{wait > 0 ? t('ga.resendIn', { s: wait }) : t('ga.resend')}</button>
          <button type="button" className="link" onClick={() => { setSentTo(null); setErr(null); }}>{t('ga.otherEmail')}</button>
        </div>
      </>)}
    </section>
  );
}

function Stays({ me }: { me: Me }) {
  const { t, locale } = useT();
  const [busy, setBusy] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null);
  const today = todayLocal();
  const date = (d: string) => new Intl.DateTimeFormat(intlTag(locale), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
  const nights = (s: Stay) => Math.round((Date.parse(s.departure) - Date.parse(s.arrival)) / 86_400_000);
  const open = async (id: string) => {
    setBusy(id); setErr(null);
    try { const r = await api<{ token: string }>('POST', `/v1/guest-app/stays/${id}/link`); window.location.hash = `/b/${r.token}`; }
    catch (e) { setErr(errText(t, e)); setBusy(null); }
  };
  const groups: Array<[Key, Stay[]]> = [
    ['ga.now', me.stays.filter((s) => s.status === 'CHECKED_IN')],
    ['ga.upcoming', me.stays.filter((s) => (s.status === 'CONFIRMED' || s.status === 'OPTION') && s.departure >= today).reverse()],
    ['ga.past', me.stays.filter((s) => s.status === 'CHECKED_OUT' || ((s.status === 'CONFIRMED' || s.status === 'OPTION') && s.departure < today))],
    ['ga.cancelled', me.stays.filter((s) => s.status === 'CANCELLED' || s.status === 'NO_SHOW')],
  ];
  return (<>
    <section className="gb-ticket"><p><strong>{me.name ? t('ga.hello', { name: me.name.split(' ')[0] ?? me.name }) : t('ga.helloNoName')}</strong></p><p className="muted small" dir="ltr">{me.address}</p></section>
    {me.stays.length === 0 && <section className="gb-block"><p>{t('ga.none', { address: me.address })}</p></section>}
    {err && <p className="warnbox" role="alert">{err}</p>}
    {groups.filter(([, xs]) => xs.length > 0).map(([label, xs]) => (
      <section key={label} className="gb-block" aria-label={t(label)}><h2>{t(label)}</h2>
        <ul className="plain stack">{xs.map((s) => (
          <li key={s.id} className="gb-wifi">
            <div className="row between wrap"><strong>{s.city ? `${s.property}, ${s.city}` : s.property}</strong><span className="muted small" dir="ltr">{s.confirmationNo}</span></div>
            <span>{date(s.arrival)} → {date(s.departure)} · {t('d.nights', { n: nights(s) })}{s.rooms > 1 ? ` · ${t('ga.rooms', { n: s.rooms })}` : ''}</span>
            <div className="actions"><button className={label === 'ga.cancelled' ? '' : 'primary'} disabled={busy !== null} onClick={() => void open(s.id)}>{busy === s.id ? t('common.loading') : t('ga.open')}</button></div>
          </li>))}</ul>
      </section>))}
    <p className="muted small gb-foot">{t('ga.footer')}</p>
  </>);
}
