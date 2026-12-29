import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { SidePanel } from '../ui/ds.js';
import { Badge, Chip, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { CompanySelect, OwnerChips, OwnerSelect, day, usePeople, type Ref } from './Sales.js';

/**
 * Phase 2 D10 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#d10, register 20.08): contracts with company accounts. Drafted, sent, then signed
 * with the day, who signed and a copy of the signed paper; due for renewal a set number of days before it ends, when its salesperson is reminded
 * until they renew it or end it.
 */
type Status = 'DRAFT' | 'SENT' | 'SIGNED' | 'ENDED';
type State = 'DRAFT' | 'SENT' | 'UPCOMING' | 'IN_FORCE' | 'EXPIRED' | 'ENDED';
interface Contract {
  id: string; number: string; title: string; company: Ref; property: Ref | null; owner: Ref; validFrom: string; validTo: string; noticeDays: number; renewBy: string; daysLeft: number | null;
  roomNights: number | null; nightsBooked: number; terms: string | null; status: Status; state: State; renewalDue: boolean; sentAt: string | null;
  signed: { on: string; by: string; fileName: string; contentType: string; sizeBytes: number; recordedBy: string | null; recordedAt: string } | null;
  ended: { reason: string; at: string } | null; renewedFrom: { id: string; number: string } | null; renewal: { id: string; number: string; status: Status } | null; version: number;
}
type Filter = 'CURRENT' | 'RENEWAL' | 'ALL';

const addDays = (d: string, n: number) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const span = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const tone = (s: State) => (s === 'IN_FORCE' ? 'clean' : s === 'UPCOMING' ? 'inspected' : s === 'SENT' ? 'cleaning' : s === 'EXPIRED' ? 'warn' : 'neutral');

function ContractRows({ items, onOpen }: { items: Contract[]; onOpen: (id: string) => void }) {
  const { t, locale } = useT();
  return (
    <ul className="plain rows">{items.map((c) => (
      <li key={c.id}><button className="row-card" data-contract={c.number} onClick={() => onOpen(c.id)}>
        <span className="rc-main"><strong>{c.title}</strong>
          <span className="muted small">{[c.number, c.company.name, c.property?.name ?? t('crm.everyBranch'), c.owner.name].join(' · ')}</span>
          <span className="muted small">{t('crm.validRange', { from: day(c.validFrom, locale), to: day(c.validTo, locale) })}</span></span>
        <span className="rc-side"><Badge tone={tone(c.state)}>{t(`crm.cs.${c.state}` as Key)}</Badge>{c.renewalDue && <Badge tone="dirty">{t('crm.renewalDue')}</Badge>}</span>
      </button></li>))}</ul>
  );
}

/** Sales → Contracts: the contracts in hand, the ones due for renewal first. */
export function SalesContracts() {
  const { t } = useT();
  const { can } = useAuth();
  const [state, setState] = useState<Filter>('CURRENT'); const [owner, setOwner] = useState<'me' | 'all'>('all');
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  const list = useLive<{ today: string; items: Contract[] }>(`/v1/sales/contracts?state=${state}&owner=${owner}`, 60_000);
  return (
    <section className="stack" data-sales-contracts>
      <h2>{t('crm.contracts')}</h2>
      <p className="muted small">{t('crm.contractsIntro')}</p>
      <div className="row wrap">
        <div className="chips" role="group" aria-label={t('crm.status')}>{(['CURRENT', 'RENEWAL', 'ALL'] as const).map((s) => <Chip key={s} active={state === s} onClick={() => setState(s)}>{t(`crm.cf.${s}` as Key)}</Chip>)}</div>
        <OwnerChips value={owner} onChange={setOwner} />
        {can('sales.manage') && <button className="primary" onClick={() => setAdding(true)}>{t('crm.newContract')}</button>}
      </div>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <Empty text={t('crm.noContracts')} /> : <ContractRows items={list.data.items} onOpen={setOpen} />}
      {adding && <ContractForm onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
      {open && <ContractPanel id={open} onClose={() => setOpen(null)} onChanged={list.reload} onOpen={setOpen} />}
    </section>
  );
}

/** On a company's account: its contracts, ended ones included. */
export function AccountContracts({ companyId }: { companyId: string }) {
  const { t } = useT();
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false);
  const list = useLive<{ today: string; items: Contract[] }>(`/v1/sales/contracts?state=ALL&companyId=${companyId}`, 60_000);
  return (
    <section className="stack" data-account-contracts>
      <div className="row between"><h3>{t('crm.contracts')}</h3>{can('sales.manage') && <button onClick={() => setAdding(true)}>{t('crm.newContract')}</button>}</div>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <p className="muted small">{t('crm.noContracts')}</p> : <ContractRows items={list.data.items} onOpen={setOpen} />}
      {adding && <ContractForm companyId={companyId} onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
      {open && <ContractPanel id={open} onClose={() => setOpen(null)} onChanged={list.reload} onOpen={setOpen} />}
    </section>
  );
}

