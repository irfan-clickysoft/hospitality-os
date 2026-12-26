import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { deadlineText, money } from '../../lib/format.js';
import { GIcon } from './icons.js';
import { errText } from './kit.js';
import type { OnlinePay, Page } from './types.js';

const STORE = 'hos.paying';
const received = (page: Page) => (page.payments?.items ?? []).filter((x) => x.type === 'PAYMENT' && x.state === 'RECEIVED').length;
const HOUR = 3_600_000;
/** The guest left to pay, and how many payments had arrived by then: known when they are back, so the page can take them to the answer and thank them when it comes. Kept until they have been thanked, because a page can load again while they wait; not for longer than an hour, so that they are not thanked for something else. */
export function useReturned(token: string, page: Page | null): number | null {
  const [had] = useState<number | null>(() => { try { const v = JSON.parse(sessionStorage.getItem(STORE) ?? 'null') as { token: string; had: number; at: number } | null; return v?.token === token && Date.now() - v.at < HOUR ? v.had : null; } catch { return null; } });
  const over = !!page && (had === null || arrivedSince(page, had)); useEffect(() => { if (over) try { sessionStorage.removeItem(STORE); } catch { /* private mode */ } }, [over]);
  return had;
}
export const arrivedSince = (page: Page, had: number | null) => had !== null && received(page) > had;
/** Waiting for the payment company's word, which usually comes within moments. */
export const awaitingGateway = (page: Page) => page.onlinePayment?.state === 'DUE' && page.onlinePayment.started && !page.onlinePayment.lastTryFailed;

/** Sends the browser to the payment company the way it asks for: an address to open, or a form to post. */
function leaveFor(c: { url: string; method: 'GET' | 'POST'; fields: Record<string, string> }) {
  if (c.method === 'GET') { window.location.assign(c.url); return; }
  const f = document.createElement('form'); f.method = 'POST'; f.action = c.url; f.hidden = true;
  for (const [name, value] of Object.entries(c.fields)) { const i = document.createElement('input'); i.type = 'hidden'; i.name = name; i.value = value; f.append(i); }
  document.body.append(f); f.submit();
}

const GOOD = { email: (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim()), phone: (v: string) => { const n = v.replace(/\D/g, '').length; return n >= 10 && n <= 15; } };

/** Paying the advance online. What it says never goes beyond what the hotel's own records say: coming back from the payment company proves nothing. */
export function PayOnline({ page, pay, token, reload }: { page: Page; pay: OnlinePay; token: string; reload: () => void }) {
  const { t, locale } = useT(); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [given, setGiven] = useState({ email: '', phone: '' });
  // "Back" from the payment company can bring this page back exactly as it was left, with the button still switched off
  useEffect(() => { const f = (e: PageTransitionEvent) => { if (e.persisted) { setBusy(false); reload(); } }; window.addEventListener('pageshow', f); return () => window.removeEventListener('pageshow', f); }, [reload]);
  if (pay.state === 'CHECKING') return <p className="bk-note warn" role="status"><GIcon name="hourglass" /><span><strong>{t('gk.on.checking')}</strong> {t('gk.on.checkingText')}</span></p>;
  const missing = pay.missing ?? [];
  const go = async () => {
    const wrong = missing.find((k) => !GOOD[k](given[k])); setErr(wrong ? t(`gk.on.bad.${wrong}`) : null);
    if (wrong) { document.getElementById(`bk-online-${wrong}`)?.focus(); return; }
    setBusy(true);
    try {
      const c = await api<Parameters<typeof leaveFor>[0]>('POST', `/v1/guest/booking/${token}/online-payment`, Object.fromEntries(missing.map((k) => [k, given[k].trim()])));
      try { sessionStorage.setItem(STORE, JSON.stringify({ token, had: received(page), at: Date.now() })); } catch { /* private mode: they are not taken to the answer, that is all */ }
      leaveFor(c);
    } catch (e) { setErr(errText(t, e)); setBusy(false); reload(); }
  };
  const waiting = awaitingGateway(page); const amount = money(pay.amount);
  return (
    <div className="bk-online noprint" role="group" aria-labelledby="bk-online-h">
      <div><h3 id="bk-online-h">{t('gk.on.title')}</h3>
        <p className="bk-big"><strong><bdi dir="ltr">{amount}</bdi></strong></p>
        <p>{t('gk.on.by', { when: deadlineText(pay.payBy, locale, pay.zone) })}</p></div>
      {waiting && <p className="bk-note" role="status"><GIcon name="hourglass" /><span><strong>{t('gk.on.waiting')}</strong> {t('gk.on.waitingText', { via: pay.via })}</span></p>}
      {pay.lastTryFailed && <p className="bk-note warn" role="status"><GIcon name="ask" /><span>{t('gk.on.failed', { via: pay.via })}</span></p>}
      {missing.length > 0 && <div className="bk-online-need"><p className="muted small">{t('gk.on.need', { via: pay.via })}</p>
        {missing.map((k) => <label key={k}>{t(`gk.on.${k}`)}<input id={`bk-online-${k}`} type={k === 'email' ? 'email' : 'tel'} autoComplete={k === 'email' ? 'email' : 'tel'} dir="ltr" maxLength={k === 'email' ? 254 : 30} required value={given[k]} onChange={(e) => setGiven({ ...given, [k]: e.target.value })} /></label>)}</div>}
      {err && <p className="bk-note warn" role="alert"><GIcon name="ask" /><span>{err}</span></p>}
      <button type="button" className={waiting ? '' : 'primary'} disabled={busy} aria-busy={busy} onClick={() => void go()}><GIcon name="card" size={20} />{busy ? t('gk.on.opening') : waiting ? t('gk.on.again') : t('gk.on.pay', { amount })}</button>
      {!waiting && <p className="muted small">{t('gk.on.where', { via: pay.via })}</p>}
    </div>
  );
}
