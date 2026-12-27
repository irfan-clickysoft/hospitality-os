import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';

/** Phase 2, work package D1 (docs/opera-gap-analysis/03-phase-2-plan.md): packages a rate includes (breakfast, dinner, a transfer), each part with its own charge code
 *  so the night audit posts it as food or transport and it is taxed as such; the guest pays the rate as before. */
export interface Part { id?: string; name: string; txnCode: string; price: string; basis: Basis; rhythm: Rhythm; usedOn?: UsedOn }
export interface Pkg { id: string; code: string; name: string; description: string | null; exclusions: string[]; sellFrom: string | null; sellTo: string | null; status: 'ACTIVE' | 'INACTIVE'; version: number; parts: Part[]; plans: Array<{ id: string; name: string }> }
type Basis = 'PER_ROOM' | 'PER_ADULT' | 'PER_CHILD' | 'PER_PERSON';
type Rhythm = 'EACH_NIGHT' | 'ARRIVAL_NIGHT';
type UsedOn = 'SAME_DAY' | 'NEXT_DAY' | 'NOT_COUNTED';
const USED_ON: UsedOn[] = ['SAME_DAY', 'NEXT_DAY', 'NOT_COUNTED'];
/** When a part counts as used (slice 3): breakfast the morning after its night, a part with no price not at all, anything else on its night's day. */
const usedOnOf = (p: Part): UsedOn => p.usedOn ?? (/breakfast|ناشت/i.test(p.name) ? 'NEXT_DAY' : Number(p.price) > 0 ? 'SAME_DAY' : 'NOT_COUNTED');
const BASES: Basis[] = ['PER_ROOM', 'PER_ADULT', 'PER_CHILD', 'PER_PERSON'];
const RHYTHMS: Rhythm[] = ['EACH_NIGHT', 'ARRIVAL_NIGHT'];
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const CODE = /^[A-Z0-9_-]{2,16}$/;
const blankPart = (): Part => ({ name: '', txnCode: 'FNB', price: '', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' });

/** The packages of this hotel: what each includes, at what part of the rate, and which rates include it. */
export function Packages({ base, onChanged, tick = 0 }: { base: string; onChanged?: () => void; /** bumped when a rate's packages change, to show the new list of rates */ tick?: number }) {
  const { t, locale } = useT(); const { can } = useAuth(); const edit = can('rate.manage');
  const list = useLive<{ items: Pkg[]; chargeCodes: Array<{ code: string; name: string }> }>(`${base}/packages`, 120_000);
  const [open, setOpen] = useState<Pkg | 'new' | null>(null);
  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } list.reload(); }, [tick]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [showOff, setShowOff] = useState(false);     // packages switched off are kept (bookings may still carry them) but out of the way
  const items = list.data?.items ?? [];
  const off = items.filter((p) => p.status === 'INACTIVE');
  const shown = showOff ? items : items.filter((p) => p.status === 'ACTIVE');
  return (
    <section className="card stack" aria-labelledby="h-pkg">
      <h3 id="h-pkg">{t('pk.title')}</h3>
      <p className="muted small">{t('pk.help')}</p>
      {shown.length > 0 ? (
        <ul className="rows stack" aria-label={t('pk.title')}>{shown.map((p) => (
          <li key={p.id} className="linecard" aria-label={p.name}>
            <div className="row between"><span><strong>{p.name}</strong> <span className="muted small" dir="ltr">{p.code}</span></span>{p.status === 'INACTIVE' ? <StatusBadge tone="neutral" icon="clock">{t('pk.off')}</StatusBadge> : null}</div>
            <p className="small">{t('pk.parts')}: {p.parts.map((x) => `${x.name} (${x.price} ${t(`pk.basis.${x.basis}` as Key)}${x.rhythm === 'ARRIVAL_NIGHT' ? `, ${t('pk.rhythm.ARRIVAL_NIGHT')}` : ''})`).join(' · ')}</p>
            {p.exclusions.length ? <p className="small muted">{t('pk.notIncluded')}: {p.exclusions.join(', ')}</p> : null}
            <p className="small">{t('pk.plans')}: {p.plans.length ? p.plans.map((x) => x.name).join(', ') : <span className="muted">{t('pk.noPlans')}</span>} · {t('pk.sale')}: {p.sellFrom || p.sellTo ? `${p.sellFrom ? shortDate(p.sellFrom, locale) : '…'} – ${p.sellTo ? shortDate(p.sellTo, locale) : '…'}` : t('pk.always')}</p>
            {edit && <div className="actions"><button className="small" onClick={() => setOpen(p)}>{t('pk.change')}</button></div>}
          </li>))}</ul>
      ) : list.data && !off.length ? <p className="muted small">{t('pk.none')}</p> : null}
      {off.length > 0 && <div><button className="small" aria-expanded={showOff} onClick={() => setShowOff(!showOff)}>{showOff ? t('pk.hideOff') : t('pk.showOff', { n: off.length })}</button></div>}
      {edit && open === null && <div className="actions"><button onClick={() => setOpen('new')}>{t('pk.add')}</button></div>}
      {edit && open !== null && list.data && <PackageForm key={open === 'new' ? 'new' : open.id} base={base} pkg={open === 'new' ? null : open} codes={list.data.chargeCodes}
        onDone={() => { setOpen(null); list.reload(); onChanged?.(); }} onCancel={() => setOpen(null)} />}
    </section>
  );
}

