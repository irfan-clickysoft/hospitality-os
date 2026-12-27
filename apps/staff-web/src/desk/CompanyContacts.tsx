import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/** Phase 2, work package D2, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): a company's contacts with their roles (07.05, 11.12), and the guests who work for it (07.17). */
const ROLES = ['BOOKINGS', 'BILLS', 'SALES'] as const;
type Role = (typeof ROLES)[number];
interface Contact { id: string; fullName: string; jobTitle: string | null; roles: Role[]; phone: string | null; email: string | null; note: string | null; version: number }

export function CompanyContacts({ companyId, archived }: { companyId: string; archived: boolean }) {
  const { t } = useT();
  const { can } = useAuth();
  const path = `/v1/companies/${companyId}/contacts`;
  const d = useLive<{ items: Contact[] }>(path, 120_000);
  const [editing, setEditing] = useState<Contact | 'new' | null>(null);
  const a = useAction();
  const edit = can('company.manage') && !archived;
  if (!d.data) return <Waiting on={d} rows={1} />;
  const done = () => { setEditing(null); d.reload(); };
  return (
    <section className="stack" aria-labelledby={`cc-${companyId}`}>
      <h3 id={`cc-${companyId}`}>{t('cc.title')}</h3>
      <p className="muted small">{t('cc.help')}</p>
      {d.data.items.length === 0 ? <p className="muted small">{t('cc.none')}</p> : (
        <ul className="plain stack small">{d.data.items.map((c) => editing !== 'new' && editing?.id === c.id
          ? <li key={c.id}><ContactForm path={path} contact={c} onDone={done} onCancel={() => setEditing(null)} /></li>
          : (
            <li key={c.id} className="card inner stack" aria-label={c.fullName}>
              <div className="row between wrap"><strong>{c.fullName}{c.jobTitle ? <span className="muted"> · {c.jobTitle}</span> : null}</strong>
                <span className="chips">{c.roles.map((r) => <Badge key={r} tone="neutral">{t(`cc.role.${r}` as Key)}</Badge>)}</span></div>
              <span dir="ltr" className="muted">{[c.phone, c.email].filter(Boolean).join(' · ')}</span>
              {c.note && <span>{c.note}</span>}
              {edit && <div className="actions"><button className="small" aria-label={t('cc.editOf', { name: c.fullName })} onClick={() => setEditing(c)}>{t('cc.edit')}</button>
                <button className="small" aria-label={t('cc.removeOf', { name: c.fullName })} disabled={a.busy} onClick={async () => { if (await a.run(() => api('DELETE', `${path}/${c.id}`))) d.reload(); }}>{t('cc.remove')}</button></div>}
            </li>))}</ul>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {edit && (editing === 'new' ? <ContactForm path={path} onDone={done} onCancel={() => setEditing(null)} /> : <div><button onClick={() => setEditing('new')}>{t('cc.add')}</button></div>)}
    </section>
  );
}

function ContactForm({ path, contact, onDone, onCancel }: { path: string; contact?: Contact; onDone: () => void; onCancel: () => void }) {
  const { t } = useT();
  const a = useAction();
  const [f, setF] = useState({ fullName: contact?.fullName ?? '', jobTitle: contact?.jobTitle ?? '', roles: contact?.roles ?? (['BOOKINGS'] as Role[]), phone: contact?.phone ?? '', email: contact?.email ?? '', note: contact?.note ?? '' });
  const ok = f.fullName.trim().length >= 2 && f.roles.length > 0 && (!!f.phone.trim() || !!f.email.trim());
  const save = async () => {
    const body = { fullName: f.fullName.trim(), jobTitle: f.jobTitle.trim() || null, roles: f.roles, phone: f.phone.trim() || null, email: f.email.trim() || null, note: f.note.trim() || null };
    if (await a.run(() => contact ? api('PATCH', `${path}/${contact.id}`, { ...body, version: contact.version }) : api('POST', path, body))) onDone();
  };
  return (
    <div className="card inner stack" role="group" aria-label={contact ? t('cc.editOf', { name: contact.fullName }) : t('cc.add')}>
      <div className="grid2"><label>{t('cc.name')}<input value={f.fullName} maxLength={120} onChange={(e) => setF({ ...f, fullName: e.target.value })} /></label>
        <label>{t('cc.jobTitle')}<input value={f.jobTitle} maxLength={80} onChange={(e) => setF({ ...f, jobTitle: e.target.value })} /></label></div>
      <div className="stack" role="group" aria-labelledby="cc-roles"><span id="cc-roles">{t('cc.roles')}</span>
        <div className="chips wrap">{ROLES.map((r) => <label key={r} className="check"><input type="checkbox" checked={f.roles.includes(r)} onChange={(e) => setF({ ...f, roles: e.target.checked ? [...f.roles, r] : f.roles.filter((x) => x !== r) })} /> {t(`cc.role.${r}` as Key)}</label>)}</div></div>
      <div className="grid2"><label>{t('cc.phone')}<input type="tel" dir="ltr" value={f.phone} maxLength={40} onChange={(e) => setF({ ...f, phone: e.target.value })} /></label>
        <label>{t('cc.email')}<input type="email" dir="ltr" value={f.email} maxLength={160} onChange={(e) => setF({ ...f, email: e.target.value })} /></label></div>
      <label>{t('cc.note')}<input value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
      {!ok && <span className="muted small">{t('cc.needOne')}</span>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !ok} onClick={save}>{t('cc.save')}</button><button onClick={onCancel}>{t('cc.cancel')}</button></div>
    </div>
  );
}

/** The guests whose profile says they work for this company. */
export function CompanyPeople({ companyId }: { companyId: string }) {
  const { t } = useT();
  const d = useLive<{ items: Array<{ linkId: string; relation: string | null; guest: { id: string; fullName: string; phone: string | null; vip: boolean } }> }>(`/v1/companies/${companyId}/people`, 120_000);
  if (!d.data) return <Waiting on={d} rows={1} />;
  return (
    <section className="stack" aria-labelledby={`cp-${companyId}`}>
      <h3 id={`cp-${companyId}`}>{t('cc.people')}</h3>
      <p className="muted small">{t('cc.peopleHelp')}</p>
      {d.data.items.length === 0 ? <p className="muted small">{t('cc.noPeople')}</p> : (
        <ul className="plain small">{d.data.items.map((p) => (
          <li key={p.linkId} className="row between wrap"><span>{p.guest.fullName}{p.relation ? <span className="muted"> · {p.relation}</span> : null}</span><span dir="ltr" className="muted">{p.guest.phone}</span></li>))}</ul>)}
    </section>
  );
}

/** Phase 2, work package D2, slice 2: the company's standing billing instructions (11.04), applied by the bill routing to each new booking for it. */
const PAYS = ['ROOM', 'FNB', 'LAUNDRY', 'MINIBAR', 'TRANSPORT', 'PAID_OUT', 'OTHER'] as const;
export function CompanyBilling({ companyId, archived }: { companyId: string; archived: boolean }) {
  const { t } = useT();
  const { can } = useAuth();
  const path = `/v1/companies/${companyId}/billing`;
  const d = useLive<{ pays: string[]; note: string | null; noReminders: boolean; version: number }>(path, 300_000);
  const a = useAction();
  const [f, setF] = useState<{ pays: string[]; note: string; noReminders: boolean } | null>(null);
  const [saved, setSaved] = useState(false);
  if (!d.data) return <Waiting on={d} rows={1} />;
  const edit = can('company.manage') && !archived;
  const cur = f ?? { pays: d.data.pays, note: d.data.note ?? '', noReminders: d.data.noReminders };
  const dirty = !!f && (f.pays.join() !== d.data.pays.join() || f.note.trim() !== (d.data.note ?? '') || f.noReminders !== d.data.noReminders);
  const save = async () => { setSaved(false); if (await a.run(() => api('PUT', path, { pays: cur.pays, note: cur.note.trim() || null, noReminders: cur.noReminders, version: d.data!.version }))) { setF(null); setSaved(true); d.reload(); } };
  return (
    <section className="stack" aria-labelledby={`cbi-${companyId}`}>
      <h3 id={`cbi-${companyId}`}>{t('cbi.title')}</h3>
      <p className="muted small">{t('cbi.help')}</p>
      {edit ? (<>
        <div className="stack" role="group" aria-labelledby={`cbi-p-${companyId}`}><span id={`cbi-p-${companyId}`}>{t('cbi.pays')}</span>
          <div className="chips wrap">{PAYS.map((k) => <label key={k} className="check"><input type="checkbox" checked={cur.pays.includes(k)} onChange={(e) => { setSaved(false); setF({ ...cur, pays: e.target.checked ? PAYS.filter((x) => x === k || cur.pays.includes(x)) : cur.pays.filter((x) => x !== k) }); }} /> {t(`bw.key.${k}` as Key)}</label>)}</div></div>
        <label>{t('cbi.note')}<input value={cur.note} maxLength={500} placeholder={t('cbi.noteHint')} onChange={(e) => { setSaved(false); setF({ ...cur, note: e.target.value }); }} /></label>
        <label className="check"><input type="checkbox" checked={cur.noReminders} onChange={(e) => { setSaved(false); setF({ ...cur, noReminders: e.target.checked }); }} /> {t('rem.noReminders')}</label>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {saved && <p className="okbox" role="status">{t('cbi.saved')}</p>}
        <div><button className="primary" disabled={a.busy || !dirty} onClick={save}>{t('cbi.save')}</button></div>
      </>) : d.data.pays.length === 0 ? <p className="muted small">{t('cbi.none')}</p> : (
        <p className="small">{t('cbi.pays')}: {d.data.pays.map((k) => t(`bw.key.${k}` as Key)).join(', ')}{d.data.note ? ` · ${d.data.note}` : ''}</p>)}
    </section>
  );
}
