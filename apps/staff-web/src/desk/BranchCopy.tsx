import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine } from '../ui/kit.js';

interface Branch { id: string; name: string; code: string; currency: string }
type Val = string | number | boolean | null | undefined;
interface Change { field: string; from?: Val; to?: Val }
type Action = 'CREATE' | 'UPDATE' | 'NOTHING' | 'CANNOT' | 'SKIP';
interface PlanAt { propertyId: string; name: string; action: Action; reason?: string; parentCode?: string; changes: Change[]; prices: Array<{ roomType: string; name: string; from: string | null; to: string }>; missingRoomTypes: string[]; packages: { add: string[]; missing: string[] }; startsOff?: boolean }
interface PlanCopyResult { plan: { code: string; name: string }; prices: boolean; applied: boolean; branches: PlanAt[] }
interface Item { code: string; name: string; action: Action; reason?: string; changes: Change[]; startsOff?: boolean }
interface Part { items: Item[]; same?: number; cannot?: string }
interface SettingsResult { from: { id: string; name: string }; applied: boolean; roomTypes?: Part; extras?: Part; packages?: Part; policies?: { changes: Change[] } }
const PARTS = ['roomTypes', 'extras', 'packages', 'policies'] as const;
const tone = (a: Action) => (a === 'CREATE' ? 'clean' : a === 'UPDATE' ? 'warn' : 'neutral') as 'clean' | 'warn' | 'neutral';

/** The branches this person may copy to and from (D7). */
export const useCopyBranches = (base: string) => useLive<{ rates: Branch[]; settingsFrom: Branch[] }>(`${base}/copy-branches`, 300_000);

/** One change, in words: the field, and from what to what when the values are short enough to show. */
function ChangeLine({ c }: { c: Change }) {
  const { t } = useT();
  const v = (x: Val) => (x === null || x === undefined || x === '' ? '—' : x === true ? t('common.yes') : x === false ? t('common.no') : String(x));
  const label = t(`bc.f.${c.field}` as Key);
  if (c.field === 'part') return <li>{t('bc.part')}: <span dir="ltr">{v(c.to)}</span></li>;
  return <li>{label}{'from' in c || 'to' in c ? <>: <span dir="ltr">{v(c.from)}</span> → <span dir="ltr">{v(c.to)}</span></> : ` · ${t('bc.changed')}`}</li>;
}

