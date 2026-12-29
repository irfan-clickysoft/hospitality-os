import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { StatusBadge, Tabs, type Tone } from '../ui/ds.js';
import { Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

const KINDS = ['BUG', 'ISSUE', 'QUESTION', 'IDEA'] as const;
const SEVS = ['LOW', 'NORMAL', 'HIGH', 'BLOCKING'] as const;
interface Row { id: string; number: string; kind: string; title: string; severity: string; status: string; reporter: string; assigneeId: string | null; assignee: string | null; createdAt: string; updatedAt: string }
interface Ev { id: string; kind: string; body: string | null; from: string | null; to: string | null; internal: boolean; actor: string; mine: boolean; at: string }
interface Detail extends Row { details: string; property: string | null; page: string | null; context?: Record<string, string>; resolution: string | null; next: string[]; events: Ev[]; canManage: boolean; canConfirm: boolean; canReopen: boolean; canComment: boolean }
const TONE: Record<string, Tone> = { NEW: 'warn', REOPENED: 'warn', ACKNOWLEDGED: 'info', IN_PROGRESS: 'info', NEEDS_INFO: 'warn', FIXED: 'ok', CLOSED: 'neutral', WONT_FIX: 'neutral', DUPLICATE: 'neutral' };
const when = (iso: string, locale: Locale) => new Date(iso).toLocaleString(intlTag(locale), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const FbStatus = ({ s }: { s: string }) => { const { t } = useT(); return <StatusBadge tone={TONE[s] ?? 'neutral'} icon={s === 'CLOSED' || s === 'FIXED' ? 'check' : s === 'NEW' || s === 'REOPENED' ? 'alert' : 'clock'}>{t(`fbk.st.${s}` as Key)}</StatusBadge>; };

/** "Report a problem": a short form that can be opened from anywhere. It remembers which screen the person was on, so they do not have to explain it. */
export function ReportSheet({ onClose, prefill }: { onClose: () => void; prefill?: { title: string; details: string } }) {
  const { t, locale } = useT(); const { property } = useAuth(); const route = useRoute(); const { busy, problem, run } = useAction();
  const [kind, setKind] = useState<(typeof KINDS)[number]>('BUG'); const [title, setTitle] = useState(prefill?.title ?? ''); const [details, setDetails] = useState(prefill?.details ?? ''); const [severity, setSeverity] = useState<(typeof SEVS)[number]>('NORMAL');
  const [sent, setSent] = useState<string | null>(null);
  const send = async () => {
    const r = await run(() => api<{ number: string }>('POST', '/v1/feedback', { kind, title: title.trim(), details: details.trim(), severity, page: route.full.slice(0, 300), ...(property ? { propertyId: property.id } : {}), context: { language: locale, screen: `${window.innerWidth}x${window.innerHeight}`, browser: navigator.userAgent.slice(0, 190) } }));
    if (r) setSent(r.number);
  };
  return (
    <Sheet title={t('fbk.report')} onClose={onClose}>
      {sent ? <div className="stack"><p role="status"><strong>{t('fbk.thanks', { n: sent })}</strong></p><p className="muted">{t('fbk.thanksHelp')}</p><div className="actions"><Link className="button" to="/feedback" onClick={onClose}>{t('fbk.mine')}</Link><button className="primary" onClick={onClose}>{t('common.close')}</button></div></div> : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
          <p className="muted small">{t('fbk.intro')}</p>
          <div className="grid2">
            <label>{t('fbk.kind')}<select value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>{KINDS.map((k) => <option key={k} value={k}>{t(`fbk.kind.${k}` as Key)}</option>)}</select></label>
            <label>{t('fbk.sev')}<select value={severity} onChange={(e) => setSeverity(e.target.value as typeof severity)}>{SEVS.map((k) => <option key={k} value={k}>{t(`fbk.sev.${k}` as Key)}</option>)}</select></label>
          </div>
          <label>{t('fbk.title')}<input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={160} /></label>
          <label>{t('fbk.details')}<textarea rows={5} value={details} onChange={(e) => setDetails(e.target.value)} maxLength={4000} placeholder={t('fbk.detailsHint')} /></label>
          <p className="muted small">{t('fbk.where', { page: route.full })}</p>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || title.trim().length < 3 || details.trim().length < 3}>{t('fbk.send')}</button></div>
        </form>)}
    </Sheet>
  );
}