function PackageForm({ base, pkg, codes, onDone, onCancel }: { base: string; pkg: Pkg | null; codes: Array<{ code: string; name: string }>; onDone: () => void; onCancel: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ code: pkg?.code ?? '', name: pkg?.name ?? '', description: pkg?.description ?? '', exclusions: (pkg?.exclusions ?? []).join('\n'), sellFrom: pkg?.sellFrom ?? '', sellTo: pkg?.sellTo ?? '', active: pkg ? pkg.status === 'ACTIVE' : true });
  const [parts, setParts] = useState<Part[]>(pkg?.parts.map((x) => ({ ...x })) ?? [blankPart()]);
  const a = useAction();
  const counting = useLive<{ on: boolean }>(`${base}/package-use/setting`, 600_000).data?.on === true;     // the counting choice shows once counting is switched on
  const setPart = (i: number, x: Partial<Part>) => setParts(parts.map((p, j) => (j === i ? { ...p, ...x } : p)));
  const ready = CODE.test(f.code) && f.name.trim().length >= 2 && parts.length > 0 && parts.every((p) => p.name.trim().length >= 2 && MONEY.test(p.price)) && (!f.sellFrom || !f.sellTo || f.sellFrom <= f.sellTo);
  const body = { name: f.name.trim(), description: f.description.trim() || null, exclusions: f.exclusions.split('\n').map((x) => x.trim()).filter(Boolean), sellFrom: f.sellFrom || null, sellTo: f.sellTo || null,
    parts: parts.map((p) => ({ name: p.name.trim(), txnCode: p.txnCode, price: p.price, basis: p.basis, rhythm: p.rhythm, usedOn: usedOnOf(p) })) };
  const save = async () => {
    const x = await a.run(() => (pkg ? api('PATCH', `${base}/packages/${pkg.id}`, { ...body, status: f.active ? 'ACTIVE' : 'INACTIVE', version: pkg.version }) : api('POST', `${base}/packages`, { code: f.code, ...body })));
    if (x) onDone();
  };
  return (
    <fieldset className="stack"><legend>{pkg ? t('pk.changeOf', { name: pkg.name }) : t('pk.add')}</legend>
      <div className="grid4">
        <label>{t('pk.code')}<input value={f.code} maxLength={16} dir="ltr" disabled={!!pkg} placeholder="BB" onChange={(e) => setF({ ...f, code: e.target.value.toUpperCase() })} /></label>
        <label>{t('pk.name')}<input value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder={t('pk.namePh')} /></label>
        <label>{t('pk.sellFrom')}<input type="date" value={f.sellFrom} dir="ltr" onChange={(e) => setF({ ...f, sellFrom: e.target.value })} /></label>
        <label>{t('pk.sellTo')}<input type="date" value={f.sellTo} min={f.sellFrom || undefined} dir="ltr" onChange={(e) => setF({ ...f, sellTo: e.target.value })} /></label>
      </div>
      <label>{t('pk.description')}<input value={f.description} maxLength={500} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      <p className="small muted">{t('pk.partsHelp')}</p>
      {parts.map((p, i) => (
        <div key={i} className="card inner stack" role="group" aria-label={`${t('pk.part')} ${i + 1}`}>
          <div className="row between"><label style={{ flex: 1 }}>{t('pk.part')}<input value={p.name} maxLength={80} placeholder={t('pk.partPh')} onChange={(e) => setPart(i, { name: e.target.value })} /></label>
            {parts.length > 1 && <button className="small" aria-label={t('pk.removePart', { name: p.name || String(i + 1) })} onClick={() => setParts(parts.filter((_, j) => j !== i))}>×</button>}</div>
          <div className="grid4">
            <label>{t('pk.chargeAs')}<select value={p.txnCode} onChange={(e) => setPart(i, { txnCode: e.target.value })}>{codes.map((c) => <option key={c.code} value={c.code}>{t(`chg.${c.code}` as Key)}</option>)}</select></label>
            <label>{t('pk.price')}<input inputMode="decimal" value={p.price} dir="ltr" onChange={(e) => setPart(i, { price: e.target.value.trim() })} /></label>
            <label>{t('pk.per')}<select value={p.basis} onChange={(e) => setPart(i, { basis: e.target.value as Basis })}>{BASES.map((b) => <option key={b} value={b}>{t(`pk.basis.${b}` as Key)}</option>)}</select></label>
            <label>{t('pk.when')}<select value={p.rhythm} onChange={(e) => setPart(i, { rhythm: e.target.value as Rhythm })}>{RHYTHMS.map((r) => <option key={r} value={r}>{t(`pk.rhythm.${r}` as Key)}</option>)}</select></label>
            {counting && <label>{t('pk.usedOn')}<select value={usedOnOf(p)} onChange={(e) => setPart(i, { usedOn: e.target.value as UsedOn })}>{USED_ON.map((r) => <option key={r} value={r}>{t(`pk.usedOn.${r}` as Key)}</option>)}</select></label>}
          </div>
        </div>))}
      {parts.length < 12 && <div><button className="small" onClick={() => setParts([...parts, blankPart()])}>{t('pk.addPart')}</button></div>}
      <label>{t('pk.exclusions')}<textarea rows={2} value={f.exclusions} placeholder={t('pk.exclusionsPh')} onChange={(e) => setF({ ...f, exclusions: e.target.value })} /></label>
      {pkg && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('pk.active')}</label>}
      <p className="muted small">{t('pk.keepsBooked')}</p>
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={save}>{t('pk.save')}</button><button onClick={onCancel}>{t('pk.cancel')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </fieldset>
  );
}

