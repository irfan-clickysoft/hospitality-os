import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import { deadlineText, money } from '../../lib/format.js';
import { GIcon } from './icons.js';
import { errText } from './kit.js';
import type { OnlinePay, Page } from './types.js';

const STORE = 'hos.paying';
const received = (page: Page) => (page.payments?.items ?? []).filter((x) => x.type === 'PAYMENT' && x.state === 'RECEIVED').length;
/** The guest left to pay, and how many payments had arrived by then: known once when they are back, so the page can take them to the answer and thank them when it comes. */
export function useReturned(token: string): number | null {
  const [had] = useState<number | null>(() => { try { const v = JSON.parse(sessionStorage.getItem(STORE) ?? 'null') as { token: string; had: number } | null; return v?.token === token ? v.had : null; } catch { return null; } });
  useEffect(() => { try { sessionStorage.removeItem(STORE); } catch { /* private mode */ } }, []);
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

/** Paying the advance online. What it says never goes beyond what the hotel's own records say: coming back from the payment company proves nothing. */
export function PayOnline({ page, pay, token, reload }: { page: Page; pay: OnlinePay; token: string; reload: () => void }) {
  const { t, locale } = useT(); const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null);
  // "Back" from the payment company can bring this page back exactly as it was left, with the button still switched off
  useEffect(() => { const f = (e: PageTransitionEvent) => { if (e.persisted) { setBusy(false); reload(); } }; window.addEventListener('pageshow', f); return () => window.removeEventListener('pageshow', f); }, [reload]);
  if (pay.state === 'CHECKING') return <p className="bk-note warn" role="status"><GIcon name="hourglass" /><span><strong>{t('gk.on.checking')}</strong> {t('gk.on.checkingText')}</span></p>;
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const c = await api<Parameters<typeof leaveFor>[0]>('POST', `/v1/guest/booking/${token}/online-payment`);
      try { sessionStorage.setItem(STORE, JSON.stringify({ token, had: received(page) })); } catch { /* private mode: they are not taken to the answer, that is all */ }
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
      {err && <p className="bk-note warn" role="alert"><GIcon name="ask" /><span>{err}</span></p>}
      <button type="button" className={waiting ? '' : 'primary'} disabled={busy} aria-busy={busy} onClick={() => void go()}><GIcon name="card" size={20} />{busy ? t('gk.on.opening') : waiting ? t('gk.on.again') : t('gk.on.pay', { amount })}</button>
      {!waiting && <p className="muted small">{t('gk.on.where', { via: pay.via })}</p>}
    </div>
  );
}
