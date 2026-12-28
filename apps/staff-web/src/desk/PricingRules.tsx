import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Spinner } from '../ui/kit.js';

interface Rule {
  id: string; name: string; kind: 'OCCUPANCY' | 'LENGTH_OF_STAY'; threshold: number; adjustPct: number | null; adjustAmount: string | null; currency: string;
  plans: Array<{ id: string; name: string }>; validFrom: string | null; validTo: string | null; status: 'DRAFT' | 'ACTIVE' | 'OFF';
  createdBy: { id: string; name: string | null }; approvedBy: { id: string; name: string | null } | null; offBy: { id: string; name: string | null } | null; offReason: string | null; version: number;
}
interface Plan { id: string; code: string; name: string; audience?: string; status: string }
type Form = { id?: string; version?: number; name: string; kind: Rule['kind']; threshold: string; how: 'PCT' | 'AMT'; dir: 'UP' | 'DOWN'; value: string; planIds: string[]; validFrom: string; validTo: string };
const empty: Form = { name: '', kind: 'OCCUPANCY', threshold: '80', how: 'PCT', dir: 'UP', value: '', planIds: [], validFrom: '', validTo: '' };
const NUM = /^\d{1,9}(\.\d{1,2})?$/;

/** What a rule does, in words: "When 80% or more of rooms is sold: up 15%". */
export function ruleWords(t: ReturnType<typeof useT>['t'], r: Pick<Rule, 'kind' | 'threshold' | 'adjustPct' | 'adjustAmount' | 'currency'>) {
  const when = r.kind === 'OCCUPANCY' ? t('pr.saysOcc', { pct: String(r.threshold) }) : t('pr.saysLos', { n: String(r.threshold) });
  const amt = r.adjustAmount ? money({ amount: r.adjustAmount.replace('-', ''), currency: r.currency }) : '';
  const what = r.adjustPct !== null ? t(r.adjustPct > 0 ? 'pr.upPct' : 'pr.downPct', { v: String(Math.abs(r.adjustPct)) }) : t(r.adjustAmount!.startsWith('-') ? 'pr.downAmt' : 'pr.upAmt', { v: amt });
  return `${when}: ${what}`;
}