/** Copies the rate on screen to chosen branches, matched by its code; prices go by room type code. Shown first as what would change at each branch. */
export function PlanCopy({ base, planId, planName }: { base: string; planId: string; planName: string }) {
  const { t } = useT();
  const br = useCopyBranches(base);
  const [open, setOpen] = useState(false); const [to, setTo] = useState<string[]>([]); const [prices, setPrices] = useState(true);
  const [res, setRes] = useState<PlanCopyResult | null>(null); const a = useAction();
  const branches = br.data?.rates ?? [];
  if (!branches.length) return null;
  const cur = (id: string) => branches.find((b) => b.id === id)?.currency ?? 'PKR';
  const go = async (apply: boolean) => { const r = await a.run(() => api<PlanCopyResult>('POST', `${base}/rate-plans/${planId}/copy`, { to, prices, apply })); if (r) setRes(r); };
  const pick = (id: string) => { setRes(null); setTo(to.includes(id) ? to.filter((x) => x !== id) : [...to, id]); };
  return (
    <div className="card inner stack" aria-label={t('bc.planTitle')}>
      <div className="row between"><strong>{t('bc.planTitle')}</strong>{!open && <button onClick={() => setOpen(true)}>{t('bc.planOpen')}</button>}</div>
      {open && <>
        <p className="muted small">{t('bc.planHelp', { plan: planName })}</p>
        <fieldset className="stack"><legend className="small">{t('bc.toBranches')}</legend>
          {branches.map((b) => <label key={b.id} className="row"><input type="checkbox" checked={to.includes(b.id)} onChange={() => pick(b.id)} /> {b.name}</label>)}</fieldset>
        <label className="row"><input type="checkbox" checked={prices} onChange={(e) => { setPrices(e.target.checked); setRes(null); }} /> {t('bc.withPrices')}</label>
        {res && <div className="stack" role="status">
          {res.applied && <p className="ok">✓ {t('bc.planDone')}</p>}
          {res.branches.map((b) => <div key={b.propertyId} className="card inner stack small">
            <div className="row between"><strong>{b.name}</strong><Badge tone={tone(b.action)}>{t(`bc.a.${b.action}` as Key)}</Badge></div>
            {b.reason && <span className="muted">{t(`bc.r.${b.reason}` as Key, { code: b.parentCode ?? '' })}</span>}
            {b.startsOff && <span className="muted">{t('bc.startsOff')}</span>}
            {b.changes.length > 0 && <ul className="plain">{b.changes.map((c) => <ChangeLine key={c.field} c={c} />)}</ul>}
            {b.prices.length > 0 && <ul className="plain">{b.prices.map((p) => <li key={p.roomType}>{p.name} <span dir="ltr" className="muted">{p.roomType}</span>: <span dir="ltr">{p.from ? money({ amount: p.from, currency: cur(b.propertyId) }) : '—'}</span> → <span dir="ltr">{money({ amount: p.to, currency: cur(b.propertyId) })}</span></li>)}</ul>}
            {b.missingRoomTypes.length > 0 && <span className="muted">{t('bc.missingTypes', { codes: b.missingRoomTypes.join(', ') })}</span>}
            {b.packages.add.length > 0 && <span>{t('bc.pkgAdd', { codes: b.packages.add.join(', ') })}</span>}
            {b.packages.missing.length > 0 && <span className="muted">{t('bc.pkgMissing', { codes: b.packages.missing.join(', ') })}</span>}
          </div>)}
        </div>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions">
          {(!res || res.applied) && <button className={res ? '' : 'primary'} disabled={a.busy || !to.length} onClick={() => go(false)}>{t('bc.preview')}</button>}
          {res && !res.applied && <button className="primary" disabled={a.busy || !res.branches.some((b) => b.action === 'CREATE' || b.action === 'UPDATE')} onClick={() => go(true)}>{t('bc.planApply')}</button>}
          <button onClick={() => { setOpen(false); setRes(null); setTo([]); }}>{t('common.close')}</button>
        </div>
      </>}
    </div>
  );
}

/** A rate that is switched off is not offered anywhere; a copied rate arrives switched off and is switched on here when its prices are right. */
export function PlanSwitch({ base, plan, onSaved }: { base: string; plan: { id: string; status: string; version: number }; onSaved: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const a = useAction(); const [sure, setSure] = useState(false);
  if (!can('rate.manage')) return plan.status === 'ACTIVE' ? null : <p className="warnbox small">{t('bc.isOff')}</p>;
  const go = async (status: 'ACTIVE' | 'INACTIVE') => { if (await a.run(() => api('PATCH', `${base}/rate-plans/${plan.id}`, { status, version: plan.version }))) { setSure(false); onSaved(); } };
  return plan.status === 'ACTIVE'
    ? <div className="row">{sure ? <><span className="small">{t('bc.offSure')}</span><button onClick={() => go('INACTIVE')} disabled={a.busy}>{t('bc.switchOff')}</button><button className="link" onClick={() => setSure(false)}>{t('common.cancel')}</button></>
      : <button className="link" onClick={() => setSure(true)}>{t('bc.switchOff')}</button>}<ErrorLine code={a.problem?.code} detail={a.problem?.detail} /></div>
    : <div className="warnbox stack small" role="status"><span>{t('bc.isOff')}</span><div className="actions"><button className="primary" disabled={a.busy} onClick={() => go('ACTIVE')}>{t('bc.switchOn')}</button></div><ErrorLine code={a.problem?.code} detail={a.problem?.detail} /></div>;
}

/** Administration: copy room types, extras, packages and house policies from another branch to this one, after seeing what would change. */
export function CopySettings() {
  const { t } = useT(); const { property } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const br = useCopyBranches(base);
  const [from, setFrom] = useState(''); const [parts, setParts] = useState<string[]>([...PARTS]);
  const [res, setRes] = useState<SettingsResult | null>(null); const a = useAction();
  const go = async (apply: boolean) => { const r = await a.run(() => api<SettingsResult>('POST', `${base}/copy-settings`, { from, parts, apply })); if (r) setRes(r); };
  const toggle = (p: string) => { setRes(null); setParts(parts.includes(p) ? parts.filter((x) => x !== p) : [...parts, p]); };
  const anything = !!res && ((['roomTypes', 'extras', 'packages'] as const).some((k) => res[k]?.items.some((x) => x.action === 'CREATE' || x.action === 'UPDATE')) || !!res.policies?.changes.length);
  const branches = br.data?.settingsFrom ?? [];
  return (
    <section className="stack">
      <h2>{t('bc.nav')}</h2>
      <p className="muted">{t('bc.settingsHelp', { branch: property!.name })}</p>
      {br.data && !branches.length ? <p>{t('bc.noBranches')}</p> : <div className="card stack">
        <label>{t('bc.fromBranch')}<select value={from} onChange={(e) => { setFrom(e.target.value); setRes(null); }}><option value="">{t('bc.choose')}</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
        <fieldset className="stack"><legend className="small">{t('bc.what')}</legend>
          {PARTS.map((p) => <label key={p} className="row"><input type="checkbox" checked={parts.includes(p)} onChange={() => toggle(p)} /> {t(`bc.p.${p}` as Key)} <span className="muted small">{t(`bc.p.${p}.help` as Key)}</span></label>)}</fieldset>
        {res && <div className="stack" role="status" aria-label={t('bc.result')}>
          {res.applied && <p className="ok">✓ {t('bc.settingsDone', { branch: res.from.name })}</p>}
          {(['roomTypes', 'extras', 'packages'] as const).filter((k) => res[k]).map((k) => <div key={k} className="card inner stack small"><strong>{t(`bc.p.${k}` as Key)}</strong>
            {res[k]!.cannot ? <span className="muted">{t(`bc.r.${res[k]!.cannot}` as Key, { code: '' })}</span>
              : !res[k]!.items.length ? <span className="muted">{t('bc.allSame')}</span>
              : <ul className="plain stack">{res[k]!.items.map((x) => <li key={x.code}><div className="row between"><span>{x.name} <span dir="ltr" className="muted">{x.code}</span></span><Badge tone={tone(x.action)}>{t(`bc.a.${x.action}` as Key)}</Badge></div>
                {x.reason && <span className="muted">{t(`bc.r.${x.reason}` as Key, { code: '' })}</span>}{x.startsOff && <span className="muted"> {t('bc.startsOff')}</span>}
                {x.changes.length > 0 && x.action !== 'CREATE' && <ul className="plain">{x.changes.map((c) => <ChangeLine key={c.field} c={c} />)}</ul>}
                {x.action === 'CREATE' && x.changes.some((c) => c.field === 'part') && <ul className="plain">{x.changes.map((c, i) => <ChangeLine key={i} c={c} />)}</ul>}</li>)}</ul>}
            {!!res[k]!.same && <span className="muted">{t('bc.sameCount', { n: String(res[k]!.same) })}</span>}</div>)}
          {res.policies && <div className="card inner stack small"><strong>{t('bc.p.policies')}</strong>
            {!res.policies.changes.length ? <span className="muted">{t('bc.allSame')}</span> : <ul className="plain">{res.policies.changes.map((c) => <ChangeLine key={c.field} c={c} />)}</ul>}</div>}
        </div>}
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        <div className="actions">
          {(!res || res.applied) && <button className={res ? '' : 'primary'} disabled={a.busy || !from || !parts.length} onClick={() => go(false)}>{t('bc.preview')}</button>}
          {res && !res.applied && <button className="primary" disabled={a.busy || !anything} onClick={() => go(true)}>{t('bc.settingsApply', { branch: property!.name })}</button>}
        </div>
      </div>}
    </section>
  );
}
