import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { Amount } from './types.js';

/** Phase 2, work package D2, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): write-offs and credit notes on what a company owes (16.12). */
export interface Adjustment {
  id: string; companyId: string; company: string; itemId: string; confirmationNo: string | null; guest: string | null; kind: 'WRITE_OFF' | 'CREDIT_NOTE'; amount: Amount; tax: Amount; reason: string; docNo: string | null;
  status: 'PENDING' | 'APPLIED' | 'REJECTED'; requestedBy: { id: string; name: string | null }; decidedBy: { id: string; name: string | null } | null; decisionNote: string | null; appliedOn: string | null;
}
const tone = (s: Adjustment['status']) => (s === 'APPLIED' ? 'clean' : s === 'PENDING' ? 'warn' : 'neutral') as 'clean' | 'warn' | 'neutral';
const isZero = (a: Amount) => /^-?0+(\.0+)?$/.test(a.amount);

/** On an open billing: write it off or credit part of it, with a reason. */
export function AdjustItem({ item, onDone }: { item: { id: string; open: Amount; confirmationNo: string | null }; onDone: (msg: string) => void }) {
  const { t } = useT();
  const withStepUp = useStepUp();
  const a = useAction();
  const policy = useLive<{ adjustAloneUpTo: Amount }>('/v1/ar/policy', 600_000);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ kind: 'CREDIT_NOTE' as Adjustment['kind'], amount: item.open.amount, reason: '' });
  const label = t('adj.openOf', { conf: item.confirmationNo ?? '' });
  if (!open) return <button className="small" aria-label={label} onClick={() => { setF({ kind: 'CREDIT_NOTE', amount: item.open.amount, reason: '' }); setOpen(true); }}>{t('adj.open')}</button>;
  const ok = /^\d{1,9}(\.\d{1,2})?$/.test(f.amount.trim()) && Number(f.amount) > 0 && f.reason.trim().length >= 3;
  const save = async () => {
    const r = await a.run(() => withStepUp(() => api<Adjustment>('POST', `/v1/ar/items/${item.id}/adjustments`, { kind: f.kind, amount: f.amount.trim(), reason: f.reason.trim() })));
    if (r) { setOpen(false); onDone(r.status === 'PENDING' ? t('adj.sent', { limit: policy.data ? money(policy.data.adjustAloneUpTo) : '' }) : t('adj.applied')); }
  };
  return (
    <div className="card inner stack" role="group" aria-label={label}>
      <span className="muted small">{t('adj.openNow', { amount: money(item.open) })}</span>
      <label>{t('adj.kind')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Adjustment['kind'] })}>
        <option value="CREDIT_NOTE">{t('adj.kind.CREDIT_NOTE')}</option><option value="WRITE_OFF">{t('adj.kind.WRITE_OFF')}</option></select></label>
      <label>{t('adj.amount')}<input inputMode="decimal" dir="ltr" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
      <label>{t('adj.reason')}<input value={f.reason} maxLength={300} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !ok} onClick={save}>{t('adj.save')}</button><button onClick={() => setOpen(false)}>{t('adj.cancel')}</button></div>
    </div>
  );
}

