// Phase 2 D5: who a rate plan is sold to, and the commission it earns. The agents are the business's commission agents (Finance, Commission agents),
// shared by every branch; a rate sold to agents only opens to a booking or quotation that names one of them.
import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';

interface Pick { id: string; name: string; status?: string }

/** Who can book a rate plan: everyone, chosen companies, chosen agents, or loyalty members. */
export function PlanSoldTo({ base, plan, onSaved }: { base: string; plan: { id: string }; onSaved: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const detail = useLive<{ id: string; audience: 'PUBLIC' | 'CORPORATE' | 'AGENT' | 'MEMBER'; companyIds: string[]; version: number; commissionable?: boolean; commissionPct?: number | null }>(`${base}/rate-plans/${plan.id}`, 120_000);
  const companies = useLive<{ items: Pick[] }>(can('company.view') ? '/v1/companies' : null, 300_000);
  const agents = useLive<{ items: Pick[] }>('/v1/booking-agents', 300_000);
  const [draft, setDraft] = useState<{ audience: 'PUBLIC' | 'CORPORATE' | 'AGENT' | 'MEMBER'; ids: string[] } | null>(null);
  const open = (x: string) => x === 'PUBLIC' || x === 'MEMBER';                       // sold to everyone, or to every loyalty member (D9): no companies to choose
  const a = useAction();
  if (!detail.data) return null;
  const d = detail.data; const edit = can('rate.manage');
  const cur = draft ?? { audience: d.audience, ids: d.companyIds };
  // an agent switched off since stays listed while the plan still names it, so it can be taken off
  const known = [...(companies.data?.items ?? []), ...(agents.data?.items ?? [])];
  const pool: Pick[] = cur.audience === 'AGENT'
    ? [...(agents.data?.items ?? []), ...cur.ids.filter((id) => d.audience === 'AGENT' && !(agents.data?.items ?? []).some((a) => a.id === id)).map((id) => ({ id, name: t('ag.off') }))]
    : (companies.data?.items ?? []).filter((c) => c.status !== 'ARCHIVED' || cur.ids.includes(c.id));
  const names = known.filter((c) => d.companyIds.includes(c.id)).map((c) => c.name);
  const save = async () => {
    const ids = open(cur.audience) ? [] : cur.ids.filter((id) => pool.some((c) => c.id === id));
    if (await a.run(() => api('PATCH', `${base}/rate-plans/${d.id}`, { audience: cur.audience, companyIds: ids, version: d.version }))) { setDraft(null); detail.reload(); onSaved(); }
  };
  return (<>
    <section className="card stack" aria-label={t('ag.soldTo')}>
      <h3>{t('ag.soldTo')}</h3>
      {!edit ? <p className="small">{t(`ag.a.${d.audience}` as Key)}{names.length ? `: ${names.join(', ')}` : ''}</p> : <>
        <label>{t('ag.soldTo')}<select value={cur.audience} onChange={(e) => setDraft({ audience: e.target.value as typeof cur.audience, ids: e.target.value === d.audience ? d.companyIds : [] })}>
          {(['PUBLIC', 'CORPORATE', 'AGENT', 'MEMBER'] as const).map((x) => <option key={x} value={x}>{t(`ag.a.${x}` as Key)}</option>)}</select></label>
        {cur.audience === 'MEMBER' && <p className="muted small" data-member-rate>{t('ag.memberHelp')}</p>}
        {!open(cur.audience) && (pool.length === 0 ? <p className="muted small">{t(cur.audience === 'AGENT' ? 'ag.noAgents' : 'ag.noCompanies')}</p> : (
          <fieldset className="stack"><legend>{t(cur.audience === 'AGENT' ? 'ag.whichAgents' : 'ag.whichCompanies')}</legend>
            {pool.map((c) => <label key={c.id} className="check"><input type="checkbox" checked={cur.ids.includes(c.id)} onChange={(e) => setDraft({ ...cur, ids: e.target.checked ? [...cur.ids, c.id] : cur.ids.filter((x) => x !== c.id) })} /> {c.name}</label>)}
          </fieldset>))}
        <span className="muted small">{t('ag.soldToHelp')}</span>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {draft && <div className="actions"><button className="primary" disabled={a.busy || (!open(cur.audience) && cur.ids.length === 0)} onClick={save}>{t('common.save')}</button><button onClick={() => setDraft(null)}>{t('common.cancel')}</button></div>}
      </>}
    </section>
    <PlanCommission base={base} d={d} edit={edit} onSaved={() => { detail.reload(); onSaved(); }} />
  </>
  );
}

/** A rate plan's commission (D5): the travel agent's or the booking source's, a percentage of its own, or none at all. */
function PlanCommission({ base, d, edit, onSaved }: { base: string; d: { id: string; version: number; commissionable?: boolean; commissionPct?: number | null }; edit: boolean; onSaved: () => void }) {
  const { t } = useT();
  const a = useAction();
  const now: 'THEIRS' | 'OWN' | 'NONE' = d.commissionable === false ? 'NONE' : d.commissionPct != null ? 'OWN' : 'THEIRS';
  const [draft, setDraft] = useState<{ how: 'THEIRS' | 'OWN' | 'NONE'; pct: string } | null>(null);
  const cur = draft ?? { how: now, pct: d.commissionPct != null ? String(d.commissionPct) : '' };
  const pctOk = cur.how !== 'OWN' || (/^\d{1,3}(\.\d{1,2})?$/.test(cur.pct) && Number(cur.pct) <= 100);
  const save = async () => {
    const body = { commissionable: cur.how !== 'NONE', commissionPct: cur.how === 'OWN' ? Number(cur.pct) : null, version: d.version };
    if (await a.run(() => api('PATCH', `${base}/rate-plans/${d.id}`, body))) { setDraft(null); onSaved(); }
  };
  const said = now === 'NONE' ? t('ag.pc.none') : now === 'OWN' ? t('ag.pc.ownIs', { pct: String(d.commissionPct) }) : t('ag.pc.theirs');
  return (
    <section className="card stack" aria-label={t('ag.pc.title')}>
      <h3>{t('ag.pc.title')}</h3>
      {!edit ? <p className="small">{said}</p> : <>
        <label>{t('ag.pc.title')}<select value={cur.how} onChange={(e) => setDraft({ ...cur, how: e.target.value as typeof cur.how })}>
          <option value="THEIRS">{t('ag.pc.theirs')}</option><option value="OWN">{t('ag.pc.own')}</option><option value="NONE">{t('ag.pc.none')}</option></select></label>
        {cur.how === 'OWN' && <label>{`${t('ag.pct')} (%)`}<input inputMode="decimal" dir="ltr" value={cur.pct} onChange={(e) => setDraft({ ...cur, pct: e.target.value.replace(/[^\d.]/g, '') })} /></label>}
        <span className="muted small">{t('ag.pc.help')}</span>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {draft && <div className="actions"><button className="primary" disabled={a.busy || !pctOk} onClick={save}>{t('common.save')}</button><button onClick={() => setDraft(null)}>{t('common.cancel')}</button></div>}
      </>}
    </section>
  );
}