/** Everyone's page: the reports I sent and what happened to them. People who look after reports also get the team queue. */
export function Feedback() {
  const { t, locale } = useT(); const route = useRoute(); const setQuery = useSetQuery();
  const mine = useLive<{ items: Row[]; manager: boolean }>('/v1/feedback?view=mine', 30_000);
  const manager = !!mine.data?.manager; const tab = manager && route.query.get('tab') === 'queue' ? 'queue' : 'mine';
  const open = route.query.get('id'); const [showAll, setShowAll] = useState(false); const [report, setReport] = useState(false);
  const queue = useLive<{ items: Row[]; counts?: Record<string, number> }>(manager && tab === 'queue' ? `/v1/feedback?view=${showAll ? 'all' : 'open'}` : null, 30_000);
  const list = tab === 'queue' ? queue : mine; const items = list.data?.items ?? [];
  const reload = () => { mine.reload(); queue.reload(); };
  useEffect(() => { if (route.query.get('new') === '1') { setReport(true); setQuery({ new: null }); } }, [route.query, setQuery]);
  return (
    <div className="stack">
      <div className="row between"><h1>{t('fbk.title.page')}</h1><button className="primary" onClick={() => setReport(true)}>{t('fbk.report')}</button></div>
      <p className="muted">{t('fbk.flow')}</p>
      {manager && <Tabs label={t('fbk.title.page')} value={tab} onChange={(v) => setQuery({ tab: v === 'mine' ? null : v, id: null })} tabs={[{ id: 'mine', label: t('fbk.mine') }, { id: 'queue', label: `${t('fbk.queue')}${queue.data?.counts?.NEW ? ` (${queue.data.counts.NEW})` : ''}` }]} />}
      {tab === 'queue' && <label className="check"><input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> {t('fbk.showAll')}</label>}
      {!list.data ? <Waiting on={list} rows={3} /> : items.length === 0 ? <Empty text={tab === 'queue' ? t('fbk.queueNone') : t('fbk.none')} /> : (
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('fbk.no')}</th><th scope="col">{t('fbk.title')}</th><th scope="col">{t('fbk.kind')}</th><th scope="col">{t('fbk.sev')}</th><th scope="col">{t('fbk.step')}</th>{tab === 'queue' && <th scope="col">{t('fbk.from')}</th>}<th scope="col">{t('fbk.updated')}</th></tr></thead>
          <tbody>{items.map((r) => <tr key={r.id}><th scope="row" dir="ltr"><button className="link" onClick={() => setQuery({ id: r.id })}>{r.number}</button></th><td>{r.title}{r.assignee && <><br /><span className="muted small">{t('fbk.assignedTo', { name: r.assignee })}</span></>}</td><td>{t(`fbk.kind.${r.kind}` as Key)}</td><td>{t(`fbk.sev.${r.severity}` as Key)}</td><td><FbStatus s={r.status} /></td>{tab === 'queue' && <td>{r.reporter}</td>}<td dir="ltr">{when(r.updatedAt, locale)}</td></tr>)}</tbody></table></div>)}
      {open && <TicketSheet id={open} onClose={() => setQuery({ id: null })} onChanged={reload} />}
      {report && <ReportSheet onClose={() => { setReport(false); reload(); }} />}
    </div>
  );
}

