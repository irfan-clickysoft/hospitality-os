import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, shortDate, whatsappNumber } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { EmailSend } from './EmailSend.js';

// Phase 2 D10 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): the business's own group statuses and which of them hold rooms (19.22),
// wash schedules that give back part of the rooms nobody has taken before the cutoff (19.20), and group letters from templates each branch edits (19.24).

export interface GroupStatus { id: string; code: string; name: string; nameUr: string | null; holdsRooms: boolean; lost: boolean; isDefault: boolean; active: boolean; sortOrder: number; openGroups?: number }
export interface WashStep { id: string; on: string; pct: number; doneAt: string | null; released: number | null }
export interface GroupLetterRow { id: string; number: string; kind: LetterKind; subject: string; createdAt: string; createdBy: string | null; views: number; viewedAt: string | null }
type LetterKind = 'CONFIRMATION' | 'ROOMING_LIST' | 'INVOICE';
const KINDS: LetterKind[] = ['CONFIRMATION', 'ROOMING_LIST', 'INVOICE'];

/** The statuses a group may be in; switched-off ones only with `all`. They belong to the whole business, so the list is cached across branches. */
export function useGroupStatuses(all = false) {
  const { can } = useAuth();
  return useLive<{ items: GroupStatus[] }>(can('reservation.view') ? `/v1/group-statuses${all ? '?all=true' : ''}` : null, 600_000, all ? undefined : 'group-statuses');
}
export const stName = (s: { name: string; nameUr: string | null } | null | undefined, locale: string) => (s ? (locale === 'ur' && s.nameUr ? s.nameUr : s.name) : '');
/** A group's status as a badge: green while it holds rooms, amber while it only notes the rooms asked for, grey when lost. */
export function GroupStatusBadge({ s }: { s: GroupStatus | null }) {
  const { locale } = useT();
  if (!s) return null;
  return <Badge tone={s.lost ? 'neutral' : s.holdsRooms ? 'clean' : 'warn'}>{stName(s, locale)}</Badge>;
}

