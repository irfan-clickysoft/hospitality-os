import { useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { SidePanel } from '../ui/ds.js';
import { Badge, Chip, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2 D10 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): the sales pipeline. Leads with where they came from and who has them,
 * opportunities on a board by stage, and the calls, visits, e-mails and meetings logged with each, planned ones being the salesperson's follow-ups.
 * One sales team for the business: the board covers every branch unless narrowed to one.
 */
interface Amount { amount: string; currency: string }
export interface Ref { id: string; name: string }
type Stage = 'PROSPECT' | 'PROPOSAL' | 'NEGOTIATION' | 'WON' | 'LOST';
interface Activity { id: string; kind: string; subject: string; note: string | null; status: 'PLANNED' | 'DONE' | 'CANCELLED'; dueOn: string | null; doneAt: string | null; outcome: string | null; cancelledReason: string | null;
  owner: Ref; by: string; overdue: boolean; dueToday: boolean; company: Ref | null; lead: Ref | null; opportunity: Ref | null; version: number }
interface Lead { id: string; name: string; contactName: string | null; phone: string | null; email: string | null; source: string; status: 'NEW' | 'WORKING' | 'QUALIFIED' | 'DISQUALIFIED'; note: string | null;
  property: Ref | null; company: Ref | null; owner: Ref; closedReason: string | null; opportunityId: string | null; nextFollowUp: string | null; overdue: boolean; lastActivity: string | null; createdAt: string; version: number; activities?: Activity[] }
interface Opp { id: string; name: string; stage: Stage; value: Amount; expectedOn: string; roomNights: number | null; note: string | null; property: Ref; company: Ref | null; lead: (Ref & { source: string }) | null; owner: Ref;
  lostReason: string | null; closedAt: string | null; nextFollowUp: string | null; overdue: boolean; late: boolean; version: number; activities?: Activity[] }
interface Board { today: string; recentDays: number; stages: Array<{ stage: Stage; count: number; worth: Amount[]; items: Opp[] }> }

export const SOURCES = ['PHONE', 'EMAIL', 'WEBSITE', 'WALK_IN', 'REFERRAL', 'EVENT', 'SOCIAL', 'OTHER'] as const;
const STAGES: Stage[] = ['PROSPECT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'];
const KINDS = ['CALL', 'VISIT', 'EMAIL', 'MEETING'] as const;
export const day = (d: string, locale: Locale) => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${d.slice(0, 10)}T00:00:00Z`));
const worth = (xs: Amount[]) => xs.map((x) => money(x)).join(' + ');
export const usePeople = () => useLive<{ items: Ref[] }>('/v1/sales/people', 300_000);
/** A plain amount for an input box: "480000.00" → "480000". */
const plain = (a: string) => a.replace(/\.00$/, '');

export function OwnerChips({ value, onChange }: { value: 'me' | 'all'; onChange: (v: 'me' | 'all') => void }) {
  const { t } = useT();
  return <div className="chips" role="group" aria-label={t('crm.whose')}>{(['me', 'all'] as const).map((o) => <Chip key={o} active={value === o} onClick={() => onChange(o)}>{t(o === 'me' ? 'crm.mine' : 'crm.everyone')}</Chip>)}</div>;
}

// ------------------------------------------------------------------ the board (20.09)

/** Sales → Pipeline: open business by stage, and what was won or lost lately. */
export function SalesPipeline() {
  const { t, locale } = useT();
  const { can, properties } = useAuth();
  const [owner, setOwner] = useState<'me' | 'all'>('all'); const [branch, setBranch] = useState('');
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  const qs = new URLSearchParams({ owner, ...(branch ? { propertyId: branch } : {}) }).toString();
  const b = useLive<Board>(`/v1/sales/pipeline?${qs}`, 60_000);
  return (
    <section className="stack" data-sales-pipeline>
      <h2>{t('crm.pipeline')}</h2>
      <p className="muted small">{t('crm.pipelineIntro')}</p>
      <div className="row wrap">
        <OwnerChips value={owner} onChange={setOwner} />
        {properties.length > 1 && <label className="row">{t('crm.branch')}<select value={branch} onChange={(e) => setBranch(e.target.value)}><option value="">{t('crm.allBranches')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>}
        {can('sales.manage') && <button className="primary" onClick={() => setAdding(true)}>{t('crm.newOpp')}</button>}
      </div>
      {!b.data ? <Waiting on={b} /> : (
        <div className="crm-board">{b.data.stages.map((s) => (
          <section key={s.stage} className="card inner stack" data-stage={s.stage} aria-label={t(`crm.stage.${s.stage}` as Key)}>
            <header className="stack"><strong>{t(`crm.stage.${s.stage}` as Key)}</strong>
              <span className="muted small">{s.count === 1 ? t('crm.oneOpp') : t('crm.nOpps', { n: s.count })}{s.worth.length ? ` · ${worth(s.worth)}` : ''}</span>
              {(s.stage === 'WON' || s.stage === 'LOST') && <span className="muted small">{t('crm.recent', { n: b.data!.recentDays })}</span>}</header>
            {s.items.length === 0 ? <p className="muted small">{t('common.none')}</p> : (
              <ul className="plain rows">{s.items.map((o) => (
                <li key={o.id}><button className="row-card" data-opp={o.name} onClick={() => setOpen(o.id)}>
                  <span className="rc-main"><strong>{o.name}</strong>
                    <span className="muted small">{[o.company?.name, o.property.name, o.owner.name].filter(Boolean).join(' · ')}</span>
                    <span className="muted small">{t('crm.expected', { date: day(o.expectedOn, locale) })}</span></span>
                  <span className="rc-side"><strong dir="ltr">{money(o.value)}</strong>
                    {o.late && <Badge tone="warn">{t('crm.late')}</Badge>}{o.overdue && <Badge tone="dirty">{t('crm.followUpOverdue')}</Badge>}</span>
                </button></li>))}</ul>)}
          </section>))}</div>)}
      {adding && <OppForm onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); b.reload(); setOpen(id); }} />}
      {open && <OppPanel id={open} onClose={() => setOpen(null)} onChanged={b.reload} />}
    </section>
  );
}

function OppForm({ companyId, onClose, onDone }: { companyId?: string; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useT();
  const { properties, property, me } = useAuth();
  const people = usePeople();
  const [f, setF] = useState({ name: '', propertyId: property?.id ?? properties[0]?.id ?? '', value: '', expectedOn: '', roomNights: '', ownerId: me?.user.id ?? '', note: '' });
  const a = useAction();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    const out = await a.run(() => api<{ id: string }>('POST', '/v1/sales/opportunities', { name: f.name.trim(), propertyId: f.propertyId, value: f.value.trim(), expectedOn: f.expectedOn,
      ...(f.roomNights ? { roomNights: Number(f.roomNights) } : {}), ...(companyId ? { companyId } : {}), ...(f.ownerId ? { ownerId: f.ownerId } : {}), note: f.note.trim() || null }));
    if (out) onDone(out.id);
  };
  return (
    <Sheet title={t('crm.newOpp')} onClose={onClose}>
      <div className="stack" data-opp-form>
        <label>{t('crm.oppName')}<input value={f.name} maxLength={160} onChange={set('name')} /></label>
        <label>{t('crm.branch')}<select value={f.propertyId} onChange={set('propertyId')}>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <div className="grid2">
          <label>{t('crm.value')}<input inputMode="decimal" dir="ltr" value={f.value} onChange={set('value')} /></label>
          <label>{t('crm.expectedOn')}<input type="date" value={f.expectedOn} onChange={set('expectedOn')} /></label>
        </div>
        <label>{t('crm.roomNights')} ({t('common.optional')})<input inputMode="numeric" dir="ltr" size={6} value={f.roomNights} onChange={(e) => setF({ ...f, roomNights: e.target.value.replace(/\D/g, '') })} /></label>
        <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
        <label>{t('crm.note')} ({t('common.optional')})<textarea rows={2} maxLength={2000} value={f.note} onChange={set('note')} /></label>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !f.value.trim() || !f.expectedOn} onClick={save}>{t('crm.add')}</button></div>
      </div>
    </Sheet>
  );
}

/** The company accounts a lead or opportunity may be with. */
export function CompanySelect({ value, onChange, required }: { value: string; onChange: (v: string) => void; required?: boolean }) {
  const { t } = useT();
  const list = useLive<{ items: Array<Ref & { status: string }> }>('/v1/companies', 300_000);
  const items = (list.data?.items ?? []).filter((c) => c.status !== 'ARCHIVED' || c.id === value);
  return <label>{t('crm.account')}{required ? '' : ` (${t('common.optional')})`}<select value={value} onChange={(e) => onChange(e.target.value)}><option value="">{required ? '…' : t('crm.noAccount')}</option>
    {items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>;
}

export function OwnerSelect({ value, people, onChange }: { value: string; people?: Ref[]; onChange: (v: string) => void }) {
  const { t } = useT();
  return <label>{t('crm.salesperson')}<select value={value} onChange={(e) => onChange(e.target.value)}>
    {!people?.some((p) => p.id === value) && <option value={value}>{t('crm.me')}</option>}
    {(people ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>;
}

function OppPanel({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const o = useLive<Opp>(`/v1/sales/opportunities/${id}`, 60_000);
  const [stage, setStage] = useState<Stage | ''>(''); const [reason, setReason] = useState(''); const [editing, setEditing] = useState(false);
  const a = useAction();
  const changed = () => { o.reload(); onChanged(); };
  const move = async () => {
    if (!o.data || !stage) return;
    if (await a.run(() => api('POST', `/v1/sales/opportunities/${id}/stage`, { stage, ...(stage === 'LOST' ? { reason: reason.trim() } : {}), version: o.data!.version }))) { setStage(''); setReason(''); changed(); }
  };
  const x = o.data;
  return (
    <SidePanel title={x?.name ?? '…'} subtitle={x ? t(`crm.stage.${x.stage}` as Key) : undefined} onClose={onClose}>
      {!x ? <Waiting on={o} /> : (<div className="stack" data-opp-panel>
        <div className="card inner stack small">
          <div className="row between"><span className="muted">{t('crm.value')}</span><strong dir="ltr">{money(x.value)}</strong></div>
          <div className="row between"><span className="muted">{t('crm.expectedOn')}</span><span>{day(x.expectedOn, locale)} {x.late && <Badge tone="warn">{t('crm.late')}</Badge>}</span></div>
          {x.roomNights !== null && <div className="row between"><span className="muted">{t('crm.roomNights')}</span><span>{x.roomNights}</span></div>}
          <div className="row between"><span className="muted">{t('crm.branch')}</span><span>{x.property.name}</span></div>
          {x.company && <div className="row between"><span className="muted">{t('crm.account')}</span><span>{x.company.name}</span></div>}
          {x.lead && <div className="row between"><span className="muted">{t('crm.fromLead')}</span><span>{x.lead.name} · {t(`crm.src.${x.lead.source}` as Key)}</span></div>}
          <div className="row between"><span className="muted">{t('crm.salesperson')}</span><span>{x.owner.name}</span></div>
          {x.lostReason && <p className="warnbox">{t('crm.lostBecause', { reason: x.lostReason })}</p>}
          {x.note && <p>{x.note}</p>}
        </div>
        {can('sales.manage') && (<>
          <fieldset className="card inner stack">
            <legend>{t('crm.moveStage')}</legend>
            <label>{t('crm.toStage')}<select value={stage} onChange={(e) => setStage(e.target.value as Stage)}><option value="">…</option>{STAGES.filter((s) => s !== x.stage).map((s) => <option key={s} value={s}>{t(`crm.stage.${s}` as Key)}</option>)}</select></label>
            {stage === 'LOST' && <label>{t('crm.lostWhy')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>}
            <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
            <div className="actions"><button className="primary" disabled={a.busy || !stage || (stage === 'LOST' && reason.trim().length < 3)} onClick={move}>{t('crm.move')}</button>
              <button onClick={() => setEditing(!editing)} aria-expanded={editing}>{t('common.edit')}</button></div>
          </fieldset>
          {editing && <OppEdit opp={x} onDone={() => { setEditing(false); changed(); }} />}
        </>)}
        <ActivityLog about={{ opportunityId: x.id }} items={x.activities ?? []} onChanged={changed} />
      </div>)}
    </SidePanel>
  );
}

function OppEdit({ opp, onDone }: { opp: Opp; onDone: () => void }) {
  const { t } = useT();
  const people = usePeople();
  const [f, setF] = useState({ name: opp.name, value: plain(opp.value.amount), expectedOn: opp.expectedOn, roomNights: opp.roomNights === null ? '' : String(opp.roomNights), ownerId: opp.owner.id, note: opp.note ?? '' });
  const a = useAction();
  const save = async () => {
    if (await a.run(() => api('PATCH', `/v1/sales/opportunities/${opp.id}`, { name: f.name.trim(), value: f.value.trim(), expectedOn: f.expectedOn, roomNights: f.roomNights ? Number(f.roomNights) : null,
      ownerId: f.ownerId, note: f.note.trim() || null, version: opp.version }))) onDone();
  };
  return (
    <fieldset className="card inner stack" data-opp-edit>
      <legend>{t('common.edit')}</legend>
      <label>{t('crm.oppName')}<input value={f.name} maxLength={160} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <div className="grid2">
        <label>{t('crm.value')}<input inputMode="decimal" dir="ltr" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></label>
        <label>{t('crm.expectedOn')}<input type="date" value={f.expectedOn} onChange={(e) => setF({ ...f, expectedOn: e.target.value })} /></label>
      </div>
      <label>{t('crm.roomNights')} ({t('common.optional')})<input inputMode="numeric" dir="ltr" size={6} value={f.roomNights} onChange={(e) => setF({ ...f, roomNights: e.target.value.replace(/\D/g, '') })} /></label>
      <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
      <label>{t('crm.note')} ({t('common.optional')})<textarea rows={2} maxLength={2000} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !f.value.trim() || !f.expectedOn} onClick={save}>{t('crm.save')}</button></div>
    </fieldset>
  );
}

// ------------------------------------------------------------------ leads (20.01)

type LeadFilter = 'OPEN' | 'QUALIFIED' | 'DISQUALIFIED' | 'ALL';
/** Sales → Leads: who may buy, where they came from, and who has them. */
export function SalesLeads() {
  const { t, locale } = useT();
  const { can } = useAuth();
  const [status, setStatus] = useState<LeadFilter>('OPEN'); const [owner, setOwner] = useState<'me' | 'all'>('all'); const [q, setQ] = useState('');
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  const qs = new URLSearchParams({ status, owner, ...(q.trim() ? { q: q.trim() } : {}) }).toString();
  const list = useLive<{ today: string; items: Lead[] }>(`/v1/sales/leads?${qs}`, 60_000);
  return (
    <section className="stack" data-sales-leads>
      <h2>{t('crm.leads')}</h2>
      <div className="row wrap">
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('crm.searchLeads')} aria-label={t('crm.searchLeads')} />
        {can('sales.manage') && <button className="primary" onClick={() => setAdding(true)}>{t('crm.newLead')}</button>}
      </div>
      <div className="row wrap">
        <div className="chips" role="group" aria-label={t('crm.status')}>{(['OPEN', 'QUALIFIED', 'DISQUALIFIED', 'ALL'] as const).map((s) => <Chip key={s} active={status === s} onClick={() => setStatus(s)}>{t(`crm.lf.${s}` as Key)}</Chip>)}</div>
        <OwnerChips value={owner} onChange={setOwner} />
      </div>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <Empty text={t('crm.noLeads')} /> : (
        <ul className="plain rows">{list.data.items.map((l) => (
          <li key={l.id}><button className="row-card" data-lead={l.name} onClick={() => setOpen(l.id)}>
            <span className="rc-main"><strong>{l.name}</strong>
              <span className="muted small">{[t(`crm.src.${l.source}` as Key), l.contactName, l.company?.name, l.owner.name].filter(Boolean).join(' · ')}</span>
              {l.nextFollowUp && <span className="muted small">{t('crm.nextFollowUp', { date: day(l.nextFollowUp, locale) })}</span>}</span>
            <span className="rc-side"><Badge tone={l.status === 'QUALIFIED' ? 'clean' : l.status === 'DISQUALIFIED' ? 'neutral' : l.status === 'NEW' ? 'cleaning' : 'inspected'}>{t(`crm.ls.${l.status}` as Key)}</Badge>
              {l.overdue && <Badge tone="dirty">{t('crm.followUpOverdue')}</Badge>}</span>
          </button></li>))}</ul>)}
      {adding && <LeadForm onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
      {open && <LeadPanel id={open} onClose={() => setOpen(null)} onChanged={list.reload} />}
    </section>
  );
}

function LeadForm({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useT();
  const { properties, me } = useAuth();
  const people = usePeople();
  const [f, setF] = useState({ name: '', contactName: '', phone: '', email: '', source: 'PHONE', propertyId: '', companyId: '', ownerId: me?.user.id ?? '', note: '' });
  const a = useAction();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    const out = await a.run(() => api<{ id: string }>('POST', '/v1/sales/leads', { name: f.name.trim(), contactName: f.contactName.trim() || null, phone: f.phone.trim() || null, email: f.email.trim() || null,
      source: f.source, propertyId: f.propertyId || null, companyId: f.companyId || null, ...(f.ownerId ? { ownerId: f.ownerId } : {}), note: f.note.trim() || null }));
    if (out) onDone(out.id);
  };
  return (
    <Sheet title={t('crm.newLead')} onClose={onClose}>
      <div className="stack" data-lead-form>
        <label>{t('crm.leadName')}<input value={f.name} maxLength={160} onChange={set('name')} /></label>
        <p className="muted small">{t('crm.leadNameHelp')}</p>
        <label>{t('crm.source')}<select value={f.source} onChange={set('source')}>{SOURCES.map((s) => <option key={s} value={s}>{t(`crm.src.${s}` as Key)}</option>)}</select></label>
        <div className="grid2">
          <label>{t('crm.contact')} ({t('common.optional')})<input value={f.contactName} maxLength={120} onChange={set('contactName')} /></label>
          <label>{t('crm.phone')} ({t('common.optional')})<input type="tel" dir="ltr" value={f.phone} maxLength={40} onChange={set('phone')} /></label>
        </div>
        <label>{t('crm.email')} ({t('common.optional')})<input type="email" dir="ltr" value={f.email} maxLength={254} onChange={set('email')} /></label>
        <CompanySelect value={f.companyId} onChange={(v) => setF({ ...f, companyId: v })} />
        <label>{t('crm.branch')} ({t('common.optional')})<select value={f.propertyId} onChange={set('propertyId')}><option value="">{t('crm.anyBranch')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
        <label>{t('crm.note')} ({t('common.optional')})<textarea rows={2} maxLength={2000} value={f.note} onChange={set('note')} /></label>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2} onClick={save}>{t('crm.add')}</button></div>
      </div>
    </Sheet>
  );
}

function LeadPanel({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const l = useLive<Lead>(`/v1/sales/leads/${id}`, 60_000);
  const [step, setStep] = useState<'qualify' | 'disqualify' | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const a = useAction();
  const changed = () => { l.reload(); onChanged(); };
  const x = l.data;
  const closed = x?.status === 'QUALIFIED' || x?.status === 'DISQUALIFIED';
  const reopen = async () => { if (x && await a.run(() => api('POST', `/v1/sales/leads/${id}/reopen`, { version: x.version }))) changed(); };
  if (opened) return <OppPanel id={opened} onClose={onClose} onChanged={onChanged} />;
  return (
    <SidePanel title={x?.name ?? '…'} subtitle={x ? t(`crm.ls.${x.status}` as Key) : undefined} onClose={onClose}>
      {!x ? <Waiting on={l} /> : (<div className="stack" data-lead-panel>
        <div className="card inner stack small">
          <div className="row between"><span className="muted">{t('crm.source')}</span><span>{t(`crm.src.${x.source}` as Key)}</span></div>
          {(x.contactName || x.phone || x.email) && <div className="row between"><span className="muted">{t('crm.contact')}</span><span>{[x.contactName, x.phone, x.email].filter(Boolean).join(' · ')}</span></div>}
          {x.company && <div className="row between"><span className="muted">{t('crm.account')}</span><span>{x.company.name}</span></div>}
          {x.property && <div className="row between"><span className="muted">{t('crm.branch')}</span><span>{x.property.name}</span></div>}
          <div className="row between"><span className="muted">{t('crm.salesperson')}</span><span>{x.owner.name}</span></div>
          {x.closedReason && <p className="warnbox">{t('crm.disqualifiedBecause', { reason: x.closedReason })}</p>}
          {x.note && <p>{x.note}</p>}
        </div>
        {x.opportunityId && <button onClick={() => setOpened(x.opportunityId)}>{t('crm.openOpp')}</button>}
        {can('sales.manage') && !closed && (
          <div className="actions"><button className="primary" onClick={() => setStep(step === 'qualify' ? null : 'qualify')} aria-expanded={step === 'qualify'}>{t('crm.qualify')}</button>
            <button onClick={() => setStep(step === 'disqualify' ? null : 'disqualify')} aria-expanded={step === 'disqualify'}>{t('crm.disqualify')}</button></div>)}
        {can('sales.manage') && x.status === 'DISQUALIFIED' && <div className="actions"><button onClick={reopen} disabled={a.busy}>{t('crm.reopen')}</button></div>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {step === 'qualify' && !closed && <Qualify lead={x} onDone={(oid) => { setStep(null); onChanged(); setOpened(oid); }} />}
        {step === 'disqualify' && !closed && <Disqualify lead={x} onDone={() => { setStep(null); changed(); }} />}
        <ActivityLog about={{ leadId: x.id }} items={x.activities ?? []} closed={closed} onChanged={changed} />
      </div>)}
    </SidePanel>
  );
}

function Qualify({ lead, onDone }: { lead: Lead; onDone: (opportunityId: string) => void }) {
  const { t } = useT();
  const { properties, property } = useAuth();
  const [f, setF] = useState({ name: lead.name, propertyId: lead.property?.id ?? property?.id ?? properties[0]?.id ?? '', companyId: lead.company?.id ?? '', value: '', expectedOn: '', roomNights: '' });
  const a = useAction();
  const save = async () => {
    const out = await a.run(() => api<{ opportunityId: string }>('POST', `/v1/sales/leads/${lead.id}/qualify`, { name: f.name.trim(), propertyId: f.propertyId, value: f.value.trim(), expectedOn: f.expectedOn,
      companyId: f.companyId || null, ...(f.roomNights ? { roomNights: Number(f.roomNights) } : {}), version: lead.version }));
    if (out) onDone(out.opportunityId);
  };
  return (
    <fieldset className="card inner stack" data-qualify>
      <legend>{t('crm.qualify')}</legend>
      <p className="muted small">{t('crm.qualifyHelp')}</p>
      <label>{t('crm.oppName')}<input value={f.name} maxLength={160} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label>{t('crm.branch')}<select value={f.propertyId} onChange={(e) => setF({ ...f, propertyId: e.target.value })}>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <CompanySelect value={f.companyId} onChange={(v) => setF({ ...f, companyId: v })} />
      <div className="grid2">
        <label>{t('crm.value')}<input inputMode="decimal" dir="ltr" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} /></label>
        <label>{t('crm.expectedOn')}<input type="date" value={f.expectedOn} onChange={(e) => setF({ ...f, expectedOn: e.target.value })} /></label>
      </div>
      <label>{t('crm.roomNights')} ({t('common.optional')})<input inputMode="numeric" dir="ltr" size={6} value={f.roomNights} onChange={(e) => setF({ ...f, roomNights: e.target.value.replace(/\D/g, '') })} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !f.value.trim() || !f.expectedOn} onClick={save}>{t('crm.qualifySave')}</button></div>
    </fieldset>
  );
}

function Disqualify({ lead, onDone }: { lead: Lead; onDone: () => void }) {
  const { t } = useT();
  const [reason, setReason] = useState('');
  const a = useAction();
  const save = async () => { if (await a.run(() => api('POST', `/v1/sales/leads/${lead.id}/disqualify`, { reason: reason.trim(), version: lead.version }))) onDone(); };
  return (
    <fieldset className="card inner stack" data-disqualify>
      <legend>{t('crm.disqualify')}</legend>
      <label>{t('crm.disqualifyWhy')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || reason.trim().length < 3} onClick={save}>{t('crm.disqualifySave')}</button></div>
    </fieldset>
  );
}

// ------------------------------------------------------------------ activities (20.04) and follow-ups (20.05)

type About = { leadId?: string; opportunityId?: string; companyId?: string };
/** The calls, visits, e-mails and meetings with a lead, an opportunity or an account: planned ones first, then what was done. */
function ActivityLog({ about, items, closed, onChanged }: { about: About; items: Activity[]; closed?: boolean; onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const [adding, setAdding] = useState(false);
  const planned = items.filter((x) => x.status === 'PLANNED');
  const rest = items.filter((x) => x.status !== 'PLANNED');
  return (
    <section className="stack" data-activities>
      <div className="row between"><h3>{t('crm.activities')}</h3>
        {can('sales.manage') && !closed && <button onClick={() => setAdding(!adding)} aria-expanded={adding}>{t('crm.logActivity')}</button>}</div>
      {adding && <ActivityForm about={about} onDone={() => { setAdding(false); onChanged(); }} />}
      {items.length === 0 ? <p className="muted small">{t('crm.noActivities')}</p> : (
        <ul className="plain stack">{[...planned, ...rest].map((x) => <ActivityRow key={x.id} a={x} onChanged={onChanged} />)}</ul>)}
    </section>
  );
}

function ActivityForm({ about, onDone }: { about: About; onDone: () => void }) {
  const { t } = useT();
  const { me } = useAuth();
  const people = usePeople();
  const [f, setF] = useState({ kind: 'CALL', subject: '', note: '', outcome: '', later: false, dueOn: '', ownerId: me?.user.id ?? '' });
  const a = useAction();
  const save = async () => {
    const body = { kind: f.kind, subject: f.subject.trim(), note: f.note.trim() || null, ...about, ...(f.later ? { dueOn: f.dueOn, ownerId: f.ownerId } : { outcome: f.outcome.trim() || null }) };
    if (await a.run(() => api('POST', '/v1/sales/activities', body))) onDone();
  };
  return (
    <fieldset className="card inner stack" data-activity-form>
      <legend>{t('crm.logActivity')}</legend>
      <div className="grid2">
        <label>{t('crm.kind')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{KINDS.map((k) => <option key={k} value={k}>{t(`crm.k.${k}` as Key)}</option>)}</select></label>
        <label>{t('crm.subject')}<input value={f.subject} maxLength={160} onChange={(e) => setF({ ...f, subject: e.target.value })} /></label>
      </div>
      <label>{t('crm.note')} ({t('common.optional')})<textarea rows={2} maxLength={2000} value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      <label className="row"><input type="checkbox" checked={f.later} onChange={(e) => setF({ ...f, later: e.target.checked })} />{t('crm.planLater')}</label>
      {f.later ? (<div className="grid2">
        <label>{t('crm.dueOn')}<input type="date" value={f.dueOn} onChange={(e) => setF({ ...f, dueOn: e.target.value })} /></label>
        <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
      </div>) : <label>{t('crm.outcome')} ({t('common.optional')})<input value={f.outcome} maxLength={1000} onChange={(e) => setF({ ...f, outcome: e.target.value })} /></label>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || f.subject.trim().length < 2 || (f.later && !f.dueOn)} onClick={save}>{t(f.later ? 'crm.planSave' : 'crm.logSave')}</button></div>
    </fieldset>
  );
}

function ActivityRow({ a: x, showAbout, onChanged }: { a: Activity; showAbout?: boolean; onChanged: () => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const [step, setStep] = useState<'done' | 'move' | 'cancel' | null>(null);
  const [text, setText] = useState(''); const [due, setDue] = useState(x.dueOn ?? '');
  const a = useAction();
  const go = async () => {
    const out = step === 'done' ? await a.run(() => api('POST', `/v1/sales/activities/${x.id}/done`, { outcome: text.trim() || null, version: x.version }))
      : step === 'cancel' ? await a.run(() => api('POST', `/v1/sales/activities/${x.id}/cancel`, { reason: text.trim(), version: x.version }))
        : await a.run(() => api('PATCH', `/v1/sales/activities/${x.id}`, { dueOn: due, version: x.version }));
    if (out) { setStep(null); setText(''); onChanged(); }
  };
  const about = [x.opportunity?.name, x.lead && !x.opportunity ? x.lead.name : null, x.company?.name].filter(Boolean).join(' · ');
  return (
    <li className="card inner stack small" data-activity={x.subject}>
      <div className="row between"><strong>{t(`crm.k.${x.kind}` as Key)} · {x.subject}</strong>
        {x.status === 'PLANNED' ? (x.overdue ? <Badge tone="dirty">{t('crm.overdue')}</Badge> : x.dueToday ? <Badge tone="warn">{t('crm.dueToday')}</Badge> : <Badge tone="neutral">{t('crm.planned')}</Badge>)
          : <Badge tone={x.status === 'DONE' ? 'clean' : 'neutral'}>{t(`crm.as.${x.status}` as Key)}</Badge>}</div>
      {showAbout && about && <span>{about}</span>}
      <span className="muted">{x.status === 'PLANNED' ? t('crm.dueBy', { date: day(x.dueOn!, locale), who: x.owner.name }) : x.doneAt ? t('crm.doneBy', { date: day(x.doneAt, locale), who: x.owner.name }) : x.owner.name}</span>
      {x.note && <span>{x.note}</span>}
      {x.outcome && <span>{t('crm.outcomeIs', { outcome: x.outcome })}</span>}
      {x.cancelledReason && <span className="muted">{t('crm.cancelledBecause', { reason: x.cancelledReason })}</span>}
      {x.status === 'PLANNED' && can('sales.manage') && (<>
        <div className="actions"><button onClick={() => setStep(step === 'done' ? null : 'done')} aria-expanded={step === 'done'}>{t('crm.markDone')}</button>
          <button onClick={() => setStep(step === 'move' ? null : 'move')} aria-expanded={step === 'move'}>{t('crm.moveDay')}</button>
          <button onClick={() => setStep(step === 'cancel' ? null : 'cancel')} aria-expanded={step === 'cancel'}>{t('crm.callOff')}</button></div>
        {step && (<div className="stack">
          {step === 'move' ? <label>{t('crm.dueOn')}<input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
            : <label>{t(step === 'done' ? 'crm.outcome' : 'crm.callOffWhy')}{step === 'done' ? ` (${t('common.optional')})` : ''}<input value={text} maxLength={step === 'done' ? 1000 : 300} onChange={(e) => setText(e.target.value)} /></label>}
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || (step === 'cancel' && text.trim().length < 3) || (step === 'move' && !due)} onClick={go}>{t('crm.confirm')}</button></div>
        </div>)}
      </>)}
    </li>
  );
}

/** Sales → Follow-ups: the salesperson's planned calls, visits and meetings, the overdue first. */
export function SalesFollowUps() {
  const { t } = useT();
  const [owner, setOwner] = useState<'me' | 'all'>('me');
  const list = useLive<{ today: string; items: Activity[] }>(`/v1/sales/activities?status=PLANNED&owner=${owner}`, 60_000);
  return (
    <section className="stack" data-sales-followups>
      <h2>{t('crm.followUps')}</h2>
      <p className="muted small">{t('crm.followUpsIntro')}</p>
      <OwnerChips value={owner} onChange={setOwner} />
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <Empty text={t('crm.noFollowUps')} /> : (
        <ul className="plain stack">{list.data.items.map((x) => <ActivityRow key={x.id} a={x} showAbout onChanged={list.reload} />)}</ul>)}
    </section>
  );
}

// ------------------------------------------------------------------ on a company's account

/** Who looks after the account (D10 slice 2): their production is the stays booked for it. */
function AccountOwner({ companyId, owner, onChanged }: { companyId: string; owner: Ref | null; onChanged: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const people = usePeople();
  const a = useAction();
  const [value, setValue] = useState(owner?.id ?? '');                                       // shows the choice at once, and goes back if it is refused
  const set = async (v: string) => { const was = value; setValue(v); if (await a.run(() => api('PUT', `/v1/sales/accounts/${companyId}/owner`, { ownerId: v || null }))) onChanged(); else setValue(was); };
  if (!can('sales.manage')) return <p className="small" data-account-owner><span className="muted">{t('crm.lookedAfterBy')}:</span> {owner?.name ?? t('crm.nobody')}</p>;
  return (
    <div className="stack" data-account-owner>
      <label className="row">{t('crm.lookedAfterBy')}<select value={value} disabled={a.busy} onChange={(e) => set(e.target.value)}>
        <option value="">{t('crm.nobody')}</option>
        {owner && !people.data?.items.some((p) => p.id === owner.id) && <option value={owner.id}>{owner.name}</option>}
        {(people.data?.items ?? []).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

interface Account { company: Ref & { salesOwner: Ref | null }; today: string; opportunities: Opp[]; leads: Lead[]; planned: Activity[]; activities: Activity[] }
/** On a company's account: its business in the pipeline, open leads, and the calls, visits and e-mails with it. */
export function AccountSales({ companyId }: { companyId: string }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const acc = useLive<Account>(`/v1/sales/accounts/${companyId}`, 60_000);
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  if (!acc.data) return <Waiting on={acc} />;
  const x = acc.data;
  return (
    <section className="stack" data-account-sales>
      <div className="row between"><h3>{t('crm.salesTitle')}</h3>{can('sales.manage') && <button onClick={() => setAdding(true)}>{t('crm.newOpp')}</button>}</div>
      <AccountOwner companyId={companyId} owner={x.company.salesOwner} onChanged={acc.reload} />
      {x.opportunities.length === 0 ? <p className="muted small">{t('crm.noOpps')}</p> : (
        <ul className="plain rows">{x.opportunities.map((o) => (
          <li key={o.id}><button className="row-card" onClick={() => setOpen(o.id)}>
            <span className="rc-main"><strong>{o.name}</strong><span className="muted small">{t(`crm.stage.${o.stage}` as Key)} · {o.property.name} · {t('crm.expected', { date: day(o.expectedOn, locale) })}</span></span>
            <span className="rc-side"><strong dir="ltr">{money(o.value)}</strong></span>
          </button></li>))}</ul>)}
      {x.leads.length > 0 && <p className="muted small">{t('crm.openLeads', { names: x.leads.map((l) => l.name).join(', ') })}</p>}
      <ActivityLog about={{ companyId }} items={[...x.planned, ...x.activities]} onChanged={acc.reload} />
      {adding && <OppForm companyId={companyId} onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); acc.reload(); setOpen(id); }} />}
      {open && <OppPanel id={open} onClose={() => setOpen(null)} onChanged={acc.reload} />}
    </section>
  );
}