function Row({ x, onDone, showCompany }: { x: Adjustment; onDone: () => void; showCompany?: boolean }) {
  const { t } = useT();
  const { can, me } = useAuth();
  const withStepUp = useStepUp();
  const a = useAction();
  const [note, setNote] = useState('');
  const decide = async (approve: boolean) => { if (await a.run(() => withStepUp(() => api('POST', `/v1/ar/adjustments/${x.id}/decide`, { approve, ...(note.trim() ? { note: note.trim() } : {}) })))) onDone(); };
  const mayDecide = x.status === 'PENDING' && can('ar.verify') && x.requestedBy.id !== me?.user.id;
  return (
    <li className="card inner stack small" aria-label={`${t(`adj.kind.${x.kind}` as Key)} ${x.docNo ?? x.confirmationNo ?? ''}`}>
      <div className="row between wrap"><strong>{t(`adj.kind.${x.kind}` as Key)}{x.docNo ? ` ${x.docNo}` : ''}{showCompany ? ` · ${x.company}` : ''}</strong>
        <span className="row"><strong dir="ltr">{money(x.amount)}</strong><Badge tone={tone(x.status)}>{t(`adj.s.${x.status}` as Key)}</Badge></span></div>
      <span className="muted">{x.confirmationNo}{x.guest ? ` · ${x.guest}` : ''} · {t('adj.by', { name: x.requestedBy.name ?? '' })}{x.appliedOn ? ` · ${x.appliedOn}` : ''}{!isZero(x.tax) ? ` · ${t('adj.taxBack', { amount: money(x.tax) })}` : ''}</span>
      <span>{x.reason}</span>
      {x.decisionNote && <span className="muted">{x.decisionNote}</span>}
      {x.status === 'APPLIED' && <div><a className="button small" href={`/v1/ar/adjustments/${x.id}/print`} target="_blank" rel="noreferrer" aria-label={t('adj.printOf', { doc: x.docNo ?? t(`adj.kind.${x.kind}` as Key) })}>{t('adj.print')}</a></div>}
      {mayDecide && (<>
        <input value={note} placeholder={t('adj.rejectNote')} aria-label={t('adj.rejectNote')} maxLength={300} onChange={(e) => setNote(e.target.value)} />
        <div className="actions"><button className="primary" disabled={a.busy} onClick={() => decide(true)}>{t('adj.approve')}</button><button disabled={a.busy || note.trim().length < 3} onClick={() => decide(false)}>{t('adj.reject')}</button></div>
      </>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </li>
  );
}

/** A company's write-offs and credit notes, on its sheet. */
export function CompanyAdjustments({ companyId, reloadKey, onChanged }: { companyId: string; reloadKey: number; onChanged: () => void }) {
  const { t } = useT();
  const d = useLive<{ items: Adjustment[]; adjustAloneUpTo: Amount }>(`/v1/ar/adjustments?companyId=${companyId}&k=${reloadKey}`, 60_000);
  if (!d.data) return <Waiting on={d} rows={1} />;
  return (
    <section className="stack" aria-labelledby={`adj-${companyId}`}>
      <h3 id={`adj-${companyId}`}>{t('adj.title')}</h3>
      <p className="muted small">{t('adj.help', { limit: money(d.data.adjustAloneUpTo) })}</p>
      {d.data.items.length === 0 ? <p className="muted small">{t('adj.none')}</p>
        : <ul className="plain stack">{d.data.items.map((x) => <Row key={x.id} x={x} onDone={() => { d.reload(); onChanged(); }} />)}</ul>}
    </section>
  );
}

/** On the Companies page: the write-offs and credit notes waiting for a second person. */
export function PendingAdjustments({ onChanged }: { onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const d = useLive<{ items: Adjustment[]; adjustAloneUpTo: Amount }>(can('ar.verify') ? '/v1/ar/adjustments?status=PENDING' : null, 60_000);
  if (!d.data || d.data.items.length === 0) return null;
  return (
    <section className="card stack" aria-labelledby="adj-wait">
      <h3 id="adj-wait">{t('adj.waiting')}</h3>
      <ul className="plain stack">{d.data.items.map((x) => <Row key={x.id} x={x} showCompany onDone={() => { d.reload(); onChanged(); }} />)}</ul>
    </section>);
}

/** Business-wide: how much one person may write off or credit alone, and the automatic payment reminders. */
export function ReceivablesSettings() {
  const { t } = useT();
  const withStepUp = useStepUp();
  const lim = useLive<{ adjustAloneUpTo: Amount }>('/v1/ar/policy', 600_000);
  const rem = useLive<Reminders>('/v1/ar/reminders/settings', 600_000);
  const a = useAction();
  const [f, setF] = useState<{ limit: string; on: boolean; before: string; after: string } | null>(null);
  const [saved, setSaved] = useState(false);
  if (!lim.data || !rem.data) return null;
  const cur = f ?? { limit: lim.data.adjustAloneUpTo.amount, on: rem.data.remindersOn, before: String(rem.data.remindBeforeDays), after: rem.data.remindAfterDays.join(', ') };
  const after = cur.after.split(/[,\s]+/).filter(Boolean).map(Number);
  const ok = f !== null && /^\d{1,9}(\.\d{1,2})?$/.test(cur.limit.trim()) && /^\d{1,2}$/.test(cur.before.trim()) && Number(cur.before) <= 30 && after.length <= 5 && after.every((d) => Number.isInteger(d) && d >= 1 && d <= 180);
  const set = (x: Partial<typeof cur>) => { setSaved(false); setF({ ...cur, ...x }); };
  const save = async () => {
    const r = await a.run(() => withStepUp(async () => {
      if (Number(cur.limit) !== Number(lim.data!.adjustAloneUpTo.amount)) await api('PUT', '/v1/ar/policy', { adjustAloneUpTo: cur.limit.trim() });
      return api('PUT', '/v1/ar/reminders/settings', { remindersOn: cur.on, remindBeforeDays: Number(cur.before), remindAfterDays: after });
    }));
    if (r) { setF(null); setSaved(true); lim.reload(); rem.reload(); }
  };
  return (
    <section className="card stack small" aria-labelledby="ar-settings">
      <h3 id="ar-settings">{t('rem.settings')}</h3>
      <label>{t('adj.limit')}<input inputMode="decimal" dir="ltr" value={cur.limit} onChange={(e) => set({ limit: e.target.value })} /></label>
      <span className="muted">{t('adj.limitHelp')}</span>
      <label className="row"><input type="checkbox" checked={cur.on} onChange={(e) => set({ on: e.target.checked })} />{t('rem.on')}</label>
      {!rem.data.emailOn && <span className="warnbox" role="note">{t('rem.noEmail')}</span>}
      <label>{t('rem.before')}<input inputMode="numeric" dir="ltr" value={cur.before} onChange={(e) => set({ before: e.target.value })} /></label>
      <label>{t('rem.after')}<input dir="ltr" value={cur.after} onChange={(e) => set({ after: e.target.value })} /></label>
      <span className="muted">{t('rem.help')}</span>
      <div className="actions"><button className="primary" disabled={a.busy || !ok} onClick={save}>{t('rem.save')}</button></div>
      {saved && <span className="okbox" role="status">{t('rem.saved')}</span>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}

interface Reminders { remindersOn: boolean; remindBeforeDays: number; remindAfterDays: number[]; emailOn: boolean }
interface Reminder { id: string; kind: 'BEFORE_DUE' | 'OVERDUE'; automatic: boolean; sentTo: string | null; status: 'SENDING' | 'SENT' | 'FAILED' | 'NO_ADDRESS'; error: string | null; amount: Amount; at: string; by: string | null;
  items: Array<{ conf: string | null; guest: string | null; due: string; open: Amount; late: number }> }

/** A company's payment reminders, sent or not: part of its account history. */
export function CompanyReminders({ companyId }: { companyId: string }) {
  const { t } = useT();
  const { can } = useAuth();
  const d = useLive<{ items: Reminder[] }>(`/v1/companies/${companyId}/reminders`, 120_000);
  const s = useLive<Reminders>('/v1/ar/reminders/settings', 600_000);
  const b = useLive<{ noReminders: boolean }>(`/v1/companies/${companyId}/billing`, 300_000);
  const a = useAction();
  const [msg, setMsg] = useState<string | null>(null);
  if (!d.data) return <Waiting on={d} rows={1} />;
  const send = async () => { const r = await a.run(() => api<Reminder>('POST', `/v1/companies/${companyId}/reminders`, {})); if (r) { setMsg(r.status === 'SENT' ? t('rem.sent', { to: r.sentTo ?? '' }) : null); d.reload(); } };
  return (
    <section className="stack" aria-labelledby={`rem-${companyId}`}>
      <h3 id={`rem-${companyId}`}>{t('rem.title')}</h3>
      {s.data && !s.data.remindersOn ? <p className="muted small">{t('rem.off')}</p> : b.data?.noReminders ? <p className="muted small">{t('rem.companyOff')}</p> : null}
      {d.data.items.length === 0 ? <p className="muted small">{t('rem.none')}</p> : (
        <ul className="plain stack">{d.data.items.map((r) => (
          <li key={r.id} className="card inner small stack">
            <div className="row between wrap"><strong>{t(`rem.k.${r.kind}` as Key)}</strong><span className="muted">{String(r.at).slice(0, 10)}{r.automatic ? ` · ${t('rem.auto')}` : r.by ? ` · ${t('rem.byName', { name: r.by })}` : ''}</span></div>
            <span>{r.status === 'SENT' ? t('rem.s.SENT', { to: r.sentTo ?? '' }) : r.status === 'FAILED' ? t('rem.s.FAILED', { error: r.error ?? '' }) : t(`rem.s.${r.status}` as Key)}</span>
            <span className="muted">{t('rem.lines', { n: r.items.length, amount: money(r.amount) })}: {r.items.map((x) => `${x.conf ?? ''} (${x.due})`).join(', ')}</span>
          </li>))}
        </ul>)}
      {can('company.manage') && <div><button disabled={a.busy} onClick={send}>{t('rem.send')}</button></div>}
      {msg && <span className="okbox" role="status">{msg}</span>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}