/** Where the group stands, and moving it on: a status that holds rooms takes them out of sale if they are free; one that does not gives them back. */
export function GroupStatusPanel({ base, groupId, status, holds, lostReason, live, onDone }: { base: string; groupId: string; status: GroupStatus | null; holds: boolean; lostReason: string | null; live: boolean; onDone: (msg: string) => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const list = useGroupStatuses(); const { busy, problem, run, clear } = useAction();
  const [to, setTo] = useState(''); const [reason, setReason] = useState('');
  const target = list.data?.items.find((s) => s.id === to);
  const ok = !!target && (!target.lost || reason.trim().length >= 3);
  const save = async () => {
    if (!target) return;
    if (await run(() => api('PUT', `${base}/groups/${groupId}/status`, { statusId: target.id, ...(target.lost ? { reason: reason.trim() } : {}) }))) {
      setTo(''); setReason(''); onDone(t('gst.moved', { status: stName(target, locale) }));
    }
  };
  return (
    <div className="card inner stack">
      <div className="row between wrap"><span><strong>{t('gst.status')}:</strong> <GroupStatusBadge s={status} /></span>
        <span className="muted small">{status?.lost ? t('gst.isLost') : holds ? t('gst.holdsNow') : t('gst.notHoldingNow')}</span></div>
      {status?.lost && lostReason && <p className="small">{t('gst.lostBecause', { reason: lostReason })}</p>}
      {live && can('reservation.modify') && list.data && <>
        <div className="row wrap">
          <label>{t('gst.moveTo')}<select value={to} onChange={(e) => { setTo(e.target.value); clear(); }}><option value="">—</option>
            {list.data.items.filter((s) => s.id !== status?.id).map((s) => <option key={s.id} value={s.id}>{stName(s, locale)}{s.lost ? '' : s.holdsRooms ? ` · ${t('gst.holds')}` : ` · ${t('gst.notHolding')}`}</option>)}</select></label>
          {target?.lost && <label>{t('gst.lostWhy')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>}
          <button className="primary" disabled={busy || !ok} onClick={() => void save()}>{t('gst.move')}</button>
        </div>
        {target && <p className="muted small">{target.lost ? t('gst.toLostHelp') : target.holdsRooms && !holds ? t('gst.toHoldHelp') : !target.holdsRooms && holds ? t('gst.toFreeHelp') : t('gst.sameHoldHelp')}</p>}
      </>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}

const nextDay = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };

/** The wash schedule: on each date before the cutoff, the night audit gives back that share of the rooms nobody has taken yet, night by night. */
export function WashPlan({ base, groupId, wash, cutoff, bd, holds, live, onDone }: { base: string; groupId: string; wash: WashStep[]; cutoff: string; bd: string; holds: boolean; live: boolean; onDone: (msg: string) => void }) {
  const { t, locale } = useT(); const { can } = useAuth(); const { busy, problem, run, clear } = useAction();
  const done = wash.filter((w) => w.doneAt); const pending = wash.filter((w) => !w.doneAt);
  const [rows, setRows] = useState<Array<{ on: string; pct: string }> | null>(null);
  const last = nextDay(cutoff, -1); const editable = live && can('reservation.modify') && bd <= last;
  const ok = !!rows && rows.every((r) => r.on >= bd && r.on <= last && Number(r.pct) >= 1 && Number(r.pct) <= 100) && new Set(rows.map((r) => r.on)).size === rows.length;
  const save = async () => {
    if (!rows) return;
    if (await run(() => api('PUT', `${base}/groups/${groupId}/wash`, { steps: rows.map((r) => ({ on: r.on, pct: Math.round(Number(r.pct)) })) }))) { setRows(null); onDone(t('gwash.saved')); }
  };
  return (
    <section className="stack" aria-labelledby={`wash-${groupId}`}>
      <h3 id={`wash-${groupId}`}>{t('gwash.title')}</h3>
      <p className="muted small">{t('gwash.help')}</p>
      {!holds && wash.length > 0 && <p className="warnbox small">{t('gwash.notHolding')}</p>}
      {wash.length === 0 && !rows && <p className="muted">{t('gwash.none')}</p>}
      {wash.length > 0 && !rows && <ul className="plain">{[...done, ...pending].map((w) => <li key={w.id} className="row between">
        <span><span dir="ltr">{shortDate(w.on, locale)}</span> · {t('gwash.share', { pct: w.pct })}</span>
        <span className="muted small">{w.doneAt ? t('gwash.gaveBack', { n: w.released ?? 0 }) : t('gwash.pending')}</span></li>)}</ul>}
      {rows && <div className="stack">
        {done.length > 0 && <p className="muted small">{t('gwash.doneKept', { n: done.length })}</p>}
        {rows.map((r, i) => <div key={i} className="row wrap">
          <label>{t('gwash.on')}<input type="date" min={bd} max={last} value={r.on} dir="ltr" onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, on: e.target.value } : x)))} /></label>
          <label>{t('gwash.pct')}<input type="number" min={1} max={100} value={r.pct} dir="ltr" style={{ width: '6rem' }} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))} /></label>
          <button className="link" onClick={() => setRows(rows.filter((_, j) => j !== i))}>{t('gwash.remove')}</button>
        </div>)}
        {rows.length < 10 && <div><button onClick={() => setRows([...rows, { on: rows.length ? nextDay(rows[rows.length - 1]!.on, 1) > last ? last : nextDay(rows[rows.length - 1]!.on, 1) : bd, pct: '25' }])}>{t('gwash.add')}</button></div>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button onClick={() => { setRows(null); clear(); }}>{t('common.cancel')}</button><button className="primary" disabled={busy || !ok} onClick={() => void save()}>{t('gwash.save')}</button></div>
      </div>}
      {editable && !rows && <div className="actions"><button onClick={() => setRows(pending.length ? pending.map((w) => ({ on: w.on, pct: String(w.pct) })) : [{ on: bd, pct: '25' }])}>{pending.length ? t('gwash.change') : t('gwash.plan')}</button></div>}
    </section>
  );
}