/** Pricing rules (D6): rates that move with how full the hotel is and with the length of the stay. Written as drafts; a different manager approves them. */
export function PricingRules() {
  const { t, locale } = useT(); const { property, can, me } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const rules = useLive<{ items: Rule[] }>(`${base}/pricing-rules`, 60_000);
  const plans = useLive<{ items: Plan[] }>(`${base}/rate-plans`, 300_000);
  const [f, setF] = useState<Form | null>(null); const [off, setOff] = useState<{ id: string; reason: string } | null>(null);
  const a = useAction();
  if (!rules.data || !plans.data) return <Spinner />;
  const live = plans.data.items.filter((p) => p.status === 'ACTIVE');
  const valueOk = !!f && NUM.test(f.value) && Number(f.value) > 0 && (f.how === 'AMT' || (f.dir === 'UP' ? Number(f.value) <= 300 : Number(f.value) <= 90));
  const thOk = !!f && /^\d{1,3}$/.test(f.threshold) && (f.kind === 'OCCUPANCY' ? Number(f.threshold) <= 100 : Number(f.threshold) >= 2 && Number(f.threshold) <= 90);
  const save = async () => {
    if (!f) return;
    const sign = f.dir === 'DOWN' ? -1 : 1;
    const body = { name: f.name.trim(), kind: f.kind, threshold: Number(f.threshold), ...(f.how === 'PCT' ? { adjustPct: sign * Number(f.value) } : { adjustAmount: `${sign < 0 ? '-' : ''}${f.value}` }),
      planIds: f.planIds, validFrom: f.validFrom || null, validTo: f.validTo || null, ...(f.id ? { version: f.version } : {}) };
    if (await a.run(() => api(f.id ? 'PATCH' : 'POST', f.id ? `${base}/pricing-rules/${f.id}` : `${base}/pricing-rules`, body))) { setF(null); rules.reload(); }
  };
  const act = async (fn: () => Promise<unknown>) => { if (await a.run(fn)) { setOff(null); rules.reload(); } };
  const edit = (r: Rule) => setF({ id: r.id, version: r.version, name: r.name, kind: r.kind, threshold: String(r.threshold), how: r.adjustPct !== null ? 'PCT' : 'AMT',
    dir: (r.adjustPct ?? Number(r.adjustAmount)) < 0 ? 'DOWN' : 'UP', value: r.adjustPct !== null ? String(Math.abs(r.adjustPct)) : r.adjustAmount!.replace('-', ''), planIds: r.plans.map((p) => p.id), validFrom: r.validFrom ?? '', validTo: r.validTo ?? '' });
  const dates = (r: Rule) => r.validFrom && r.validTo ? t('pr.dates', { from: shortDate(r.validFrom, locale), to: shortDate(r.validTo, locale) }) : r.validFrom ? t('pr.fromOnly', { from: shortDate(r.validFrom, locale) }) : r.validTo ? t('pr.toOnly', { to: shortDate(r.validTo, locale) }) : t('pr.everyNight');
  return (
    <section className="stack">
      <h2>{t('prr.title')}</h2>
      <p className="muted">{t('prr.intro')}</p>
      {can('rate.manage') && !f && <div><button className="primary" onClick={() => setF({ ...empty })}>{t('pr.new')}</button></div>}
      {f && (
        <section className="card stack" aria-label={f.id ? t('pr.editing') : t('pr.new')}>
          <h3>{f.id ? t('pr.editing') : t('pr.new')}</h3>
          <div className="grid2">
            <label>{t('pr.name')}<input value={f.name} maxLength={80} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
            <label>{t('pr.kind')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Rule['kind'], threshold: e.target.value === 'OCCUPANCY' ? '80' : '7' })}>
              <option value="OCCUPANCY">{t('pr.k.OCCUPANCY')}</option><option value="LENGTH_OF_STAY">{t('pr.k.LENGTH_OF_STAY')}</option></select></label>
            <label>{f.kind === 'OCCUPANCY' ? t('pr.thOcc') : t('pr.thLos')}<input inputMode="numeric" dir="ltr" value={f.threshold} onChange={(e) => setF({ ...f, threshold: e.target.value.replace(/\D/g, '') })} /></label>
            <label>{t('pr.how')}<select value={f.how} onChange={(e) => setF({ ...f, how: e.target.value as Form['how'] })}><option value="PCT">{t('pr.h.PCT')}</option><option value="AMT">{t('pr.h.AMT')}</option></select></label>
            <label>{t('pr.dir')}<select value={f.dir} onChange={(e) => setF({ ...f, dir: e.target.value as Form['dir'] })}><option value="UP">{t('pr.up')}</option><option value="DOWN">{t('pr.down')}</option></select></label>
            <label>{t('pr.value')}{f.how === 'PCT' ? ' (%)' : ''}<input inputMode="decimal" dir="ltr" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value.replace(/[^\d.]/g, '') })} /></label>
            <label>{t('pr.from')}<input type="date" value={f.validFrom} onChange={(e) => setF({ ...f, validFrom: e.target.value })} /></label>
            <label>{t('pr.to')}<input type="date" value={f.validTo} min={f.validFrom || undefined} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></label>
          </div>
          <fieldset className="stack"><legend>{t('pr.plans')}</legend>
            {live.map((p) => <label key={p.id} className="check"><input type="checkbox" checked={f.planIds.includes(p.id)} onChange={(e) => setF({ ...f, planIds: e.target.checked ? [...f.planIds, p.id] : f.planIds.filter((x) => x !== p.id) })} /> {p.name} <span className="muted small" dir="ltr">{p.code}</span></label>)}
            {f.planIds.length === 0 && <span className="muted small">{t('pr.allPublic')}</span>}
          </fieldset>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !valueOk || !thOk} onClick={save}>{t('pr.save')}</button><button onClick={() => { setF(null); a.clear(); }}>{t('common.cancel')}</button></div>
        </section>
      )}
      {!f && <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />}
      {rules.data.items.length === 0 ? <p className="muted">{t('pr.none')}</p> : (
        <table className="table">
          <thead><tr><th>{t('pr.name')}</th><th>{t('pr.how')}</th><th>{t('pr.plans')}</th><th>{t('fin.status')}</th><th /></tr></thead>
          <tbody>{rules.data.items.map((r) => (
            <tr key={r.id}>
              <th scope="row">{r.name}<div className="muted small">{dates(r)}</div></th>
              <td>{ruleWords(t, r)}</td>
              <td>{r.plans.length ? r.plans.map((p) => p.name).join(', ') : t('pr.everyPublic')}</td>
              <td><Badge tone={r.status === 'ACTIVE' ? 'clean' : r.status === 'DRAFT' ? 'warn' : 'neutral'}>{t(`pr.st.${r.status}` as Key)}</Badge>
                <div className="muted small">{t('pr.by', { name: r.createdBy.name ?? '?' })}{r.approvedBy ? ` · ${t('pr.approvedBy', { name: r.approvedBy.name ?? '?' })}` : ''}{r.offBy ? ` · ${t('pr.offBy', { name: r.offBy.name ?? '?', reason: r.offReason ?? '' })}` : ''}</div>
                {r.status === 'DRAFT' && r.createdBy.id === me?.user.id && <div className="muted small">{t('prr.yours')}</div>}</td>
              <td><div className="actions">
                {r.status === 'DRAFT' && can('rate.approve') && r.createdBy.id !== me?.user.id && <button className="primary" disabled={a.busy} onClick={() => act(() => api('POST', `${base}/pricing-rules/${r.id}/approve`))}>{t('pr.approve')}</button>}
                {r.status === 'DRAFT' && can('rate.manage') && <button disabled={a.busy} onClick={() => edit(r)}>{t('pr.edit')}</button>}
                {r.status !== 'OFF' && can('rate.manage') && (off?.id === r.id
                  ? <><label className="sr-only" htmlFor={`off-${r.id}`}>{t('pr.offReason')}</label><input id={`off-${r.id}`} placeholder={t('pr.offReason')} value={off.reason} onChange={(e) => setOff({ id: r.id, reason: e.target.value })} />
                    <button disabled={a.busy || off.reason.trim().length < 3} onClick={() => act(() => api('POST', `${base}/pricing-rules/${r.id}/switch-off`, { reason: off.reason.trim() }))}>{t('pr.off')}</button></>
                  : <button disabled={a.busy} onClick={() => setOff({ id: r.id, reason: '' })}>{t('pr.off')}</button>)}
              </div></td>
            </tr>))}</tbody>
        </table>
      )}
    </section>
  );
}