function ContractForm({ companyId, onClose, onDone }: { companyId?: string; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useT();
  const { properties, me } = useAuth();
  const people = usePeople();
  const [f, setF] = useState({ companyId: companyId ?? '', propertyId: '', title: '', validFrom: '', validTo: '', noticeDays: '60', roomNights: '', terms: '', ownerId: me?.user.id ?? '' });
  const a = useAction();
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setF({ ...f, [k]: e.target.value });
  const save = async () => {
    const out = await a.run(() => api<{ id: string }>('POST', '/v1/sales/contracts', { companyId: f.companyId, propertyId: f.propertyId || null, title: f.title.trim(), validFrom: f.validFrom, validTo: f.validTo,
      noticeDays: Number(f.noticeDays || 0), ...(f.roomNights ? { roomNights: Number(f.roomNights) } : {}), terms: f.terms.trim() || null, ...(f.ownerId ? { ownerId: f.ownerId } : {}) }));
    if (out) onDone(out.id);
  };
  return (
    <Sheet title={t('crm.newContract')} onClose={onClose}>
      <div className="stack" data-contract-form>
        {!companyId && <CompanySelect required value={f.companyId} onChange={(v) => setF({ ...f, companyId: v })} />}
        <label>{t('crm.contractTitle')}<input value={f.title} maxLength={160} onChange={set('title')} /></label>
        <label>{t('crm.branch')}<select value={f.propertyId} onChange={set('propertyId')}><option value="">{t('crm.everyBranch')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <div className="grid2">
          <label>{t('crm.validFrom')}<input type="date" value={f.validFrom} onChange={set('validFrom')} /></label>
          <label>{t('crm.validTo')}<input type="date" value={f.validTo} min={f.validFrom || undefined} onChange={set('validTo')} /></label>
        </div>
        <div className="grid2">
          <label>{t('crm.noticeDays')}<input inputMode="numeric" dir="ltr" size={4} value={f.noticeDays} onChange={(e) => setF({ ...f, noticeDays: e.target.value.replace(/\D/g, '').slice(0, 3) })} /></label>
          <label>{t('crm.committedNights')} ({t('common.optional')})<input inputMode="numeric" dir="ltr" size={6} value={f.roomNights} onChange={(e) => setF({ ...f, roomNights: e.target.value.replace(/\D/g, '') })} /></label>
        </div>
        <label>{t('crm.terms')} ({t('common.optional')})<textarea rows={3} maxLength={4000} value={f.terms} onChange={set('terms')} /></label>
        <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions"><button className="primary" disabled={a.busy || !f.companyId || f.title.trim().length < 2 || !f.validFrom || !f.validTo} onClick={save}>{t('crm.add')}</button></div>
      </div>
    </Sheet>
  );
}

type Step = 'edit' | 'sign' | 'renew' | 'end' | null;
function ContractPanel({ id, onClose, onChanged, onOpen }: { id: string; onClose: () => void; onChanged: () => void; onOpen: (id: string) => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const c = useLive<Contract>(`/v1/sales/contracts/${id}`, 60_000);
  const [step, setStep] = useState<Step>(null);
  const a = useAction();
  const changed = () => { setStep(null); c.reload(); onChanged(); };
  const x = c.data;
  const toggle = (s: Step) => setStep(step === s ? null : s);
  const send = async () => { if (x && await a.run(() => api('POST', `/v1/sales/contracts/${id}/send`, { version: x.version }))) changed(); };
  const row = (label: string, value: React.ReactNode) => <div className="row between"><span className="muted">{label}</span><span>{value}</span></div>;
  return (
    <SidePanel title={x ? `${x.number} · ${x.title}` : '…'} subtitle={x ? t(`crm.cs.${x.state}` as Key) : undefined} onClose={onClose}>
      {!x ? <Waiting on={c} /> : (<div className="stack" data-contract-panel>
        <div className="card inner stack small">
          {row(t('crm.account'), x.company.name)}
          {row(t('crm.branch'), x.property?.name ?? t('crm.everyBranch'))}
          {row(t('crm.validFrom'), day(x.validFrom, locale))}
          {row(t('crm.validTo'), <>{day(x.validTo, locale)}{x.daysLeft !== null && <span className="muted"> · {t('crm.daysLeft', { n: x.daysLeft })}</span>}</>)}
          {x.status !== 'ENDED' && row(t('crm.renewBy'), <>{day(x.renewBy, locale)} {x.renewalDue && <Badge tone="dirty">{t('crm.renewalDue')}</Badge>}</>)}
          {row(t('crm.nightsBooked'), x.roomNights ? t('crm.nightsOf', { n: x.nightsBooked, total: x.roomNights }) : x.nightsBooked)}
          {row(t('crm.salesperson'), x.owner.name)}
          {x.sentAt && <span className="muted">{t('crm.sentOn', { date: day(x.sentAt, locale) })}</span>}
          {x.signed && <span data-signed>{t('crm.signedLine', { date: day(x.signed.on, locale), who: x.signed.by })} · <a className="link" href={`/v1/sales/contracts/${x.id}/signed-copy`} target="_blank" rel="noreferrer">{t('crm.openCopy')}</a></span>}
          {x.ended && <p className="warnbox">{t('crm.endedBecause', { reason: x.ended.reason })}</p>}
          {x.terms && <p style={{ whiteSpace: 'pre-wrap' }}>{x.terms}</p>}
          {x.renewedFrom && <button className="link" onClick={() => onOpen(x.renewedFrom!.id)}>{t('crm.renews', { number: x.renewedFrom.number })}</button>}
          {x.renewal && <button className="link" onClick={() => onOpen(x.renewal!.id)}>{t('crm.renewedBy', { number: x.renewal.number })}</button>}
        </div>
        {can('sales.manage') && x.status !== 'ENDED' && (<>
          <div className="actions">
            {x.status === 'DRAFT' && <button className="primary" disabled={a.busy} onClick={send}>{t('crm.markSent')}</button>}
            {(x.status === 'DRAFT' || x.status === 'SENT') && <button className={x.status === 'SENT' ? 'primary' : undefined} onClick={() => toggle('sign')} aria-expanded={step === 'sign'}>{t('crm.recordSigned')}</button>}
            {x.status === 'SIGNED' && !x.renewal && <button className={x.renewalDue ? 'primary' : undefined} onClick={() => toggle('renew')} aria-expanded={step === 'renew'}>{t('crm.renew')}</button>}
            <button onClick={() => toggle('edit')} aria-expanded={step === 'edit'}>{t('common.edit')}</button>
            <button onClick={() => toggle('end')} aria-expanded={step === 'end'}>{t('crm.endContract')}</button>
          </div>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          {step === 'edit' && <ContractEdit c={x} onDone={changed} />}
          {step === 'sign' && <SignForm c={x} onDone={changed} />}
          {step === 'renew' && <RenewForm c={x} onDone={(nid) => { changed(); onOpen(nid); }} />}
          {step === 'end' && <EndForm c={x} onDone={changed} />}
        </>)}
      </div>)}
    </SidePanel>
  );
}

function ContractEdit({ c, onDone }: { c: Contract; onDone: () => void }) {
  const { t } = useT();
  const { properties } = useAuth();
  const people = usePeople();
  const signed = c.status === 'SIGNED';
  const [f, setF] = useState({ title: c.title, propertyId: c.property?.id ?? '', validFrom: c.validFrom, validTo: c.validTo, noticeDays: String(c.noticeDays), roomNights: c.roomNights === null ? '' : String(c.roomNights), terms: c.terms ?? '', ownerId: c.owner.id });
  const a = useAction();
  const save = async () => {
    const body = signed ? { noticeDays: Number(f.noticeDays || 0), ownerId: f.ownerId, version: c.version }
      : { title: f.title.trim(), propertyId: f.propertyId || null, validFrom: f.validFrom, validTo: f.validTo, noticeDays: Number(f.noticeDays || 0), roomNights: f.roomNights ? Number(f.roomNights) : null, terms: f.terms.trim() || null, ownerId: f.ownerId, version: c.version };
    if (await a.run(() => api('PATCH', `/v1/sales/contracts/${c.id}`, body))) onDone();
  };
  return (
    <fieldset className="card inner stack" data-contract-edit>
      <legend>{t('common.edit')}</legend>
      {signed ? <p className="muted small">{t('crm.signedOnlyEdit')}</p> : (<>
        <label>{t('crm.contractTitle')}<input value={f.title} maxLength={160} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
        <label>{t('crm.branch')}<select value={f.propertyId} onChange={(e) => setF({ ...f, propertyId: e.target.value })}><option value="">{t('crm.everyBranch')}</option>{properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        <div className="grid2">
          <label>{t('crm.validFrom')}<input type="date" value={f.validFrom} onChange={(e) => setF({ ...f, validFrom: e.target.value })} /></label>
          <label>{t('crm.validTo')}<input type="date" value={f.validTo} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></label>
        </div>
        <label>{t('crm.committedNights')} ({t('common.optional')})<input inputMode="numeric" dir="ltr" size={6} value={f.roomNights} onChange={(e) => setF({ ...f, roomNights: e.target.value.replace(/\D/g, '') })} /></label>
        <label>{t('crm.terms')} ({t('common.optional')})<textarea rows={3} maxLength={4000} value={f.terms} onChange={(e) => setF({ ...f, terms: e.target.value })} /></label>
      </>)}
      <label>{t('crm.noticeDays')}<input inputMode="numeric" dir="ltr" size={4} value={f.noticeDays} onChange={(e) => setF({ ...f, noticeDays: e.target.value.replace(/\D/g, '').slice(0, 3) })} /></label>
      <OwnerSelect value={f.ownerId} people={people.data?.items} onChange={(v) => setF({ ...f, ownerId: v })} />
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || (!signed && (f.title.trim().length < 2 || !f.validFrom || !f.validTo))} onClick={save}>{t('crm.save')}</button></div>
    </fieldset>
  );
}

/** Signing records everything at once: the day, who signed for the company and the copy. Fields go before the file, so the server reads them with it. */
function SignForm({ c, onDone }: { c: Contract; onDone: () => void }) {
  const { t } = useT();
  const [on, setOn] = useState(''); const [by, setBy] = useState(''); const [file, setFile] = useState<File | null>(null);
  const a = useAction();
  const save = async () => {
    if (!file) return;
    const fd = new FormData(); fd.append('signedOn', on); fd.append('signedBy', by.trim()); fd.append('version', String(c.version)); fd.append('file', file);
    if (await a.run(() => api('POST', `/v1/sales/contracts/${c.id}/sign`, fd))) onDone();
  };
  return (
    <fieldset className="card inner stack" data-sign>
      <legend>{t('crm.recordSigned')}</legend>
      <div className="grid2">
        <label>{t('crm.signedOn')}<input type="date" value={on} onChange={(e) => setOn(e.target.value)} /></label>
        <label>{t('crm.signedBy')}<input value={by} maxLength={160} onChange={(e) => setBy(e.target.value)} /></label>
      </div>
      <label>{t('crm.signedCopy')}<input type="file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !on || by.trim().length < 2 || !file} onClick={save}>{t('crm.signedSave')}</button></div>
    </fieldset>
  );
}

function RenewForm({ c, onDone }: { c: Contract; onDone: (id: string) => void }) {
  const { t } = useT();
  const from0 = addDays(c.validTo, 1);
  const [f, setF] = useState({ title: c.title, validFrom: from0, validTo: addDays(from0, span(c.validFrom, c.validTo)) });
  const a = useAction();
  const save = async () => {
    const out = await a.run(() => api<{ id: string }>('POST', `/v1/sales/contracts/${c.id}/renew`, { title: f.title.trim(), validFrom: f.validFrom, validTo: f.validTo, version: c.version }));
    if (out) onDone(out.id);
  };
  return (
    <fieldset className="card inner stack" data-renew>
      <legend>{t('crm.renew')}</legend>
      <p className="muted small">{t('crm.renewHelp')}</p>
      <label>{t('crm.contractTitle')}<input value={f.title} maxLength={160} onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
      <div className="grid2">
        <label>{t('crm.validFrom')}<input type="date" value={f.validFrom} onChange={(e) => setF({ ...f, validFrom: e.target.value })} /></label>
        <label>{t('crm.validTo')}<input type="date" value={f.validTo} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></label>
      </div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || f.title.trim().length < 2 || !f.validFrom || !f.validTo} onClick={save}>{t('crm.renewSave')}</button></div>
    </fieldset>
  );
}

function EndForm({ c, onDone }: { c: Contract; onDone: () => void }) {
  const { t } = useT();
  const [reason, setReason] = useState('');
  const a = useAction();
  const save = async () => { if (await a.run(() => api('POST', `/v1/sales/contracts/${c.id}/end`, { reason: reason.trim(), version: c.version }))) onDone(); };
  return (
    <fieldset className="card inner stack" data-end>
      <legend>{t('crm.endContract')}</legend>
      <p className="muted small">{t('crm.endHelp')}</p>
      <label>{t('crm.endWhy')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || reason.trim().length < 3} onClick={save}>{t('crm.endSave')}</button></div>
    </fieldset>
  );
}