/** Letters to the group, made from the branch's own wording and kept as they were made: open, print, or send by WhatsApp or e-mail. */
export function GroupLetters({ base, groupId, letters, live, lost, onDone }: { base: string; groupId: string; letters: GroupLetterRow[]; live: boolean; lost: boolean; onDone: (msg: string) => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth(); const { busy, problem, run } = useAction();
  const [sending, setSending] = useState<GroupLetterRow | null>(null);
  const make = async (kind: LetterKind) => {
    const r = await run(() => api<GroupLetterRow>('POST', `${base}/groups/${groupId}/letters`, { kind }));
    if (r) { onDone(t('glt.made', { number: r.number })); setSending({ ...r, createdBy: null, views: 0, viewedAt: null }); }
  };
  const allowed = (k: LetterKind) => k === 'INVOICE' ? can('folio.view') : live && !lost;
  return (
    <section className="stack" aria-labelledby={`letters-${groupId}`}>
      <h3 id={`letters-${groupId}`}>{t('glt.title')}</h3>
      <p className="muted small">{t('glt.help')}</p>
      {can('reservation.modify') && <div className="actions">{KINDS.filter(allowed).map((k) => <button key={k} disabled={busy} onClick={() => void make(k)}>{t(`glt.make.${k}` as Key)}</button>)}</div>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {letters.length === 0 ? <p className="muted">{t('glt.none')}</p> : <ul className="plain stack">{letters.map((l) => <li key={l.id} className="row between wrap">
        <span><strong dir="ltr">{l.number}</strong> · {t(`glt.kind.${l.kind}` as Key)}<br /><span className="muted small">{dateTime(l.createdAt, locale, property!.timezone)}{l.createdBy ? ` · ${l.createdBy}` : ''} · {l.views ? t('glt.opened', { n: l.views }) : t('glt.notOpened')}</span></span>
        <span className="actions"><a className="button" href={`${base}/groups/${groupId}/letters/${l.id}/page`} target="_blank" rel="noreferrer" aria-label={t('glt.openOf', { number: l.number })}>{t('glt.open')}</a>
          {can('reservation.modify') && (l.kind !== 'INVOICE' || can('folio.view')) && <button onClick={() => setSending(l)} aria-label={t('glt.sendOf', { number: l.number })}>{t('glt.send')}</button>}</span>
      </li>)}</ul>}
      {sending && <SendLetter base={base} groupId={groupId} letter={sending} onClose={() => setSending(null)} />}
    </section>
  );
}

function SendLetter({ base, groupId, letter, onClose }: { base: string; groupId: string; letter: GroupLetterRow; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth();
  const [m, setM] = useState<{ text: string; phone: string | null } | null>(null); const [text, setText] = useState(''); const [phone, setPhone] = useState(''); const [failed, setFailed] = useState<string | null>(null);
  const url = `${base}/groups/${groupId}/letters/${letter.id}/message`;
  useEffect(() => { let dead = false; api<{ text: string; phone: string | null }>('POST', url).then((r) => { if (!dead) { setM(r); setText(r.text); setPhone(r.phone ?? ''); } }).catch((e) => { if (!dead) setFailed(e?.message ?? 'error'); }); return () => { dead = true; }; }, [url]);
  const wa = whatsappNumber(phone);
  return (
    <Sheet title={t('glt.sendTitle', { number: letter.number })} onClose={onClose}>
      {failed ? <p className="warnbox small">{failed}</p> : !m ? <Spinner /> : (
        <div className="stack">
          <p className="muted small">{t('glt.sendNote')}</p>
          <label>{t('wa.message')}<textarea dir="ltr" rows={14} value={text} onChange={(e) => setText(e.target.value)} /></label>
          {!m.phone && <label>{t('mw.theirPhone')}<input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" inputMode="tel" /></label>}
          <div className="actions">{wa ? <a className="primary button" href={`https://wa.me/${wa}?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer">{t('wa.send')}</a> : <p className="warnbox small">{t('mw.noPhone')}</p>}<button onClick={() => void navigator.clipboard?.writeText(text)}>{t('wa.copy')}</button></div>
          <EmailSend compose={() => api<{ text: string; subject: string | null; email: string | null }>('POST', `${url}?channel=EMAIL`)} send={(v) => api('POST', `/v1/properties/${property!.id}/email/group-letter/${letter.id}`, v)} />
        </div>)}
    </Sheet>
  );
}

/** Admin tab: the business's group statuses and which of them hold rooms. Everyone who manages a branch sees them; changing them is for whoever manages the whole business (the server decides). */
export function GroupStatuses() {
  const { t, locale } = useT(); const { me } = useAuth(); const list = useGroupStatuses(true); const { busy, problem, run, clear } = useAction();
  const [draft, setDraft] = useState({ name: '', nameUr: '', kind: 'HOLDS' as 'HOLDS' | 'ASKED' | 'LOST' });
  const [edits, setEdits] = useState<Record<string, { name: string; nameUr: string; sortOrder: string }>>({});
  const [saved, setSaved] = useState<string | null>(null);
  const editable = !!me?.grants.some((g) => g.permission === 'property.manage' && g.scopeType === 'TENANT');
  if (!list.data) return <Waiting on={[list]} />;
  const val = (s: GroupStatus) => edits[s.id] ?? { name: s.name, nameUr: s.nameUr ?? '', sortOrder: String(s.sortOrder) };
  const change = async (s: GroupStatus, body: Record<string, unknown>) => {
    clear(); setSaved(null);
    if (await run(() => api('PATCH', `/v1/group-statuses/${s.id}`, body))) { setEdits((e) => { const { [s.id]: _, ...rest } = e; return rest; }); setSaved(s.id); list.reload(); }
  };
  const save = (s: GroupStatus) => { const v = val(s); return change(s, { name: v.name.trim(), nameUr: v.nameUr.trim() || null, sortOrder: Math.max(0, Math.min(10000, Number(v.sortOrder) || 0)) }); };
  const add = async () => {
    clear(); setSaved(null);
    const body = { name: draft.name.trim(), ...(draft.nameUr.trim() ? { nameUr: draft.nameUr.trim() } : {}), holdsRooms: draft.kind === 'HOLDS', lost: draft.kind === 'LOST' };
    if (await run(() => api('POST', '/v1/group-statuses', body))) { setDraft({ name: '', nameUr: '', kind: 'HOLDS' }); list.reload(); }
  };
  return (
    <section className="stack">
      <h2>{t('gst.nav')}</h2>
      <p className="muted small">{t('gst.intro')}</p>
      {!editable && <p className="muted small">{t('gst.readOnly')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <ul className="plain">{list.data.items.map((s) => {
        const v = val(s); const dirty = !!edits[s.id];
        return (
          <li key={s.id} className={`card inner stack${s.active ? '' : ' struck'}`}>
            <div className="row between wrap"><strong>{stName(s, locale)} {s.isDefault && <Badge tone="clean">{t('gst.default')}</Badge>}</strong>
              <span className="muted small"><span dir="ltr">{s.code}</span> · {s.lost ? t('gst.meansLost') : s.holdsRooms ? t('gst.holds') : t('gst.notHolding')} · {s.active ? t('seg.on') : t('seg.off')} · {t('gst.openGroups', { n: s.openGroups ?? 0 })}</span></div>
            {editable && (<>
              <div className="grid2">
                <label>{t('seg.name')}<input value={v.name} maxLength={40} onChange={(e) => setEdits({ ...edits, [s.id]: { ...v, name: e.target.value } })} /></label>
                <label>{t('seg.nameUr')}<input value={v.nameUr} maxLength={40} dir="rtl" lang="ur" onChange={(e) => setEdits({ ...edits, [s.id]: { ...v, nameUr: e.target.value } })} /></label>
              </div>
              <div className="row between wrap">
                <label className="row">{t('seg.order')}<input type="number" min={0} max={10000} value={v.sortOrder} dir="ltr" style={{ width: '6rem' }} onChange={(e) => setEdits({ ...edits, [s.id]: { ...v, sortOrder: e.target.value } })} /></label>
                <div className="actions">
                  {saved === s.id && !dirty && <span className="muted small" role="status">{t('seg.saved')}</span>}
                  {!s.lost && <button disabled={busy} onClick={() => void change(s, { holdsRooms: !s.holdsRooms })}>{s.holdsRooms ? t('gst.stopHolding') : t('gst.startHolding')}</button>}
                  {!s.isDefault && !s.lost && s.active && <button disabled={busy} onClick={() => void change(s, { isDefault: true })}>{t('gst.makeDefault')}</button>}
                  {!s.isDefault && <button disabled={busy} onClick={() => void change(s, { active: !s.active })}>{s.active ? t('seg.switchOff') : t('seg.switchOn')}</button>}
                  {dirty && <button className="primary" disabled={busy || v.name.trim().length < 2} onClick={() => void save(s)}>{t('common.save')}</button>}
                </div>
              </div>
            </>)}
          </li>);
      })}</ul>
      {editable && (
        <fieldset className="card inner stack"><legend>{t('gst.add')}</legend>
          <div className="grid2">
            <label>{t('seg.name')}<input value={draft.name} maxLength={40} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label>{t('seg.nameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={40} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          </div>
          <fieldset className="stack"><legend>{t('gst.kind')}</legend>
            {(['HOLDS', 'ASKED', 'LOST'] as const).map((k) => <label key={k} className="row"><input type="radio" name="gst-kind" checked={draft.kind === k} onChange={() => setDraft({ ...draft, kind: k })} />{t(`gst.kind.${k}` as Key)}</label>)}
          </fieldset>
          <div className="actions"><button className="primary" disabled={busy || draft.name.trim().length < 2} onClick={() => void add()}>{t('gst.add')}</button></div>
        </fieldset>)}
    </section>
  );
}

interface LetterTemplate { kind: LetterKind; title: string; subject: string; body: string; custom: boolean; variables: string[]; updatedAt: string | null }

/** Admin tab: this branch's wording of the three group letters. The rooms, dates and amounts go where {{details}} is. */
export function GroupLetterTemplates() {
  const { t } = useT(); const { property, can } = useAuth(); const base = `/v1/properties/${property!.id}`;
  const list = useLive<{ items: LetterTemplate[] }>(`${base}/group-letter-templates`, 600_000);
  if (!list.data) return <Waiting on={[list]} />;
  return (
    <section className="stack">
      <h2>{t('glt.nav')}</h2>
      <p className="muted small">{t('glt.intro')}</p>
      {list.data.items.map((x) => <LetterTemplateCard key={`${x.kind}:${x.updatedAt ?? ''}:${x.custom}`} base={base} x={x} editable={can('property.manage')} onDone={() => list.reload()} />)}
    </section>
  );
}

function LetterTemplateCard({ base, x, editable, onDone }: { base: string; x: LetterTemplate; editable: boolean; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run, clear } = useAction();
  const [subject, setSubject] = useState(x.subject); const [body, setBody] = useState(x.body); const [msg, setMsg] = useState<string | null>(null);
  const dirty = subject !== x.subject || body !== x.body;
  const save = async () => { clear(); setMsg(null); if (await run(() => api('PUT', `${base}/group-letter-templates/${x.kind}`, { subject: subject.trim(), body: body.trim() }))) { setMsg(t('seg.saved')); onDone(); } };
  const reset = async () => { clear(); setMsg(null); if (await run(async () => { await api('DELETE', `${base}/group-letter-templates/${x.kind}`); return true; })) onDone(); };   // nothing comes back: it is done when it does not fail
  const id = `glt-${x.kind}`;
  return (
    <fieldset className="card inner stack"><legend>{t(`glt.kind.${x.kind}` as Key)}</legend>
      <p className="muted small">{x.custom ? t('glt.custom') : t('glt.standard')}</p>
      <label>{t('glt.subject')}<input value={subject} maxLength={200} disabled={!editable} onChange={(e) => setSubject(e.target.value)} /></label>
      <label htmlFor={id}>{t('glt.body')}</label>
      <textarea id={id} rows={14} value={body} maxLength={4000} disabled={!editable} onChange={(e) => setBody(e.target.value)} aria-describedby={`${id}-vars`} />
      <p id={`${id}-vars`} className="muted small">{t('glt.vars')} <span dir="ltr">{x.variables.map((v) => `{{${v}}}`).join(' ')}</span></p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {editable && <div className="actions">
        {msg && !dirty && <span className="muted small" role="status">{msg}</span>}
        {x.custom && <button disabled={busy} onClick={() => void reset()}>{t('glt.reset')}</button>}
        <button className="primary" disabled={busy || !dirty || !subject.trim() || body.trim().length < 10} onClick={() => void save()}>{t('common.save')}</button>
      </div>}
    </fieldset>
  );
}
