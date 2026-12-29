import { useState } from 'react';
import { api } from '../api/client.js';
import { LANGUAGE_NAMES, LOCALES, useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

interface Assignment { id: string; roleKey: string; role: string; scopeType: string; scopeId: string | null; scope: string | null; validTo: string | null }
/** What the person may take off a price at one place before a manager has to agree. null: no limit. Only places where a limit applies are listed, so not a manager's. */
interface DiscountLimit { scopeType: string; scopeId: string | null; scope: string | null; maxDiscountPct: number | null }
interface User { id: string; email: string; fullName: string; phone: string | null; status: string; mfaEnabled: boolean; locale: string; lastLogin: string | null; assignments: Assignment[]; discountLimits: DiscountLimit[] }
interface Role { key: string; name: string; permissions: string[]; discounts: 'NONE' | 'LIMITED' | 'FREE' }
interface Preset { key: string; name: string; description: string; roles: string[] }
const tone = (s: string) => (s === 'ACTIVE' ? 'clean' : s === 'INVITED' ? 'warn' : 'neutral') as 'clean' | 'warn' | 'neutral';
const linkFor = (token: string) => `${window.location.origin}/?invite=${encodeURIComponent(token)}&tenant=${encodeURIComponent((() => { try { return localStorage.getItem('hos.tenant') ?? ''; } catch { return ''; } })())}`;

/** Staff: who can sign in, what each person may do and where, and the care of their accounts. */
export function Staff() {
  const { t } = useT();
  const list = useLive<{ items: User[] }>('/v1/users', 60_000);
  const [open, setOpen] = useState<string | null>(null); const [adding, setAdding] = useState(false); const [link, setLink] = useState<{ name: string; url: string } | null>(null);
  const withStepUp = useStepUp();
  const [q, setQ] = useState('');
  const shown = (list.data?.items ?? []).filter((u) => !q.trim() || `${u.fullName} ${u.email}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <section className="stack">
      <h2>{t('nav.staff')}</h2>
      <div className="row"><input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('st.search')} aria-label={t('st.search')} /><button className="primary" onClick={() => setAdding(true)}>{t('st.add')}</button></div>
      {!list.data ? <Waiting on={list} /> : shown.length === 0 ? <Empty text={t('common.none')} /> : (
        <ul className="plain rows">{shown.map((u) => (
          <li key={u.id}><button className="row-card" onClick={() => setOpen(u.id)}>
            <span className="rc-main"><strong>{u.fullName}</strong><span className="muted small" dir="ltr">{u.email}</span><span className="muted small">{u.assignments.length ? u.assignments.map((a) => `${a.role}${a.scope ? ` · ${a.scope}` : ''}`).join(' · ') : t('st.noRoles')}</span></span>
            <span className="rc-side"><Badge tone={tone(u.status)}>{t(`st.s.${u.status}` as Key)}</Badge>{!u.mfaEnabled && u.status === 'ACTIVE' && <span className="muted small">{t('st.noMfa')}</span>}</span>
          </button></li>))}</ul>)}
      {adding && <AddSheet onDone={(name, url) => { setAdding(false); list.reload(); setLink({ name, url }); }} onClose={() => setAdding(false)} />}
      {link && <LinkSheet name={link.name} url={link.url} onClose={() => setLink(null)} />}
      {open && list.data && <UserSheet user={list.data.items.find((u) => u.id === open)!} onChanged={list.reload} onLink={(name, url) => setLink({ name, url })} onClose={() => setOpen(null)} stepUp={withStepUp} />}
    </section>
  );
}

function LinkSheet({ name, url, onClose }: { name: string; url: string; onClose: () => void }) {
  const { t } = useT();
  return (
    <Sheet title={name} onClose={onClose}>
      <p className="warnbox">{t('st.linkHelp')}</p>
      <p dir="ltr" style={{ wordBreak: 'break-all', fontFamily: 'monospace' }}>{url}</p>
      <div className="actions"><button className="primary" onClick={() => { void navigator.clipboard?.writeText(url); }}>{t('st.copy')}</button><a className="button" href={`https://wa.me/?text=${encodeURIComponent(url)}`} target="_blank" rel="noreferrer">{t('wa.send')}</a><button onClick={onClose}>{t('common.close')}</button></div>
    </Sheet>
  );
}

function AddSheet({ onDone, onClose }: { onDone: (name: string, url: string) => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const withStepUp = useStepUp();
  // a new person starts in the branch's default language (D7, 03.16); they can change it on their profile
  const [email, setEmail] = useState(''); const [name, setName] = useState(''); const [lang, setLang] = useState<Locale>(property?.defaultLocale ?? locale);
  const { busy, problem, run } = useAction();
  const go = async () => { const r = await run(() => withStepUp(() => api<{ fullName: string; invite: { token: string } }>('POST', '/v1/users', { email: email.trim(), fullName: name.trim(), locale: lang }))); if (r) onDone(r.fullName, linkFor(r.invite.token)); };
  return (
    <Sheet title={t('st.add')} onClose={onClose}>
      <label>{t('ci.name')}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus /></label>
      <label>{t('login.email')}<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} dir="ltr" /></label>
      <label>{t('st.lang')}<select value={lang} onChange={(e) => setLang(e.target.value as Locale)}>{LOCALES.map((l) => <option key={l} value={l} lang={l}>{LANGUAGE_NAMES[l]}</option>)}</select></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || name.trim().length < 2 || !email.includes('@')} onClick={go}>{t('st.createLink')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

const okPct = (s: string) => /^\d{1,3}(\.\d{1,2})?$/.test(s.trim()) && Number(s) <= 100;

/** "Up to 10% without a manager", or no limit at all. */
function LimitFields({ pct, none, onPct, onNone }: { pct: string; none: boolean; onPct: (v: string) => void; onNone: (v: boolean) => void }) {
  const { t } = useT();
  return (
    <div className="stack">
      <label>{t('st.limitLabel')}<input value={none ? '' : pct} disabled={none} onChange={(e) => onPct(e.target.value)} inputMode="decimal" dir="ltr" maxLength={6} aria-invalid={!none && !okPct(pct)} style={{ display: 'block', maxWidth: 140 }} /></label>
      <label className="check"><input type="checkbox" checked={none} onChange={(e) => onNone(e.target.checked)} /> {t('st.limitNone')}</label>
      <p className="muted small">{t('st.limitHelp')}</p>
    </div>
  );
}

/** The limit a person has at one place, and changing it. It holds for all their roles there and applies at once. */
function LimitRow({ user, limit, canChange, stepUp, onChanged }: { user: User; limit: DiscountLimit; canChange: boolean; stepUp: <T>(fn: () => Promise<T>) => Promise<T>; onChanged: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [edit, setEdit] = useState<{ pct: string; none: boolean } | null>(null); const [saved, setSaved] = useState(false);
  const save = async () => {
    const r = await run(() => stepUp(() => api('PUT', `/v1/users/${user.id}/discount-limit`, { scopeType: limit.scopeType, scopeId: limit.scopeId, maxDiscountPct: edit!.none ? null : Number(edit!.pct) })));
    if (r) { setEdit(null); setSaved(true); onChanged(); }
  };
  return (
    <div className="card inner stack small">
      <div className="row between"><span><strong>{limit.scope ?? t('st.wholeBusiness')}</strong><br />{limit.maxDiscountPct === null ? t('st.limitIsNone') : t('st.limitIs', { pct: limit.maxDiscountPct })}</span>
        {canChange && !edit && <button onClick={() => { setSaved(false); setEdit({ pct: String(limit.maxDiscountPct ?? ''), none: limit.maxDiscountPct === null }); }}>{t('st.limitChange')}</button>}</div>
      {edit && (<>
        <LimitFields pct={edit.pct} none={edit.none} onPct={(pct) => setEdit({ ...edit, pct })} onNone={(none) => setEdit({ ...edit, none })} />
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || (!edit.none && !okPct(edit.pct))} onClick={save}>{t('st.limitSave')}</button><button onClick={() => setEdit(null)}>{t('common.cancel')}</button></div></>)}
      {saved && !edit && <p className="ok" role="status">✓ {t('st.limitSaved')}</p>}
    </div>
  );
}

function UserSheet({ user, onChanged, onLink, onClose, stepUp }: { user: User; onChanged: () => void; onLink: (name: string, url: string) => void; onClose: () => void; stepUp: <T>(fn: () => Promise<T>) => Promise<T> }) {
  const { t } = useT();
  const { me, property } = useAuth();
  const roles = useLive<{ items: Role[]; presets: Preset[]; permissionLabels: Record<string, string>; usualDiscountPct: number }>('/v1/roles', 300_000);
  const props = useLive<{ items: Array<{ id: string; name: string }> }>('/v1/properties', 300_000);
  const [phone, setPhone] = useState(user.phone ?? ''); const [pick, setPick] = useState<string[]>([]); const [drop, setDrop] = useState<string[]>([]); const [scope, setScope] = useState<string>(property?.id ?? 'TENANT'); const [reason, setReason] = useState('');
  const [note, setNote] = useState<string | null>(null);
  const [limit, setLimit] = useState<string | null>(null); const [noLimit, setNoLimit] = useState(false);      // for the roles being given; null: the usual one, not touched
  const { busy, problem, run } = useAction();
  const self = me?.user.id === user.id;
  const act = async (fn: () => Promise<unknown>) => { if (await run(() => stepUp(fn))) { onChanged(); setReason(''); return true; } return false; };
  const need = reason.trim().length >= 3;
  const here = (a: Assignment) => (scope === 'TENANT' ? a.scopeType === 'TENANT' : a.scopeId === scope);
  const held = new Set(user.assignments.filter(here).map((a) => a.roleKey));
  const byKey = new Map((roles.data?.items ?? []).map((r) => [r.key, r]));
  const labels = roles.data?.permissionLabels ?? {};
  const allowed = [...new Set([...held, ...pick].flatMap((k) => byKey.get(k)?.permissions ?? []))].map((p) => labels[p] ?? p).sort();
  // a limit is asked for when a desk role is given to someone who has none here yet, unless a manager's role makes it pointless
  const usual = String(roles.data?.usualDiscountPct ?? ''); const pctText = limit ?? usual;
  const freeHere = user.assignments.some((a) => (a.scopeType === 'TENANT' || here(a)) && byKey.get(a.roleKey)?.discounts === 'FREE') || pick.some((k) => byKey.get(k)?.discounts === 'FREE');
  const asksLimit = !freeHere && pick.some((k) => byKey.get(k)?.discounts === 'LIMITED') && ![...held].some((k) => byKey.get(k)?.discounts === 'LIMITED');
  const toggle = (k: string) => { setNote(null); setPick(pick.includes(k) ? pick.filter((x) => x !== k) : [...pick, k]); };
  const give = async () => {
    const r = await run(() => stepUp(() => api<{ given: unknown[]; already: string[] }>('POST', `/v1/users/${user.id}/roles/bulk`, { roleKeys: pick, scopeType: scope === 'TENANT' ? 'TENANT' : 'PROPERTY', scopeId: scope === 'TENANT' ? null : scope, limits: asksLimit ? { maxDiscountPct: noLimit ? null : Number(pctText) } : {} })));
    if (r) { setPick([]); setLimit(null); setNoLimit(false); setNote(t('st.gaveN', { n: r.given.length })); onChanged(); }
  };
  return (
    <Sheet title={user.fullName} onClose={onClose}>
      <p className="muted small" dir="ltr">{user.email} · <Badge tone={tone(user.status)}>{t(`st.s.${user.status}` as Key)}</Badge>{user.lastLogin ? ` · ${new Date(user.lastLogin).toLocaleDateString()}` : ''}</p>
      <div className="row"><label>{t('bk.phone')}<input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" inputMode="tel" /></label><button disabled={busy || phone.trim() === (user.phone ?? '')} onClick={() => act(() => api('PUT', `/v1/users/${user.id}/phone`, { phone: phone.trim() || null }))}>{t('common.save')}</button></div>
      <p className="muted small">{t('st.phoneNote')}</p>
      <h3>{t('st.roles')}</h3>
      {user.assignments.length === 0 && <p className="muted small">{t('st.noRoles')}</p>}
      <ul className="plain">{user.assignments.map((a) => (
        <li key={a.id} className="row between small">
          <label className="check">{!self && <input type="checkbox" checked={drop.includes(a.id)} onChange={() => setDrop(drop.includes(a.id) ? drop.filter((x) => x !== a.id) : [...drop, a.id])} />} <span><strong>{a.role}</strong> · {a.scope ?? t('st.wholeBusiness')}{a.validTo ? ` · ${a.validTo.slice(0, 10)}` : ''}</span></label></li>))}</ul>
      {user.discountLimits.map((l) => <LimitRow key={`${l.scopeType}${l.scopeId}`} user={user} limit={l} canChange={!self} stepUp={stepUp} onChanged={onChanged} />)}
      {!self && drop.length > 0 && <button disabled={busy || !need} onClick={async () => { if (await act(() => api('POST', `/v1/users/${user.id}/roles/remove`, { assignmentIds: drop, reason: reason.trim() }))) setDrop([]); }}>{t('st.removeN', { n: drop.length })}</button>}
      {!self && (<div className="card inner stack">
        <strong>{t('st.giveRoles')}</strong>
        <label>{t('st.where')}<select value={scope} onChange={(e) => { setScope(e.target.value); setPick([]); setLimit(null); setNoLimit(false); }}><option value="TENANT">{t('st.wholeBusiness')}</option>{props.data?.items.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
        {(roles.data?.presets.length ?? 0) > 0 && (<fieldset className="stack"><legend>{t('st.presets')}</legend><p className="muted small">{t('st.presetsHelp')}</p>
          <div className="chips wrap">{roles.data!.presets.map((p) => <button key={p.key} type="button" className="chip" title={p.description} onClick={() => { setNote(null); setPick([...new Set([...pick, ...p.roles.filter((k) => !held.has(k))])]); }}>{p.name}</button>)}</div></fieldset>)}
        <fieldset className="stack"><legend>{t('st.chooseRoles')}</legend>
          {!roles.data ? <Waiting on={roles} /> : roles.data.items.map((r) => (
            <div key={r.key} className="stack small">
              <label className="check"><input type="checkbox" checked={held.has(r.key) || pick.includes(r.key)} disabled={held.has(r.key) || busy} onChange={() => toggle(r.key)} /> <strong>{r.name}</strong>{held.has(r.key) && <span className="muted"> · {t('st.has')}</span>}</label>
              <details><summary className="muted small">{t('st.allows', { n: r.permissions.length })}</summary><ul className="small">{r.permissions.map((p) => <li key={p}>{labels[p] ?? p}</li>)}</ul></details>
            </div>))}
        </fieldset>
        {allowed.length > 0 && <details><summary><strong>{t('st.together', { n: allowed.length })}</strong></summary><ul className="small">{allowed.map((p) => <li key={p}>{p}</li>)}</ul></details>}
        {asksLimit && <LimitFields pct={pctText} none={noLimit} onPct={setLimit} onNone={setNoLimit} />}
        <p className="muted small">{t('st.secondPerson')}</p>
        <button className="primary" disabled={busy || pick.length === 0 || (asksLimit && !noLimit && !okPct(pctText))} onClick={give}>{t('st.giveN', { n: pick.length })}</button>
        {note && <p className="ok small" role="status">✓ {note}</p>}
      </div>)}
      {!self && (<>
        <label>{t('common.reason')}<input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <div className="row">
          {user.status !== 'DISABLED' && <button disabled={busy} onClick={() => act(async () => { const r = await api<{ invite: { token: string } }>('POST', `/v1/users/${user.id}/invite`); onLink(user.fullName, linkFor(r.invite.token)); })}>{t('st.newLink')}</button>}
          {user.status !== 'DISABLED' ? <button disabled={busy || !need} onClick={() => act(() => api('POST', `/v1/users/${user.id}/disable`, { reason: reason.trim() }))}>{t('st.disable')}</button> : <button disabled={busy || !need} onClick={() => act(() => api('POST', `/v1/users/${user.id}/enable`, { reason: reason.trim() }))}>{t('st.enable')}</button>}
          {user.mfaEnabled && <button disabled={busy || !need} onClick={() => act(() => api('POST', `/v1/users/${user.id}/reset-mfa`, { reason: reason.trim() }))}>{t('st.resetMfa')}</button>}
        </div></>)}
      {self && <p className="muted small">{t('st.selfNote')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </Sheet>
  );
}