/** Which packages this rate includes. The price of the rate stays as it is; the parts are carved out of it each night. */
export function PlanPackages({ base, plan, onChanged }: { base: string; plan: { id: string; name: string }; onChanged?: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const edit = can('rate.manage');
  const all = useLive<{ items: Pkg[] }>(`${base}/packages`, 120_000);
  const mine = useLive<{ planId: string; packageIds: string[] }>(`${base}/rate-plans/${plan.id}/packages`, 120_000);
  const a = useAction();
  const [ticked, setTicked] = useState<string[] | null>(null);       // what was just ticked, shown at once while it saves
  if (!all.data || !mine.data) return null;
  const on = ticked ?? mine.data.packageIds;
  const shown = all.data.items.filter((p) => p.status === 'ACTIVE' || on.includes(p.id));
  if (!shown.length && !edit) return null;
  const toggle = async (id: string, yes: boolean) => {
    const next = yes ? [...on, id] : on.filter((x) => x !== id);
    setTicked(next);
    const ok = await a.run(() => api('PUT', `${base}/rate-plans/${plan.id}/packages`, { packageIds: next }));
    if (ok) { mine.reload(); all.reload(); onChanged?.(); } else setTicked(null);
  };
  return (
    <section className="card stack" aria-labelledby={`h-pp-${plan.id}`}>
      <h3 id={`h-pp-${plan.id}`}>{t('pk.planTitle', { plan: plan.name })}</h3>
      {shown.length ? (
        <div role="group" aria-label={t('pk.planTitle', { plan: plan.name })} className="stack">{shown.map((p) => (
          <label key={p.id} className="check"><input type="checkbox" checked={on.includes(p.id)} disabled={!edit || a.busy || (!on.includes(p.id) && on.length >= 5)} onChange={(e) => toggle(p.id, e.target.checked)} />
            {' '}<strong>{p.name}</strong> <span className="muted small">{p.parts.map((x) => x.name).join(', ')}</span></label>))}</div>
      ) : <p className="muted small">{t('pk.noneYet')}</p>}
      <p className="muted small">{t('pk.planHelp')}</p>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}
