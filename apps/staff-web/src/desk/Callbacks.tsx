import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { shortDate, whatsappNumber } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Cb { id: string; reference: string; name: string; phone: string; phoneSource?: 'GIVEN' | 'CALLER_ID'; topic: string; preferredTime: string | null; arrival: string | null; departure: string | null; guests: number | null; language: string | null; status: 'NEW' | 'DONE' | 'CANCELLED'; outcome: string | null; createdAt: string; doneAt: string | null; doneBy: string | null }

/** Guests who asked the voice agent to call them back. Each stays in the bell until someone has called and noted what happened. */
export function Callbacks() {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}/callbacks`;
  const list = useLive<{ items: Cb[] }>(base, 30_000);
  const [note, setNote] = useState<Record<string, string>>({});
  const { busy, problem, run } = useAction();
  if (!list.data) return <Waiting on={list} />;
  const open = list.data.items.filter((c) => c.status === 'NEW'); const done = list.data.items.filter((c) => c.status !== 'NEW');
  const when = (iso: string) => new Date(iso).toLocaleString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  const close = async (c: Cb, how: 'done' | 'cancel') => { if (await run(() => api('POST', `${base}/${c.id}/${how}`, { ...(note[c.id]?.trim() ? { outcome: note[c.id]!.trim() } : {}) }))) list.reload(); };
  return (
    <section className="stack">
      <h2>{t('cbk.title')}</h2>
      <p className="muted small">{t('cbk.intro')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {open.length === 0 ? <p className="muted center">{t('cbk.none')}</p> : (
        <ul className="plain stack">{open.map((c) => { const wa = whatsappNumber(c.phone); return (
          <li key={c.id} className="card inner stack">
            <div className="row between"><strong>{c.name}</strong><span className="muted small">{t('cbk.ref', { ref: c.reference })} · {when(c.createdAt)}</span></div>
            <span>{c.topic}</span>
            <span className="small">{[c.preferredTime && t('cbk.when', { time: c.preferredTime }), c.arrival && `${shortDate(c.arrival, locale)}${c.departure ? ` → ${shortDate(c.departure, locale)}` : ''}`, c.guests && t('cbk.guests', { n: c.guests }), c.language === 'ur' && t('cbk.urdu')].filter(Boolean).join(' · ')}</span>
            <div className="actions"><a className="button primary" href={`tel:${c.phone}`} dir="ltr">{c.phone}</a>{wa && <a className="button" href={`https://wa.me/${wa}`} target="_blank" rel="noreferrer">WhatsApp</a>}</div>
            {c.phoneSource === 'CALLER_ID' && <span className="muted small">{t('cbk.callerId')}</span>}
            {can('reservation.create') && <>
              <label>{t('cbk.outcome')}<input value={note[c.id] ?? ''} onChange={(e) => setNote({ ...note, [c.id]: e.target.value })} placeholder={t('cbk.outcomeHint')} /></label>
              <div className="actions"><button className="primary" disabled={busy} onClick={() => void close(c, 'done')}>{t('cbk.done')}</button><button disabled={busy} onClick={() => void close(c, 'cancel')}>{t('cbk.cancel')}</button></div></>}
          </li>); })}</ul>)}
      {done.length > 0 && <section className="stack"><h3>{t('cbk.recent')}</h3><ul className="plain small">{done.map((c) => <li key={c.id} className="card inner"><strong>{c.name}</strong> · {c.phone} · {t(c.status === 'DONE' ? 'cbk.st.DONE' : 'cbk.st.CANCELLED')}{c.doneBy ? ` · ${c.doneBy}` : ''}{c.outcome ? ` · ${c.outcome}` : ''}</li>)}</ul></section>}
    </section>
  );
}