function TicketSheet({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { t, locale } = useT(); const d = useLive<Detail>(`/v1/feedback/${id}`, 20_000); const { busy, problem, run } = useAction();
  const [text, setText] = useState(''); const [priv, setPriv] = useState(false); const [note, setNote] = useState(''); const [dupOf, setDupOf] = useState(''); const [reopenNote, setReopenNote] = useState('');
  const team = useLive<{ items: Array<{ id: string; name: string }> }>(d.data?.canManage ? '/v1/feedback/team' : null, 300_000);
  const others = useLive<{ items: Row[] }>(d.data?.canManage ? '/v1/feedback?view=all' : null, 120_000);
  const act = async (path: string, body?: unknown) => { if (await run(() => api('POST', `/v1/feedback/${id}/${path}`, body ?? {}))) { setText(''); setNote(''); setReopenNote(''); d.reload(); onChanged(); } };
  const x = d.data;
  return (
    <Sheet title={x ? `${x.number} · ${x.title}` : t('common.loading')} onClose={onClose} wide>
      {!x ? <Waiting on={d} rows={3} /> : (
        <div className="stack">
          <p><FbStatus s={x.status} /> <span className="muted small">{t(`fbk.kind.${x.kind}` as Key)} · {t(`fbk.sev.${x.severity}` as Key)} · {x.reporter}{x.property ? ` · ${x.property}` : ''}</span></p>
          <p style={{ whiteSpace: 'pre-wrap' }}>{x.details}</p>
          {x.page && <p className="muted small" dir="ltr">{t('fbk.where', { page: x.page })}</p>}
          {x.canManage && x.context && Object.keys(x.context).length > 0 && <p className="muted small" dir="ltr">{Object.entries(x.context).map(([k, v]) => `${k}: ${v}`).join(' · ')}</p>}
          {x.resolution && <div className="card inner"><strong>{t('fbk.resolution')}</strong><p style={{ whiteSpace: 'pre-wrap' }}>{x.resolution}</p></div>}
          <h3>{t('fbk.history')}</h3>
          <ol className="plain">{x.events.map((e) => <li key={e.id} className="card inner"><span className="muted small">{when(e.at, locale)} · {e.actor}{e.internal ? ` · ${t('fbk.private')}` : ''}</span><br />{e.kind === 'STATUS' ? <><FbStatus s={e.to ?? ''} /> {e.body}</> : e.body}</li>)}</ol>
          {x.canConfirm && <div className="card inner stack"><strong>{t('fbk.confirmAsk')}</strong><div className="actions"><button className="primary" disabled={busy} onClick={() => void act('confirm')}>{t('fbk.confirm')}</button></div></div>}
          {x.canReopen && <details><summary>{t('fbk.reopen')}</summary><div className="stack"><label>{t('fbk.reopenWhy')}<textarea rows={3} value={reopenNote} onChange={(e) => setReopenNote(e.target.value)} /></label><button disabled={busy || reopenNote.trim().length < 3} onClick={() => void act('reopen', { note: reopenNote.trim() })}>{t('fbk.reopen')}</button></div></details>}
          {x.canComment && <div className="stack"><label>{t('fbk.reply')}<textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} maxLength={4000} /></label>
            {x.canManage && <label className="check"><input type="checkbox" checked={priv} onChange={(e) => setPriv(e.target.checked)} /> {t('fbk.privateNote')}</label>}
            <div className="actions"><button disabled={busy || !text.trim()} onClick={() => void act('comments', { body: text.trim(), internal: priv })}>{t('fbk.sendReply')}</button></div></div>}
          {x.canManage && <div className="card inner stack"><h3>{t('fbk.team')}</h3>
            <label>{t('fbk.assign')}<select value={x.assigneeId ?? ''} onChange={(e) => void act('assign', { userId: e.target.value || null })}><option value="">{t('fbk.nobody')}</option>{team.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
            {x.next.filter((s) => s !== 'CLOSED').length > 0 && <><label>{t('fbk.noteFor')}<textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} /></label>
              <label>{t('fbk.dupOf')}<select value={dupOf} onChange={(e) => setDupOf(e.target.value)}><option value="">–</option>{others.data?.items.filter((r) => r.id !== id).map((r) => <option key={r.id} value={r.id}>{r.number} {r.title}</option>)}</select></label>
              <div className="actions">{x.next.filter((s) => s !== 'CLOSED').map((s) => <button key={s} disabled={busy || (s === 'DUPLICATE' && !dupOf)} onClick={() => void act('status', { status: s, ...(note.trim() ? { note: note.trim() } : {}), ...(s === 'DUPLICATE' ? { duplicateOf: dupOf } : {}) })}>{t(`fbk.to.${s}` as Key)}</button>)}</div></>}</div>}
          <ErrorLine code={problem?.code} detail={problem?.detail} />
        </div>)}
    </Sheet>
  );
}
