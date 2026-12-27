import { useState } from 'react';
import { api, ApiError } from '../../api/client.js';
import { useT } from '../../i18n/index.js';
import type { Key } from '../../i18n/en.js';
import { GIcon } from './icons.js';
import { clock, datePart, errText, scrollToId, Section } from './kit.js';
import { M } from './Payments.js';
import type { SelfService, SelfStep, SelfWhy } from './types.js';

/**
 * Phase 2, work package D3, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the guest checks in (22.06) and out (06.23, 22.10) on this page,
 * where the branch offers it. While a step is not ready the page says what is missing and where to do it; once done it says where the key is.
 */
export function SelfServiceSection({ token, s, onDone }: { token: string; s: SelfService; onDone: () => void }) {
  const { t } = useT();
  const step = s.checkIn ? 'in' as const : 'out' as const;
  const x = (s.checkIn ?? s.checkOut)!;
  const [busy, setBusy] = useState(false); const [err, setErr] = useState<string | null>(null); const [done, setDone] = useState<string | null>(null);
  const go = async () => {
    setBusy(true); setErr(null);
    try {
      const out = await api<{ room?: string; rooms?: string[] }>('POST', `/v1/guest/booking/${token}/check-${step}`);
      setDone(step === 'in' ? t('gss.inDone', { room: out.room ?? '' }) : t('gss.outDone'));
    } catch (e) {
      const why = e instanceof ApiError ? (e.body.why as SelfWhy | undefined) : undefined;
      setErr(why ? t(`gss.${step}.${why}` as Key, whyVars(x)) : errText(t, e));
    } finally { setBusy(false); }
  };
  if (done) return (
    <Section id="bk-self" icon="key" title={t(step === 'in' ? 'gss.inTitle' : 'gss.outTitle')}>
      <p className="bk-note ok" role="status"><GIcon name="tick" /><span>{done}</span></p>
      <div className="actions"><button type="button" onClick={onDone}>{t('gss.refresh')}</button></div>
    </Section>
  );
  return (
    <Section id="bk-self" icon="key" title={t(step === 'in' ? 'gss.inTitle' : 'gss.outTitle')} lead={t(step === 'in' ? 'gss.inLead' : 'gss.outLead')} noprint>
      {x.ready ? <p className="bk-note ok"><GIcon name="tick" /><span>{t(step === 'in' ? 'gss.inReady' : 'gss.outReady')}</span></p> : <Missing step={step} x={x} />}
      {err && <p className="err" role="alert">{err}</p>}
      {x.ready && <div className="actions"><button type="button" className="primary" disabled={busy} onClick={() => void go()}>{t(step === 'in' ? 'gss.inGo' : 'gss.outGo')}</button></div>}
    </Section>
  );
}

const whyVars = (x: SelfStep) => ({ date: x.on ?? '', time: x.from ?? '' });

/** What is still missing, in the guest's words, with a way to it where there is one on this page. */
function Missing({ step, x }: { step: 'in' | 'out'; x: SelfStep }) {
  const { t, locale } = useT();
  const why = x.why ?? 'DESK';
  const date = x.on ? datePart(x.on, locale, { weekday: 'long', day: 'numeric', month: 'long' }) : '';
  const text = t(`gss.${step}.${why}` as Key, { date, time: x.from ? clock(x.from, locale) : '' });
  const to = why === 'DETAILS' ? 'bk-pre' : why === 'PAY' ? 'bk-pay' : null;
  return (
    <p className={`bk-note ${why === 'DESK' ? 'warn' : ''}`}>
      <GIcon name={why === 'NOT_YET' ? 'clock' : why === 'PAY' ? 'card' : why === 'ROOM' ? 'clean' : why === 'DESK' ? 'bell' : 'id'} />
      <span>{text}{x.owed && <> <M a={x.owed} /></>}{to && <> <button type="button" className="link" onClick={() => scrollToId(to)}>{t(why === 'PAY' ? 'gss.toPay' : 'gss.toDetails')}</button></>}</span>
    </p>
  );
}
