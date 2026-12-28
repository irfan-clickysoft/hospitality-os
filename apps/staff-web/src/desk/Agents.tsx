// Phase 2 D5 slice 1: travel agents. An agent is a company record of its own kind (IATA number, commission terms), shared by every branch; a booking names the
// agent it came through, and a rate can be sold to contracted agents only.
import { useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';

export interface Commission { pct: number; settlement: 'WE_PAY' | 'THEY_DEDUCT'; base: 'ROOM' | 'ROOM_EXTRAS' }
export interface AgentFieldsValue { kind: 'COMPANY' | 'TRAVEL_AGENT'; iataCode: string; pct: string; settlement: Commission['settlement']; base: Commission['base']; onFees: boolean }
export interface WithKind { id: string; name: string; status: string; kind?: 'COMPANY' | 'TRAVEL_AGENT'; iataCode?: string | null }
export const isAgent = (c: { kind?: string }) => c.kind === 'TRAVEL_AGENT';

export const agentFieldsFrom = (c?: { kind?: 'COMPANY' | 'TRAVEL_AGENT'; iataCode?: string | null; commission?: Commission | null; commissionOnFees?: boolean }, agent = false): AgentFieldsValue => ({
  kind: c?.kind ?? (agent ? 'TRAVEL_AGENT' : 'COMPANY'), iataCode: c?.iataCode ?? '', pct: c?.commission ? String(c.commission.pct) : '',
  settlement: c?.commission?.settlement ?? 'WE_PAY', base: c?.commission?.base ?? 'ROOM', onFees: !!c?.commissionOnFees,
});
/** What the company form sends for these fields. Commission terms are sent only when they changed (a change needs the second factor). */
export function agentBody(v: AgentFieldsValue, before?: { commission?: Commission | null; commissionOnFees?: boolean }) {
  if (v.kind === 'COMPANY') return { kind: 'COMPANY' as const };
  const commission = v.pct.trim() === '' ? null : { pct: Number(v.pct), settlement: v.settlement, base: v.base };
  const same = JSON.stringify(commission) === JSON.stringify(before?.commission ?? null);
  return { kind: 'TRAVEL_AGENT' as const, iataCode: v.iataCode.trim() || null, ...(before && same ? {} : { commission }), commissionOnFees: v.onFees };
}
export const agentFieldsValid = (v: AgentFieldsValue) => v.kind === 'COMPANY' || ((v.iataCode.trim() === '' || /^\d{7,8}$/.test(v.iataCode.trim())) && (v.pct.trim() === '' || (/^\d{1,3}(\.\d{1,2})?$/.test(v.pct.trim()) && Number(v.pct) <= 100)));

/** The company form's travel agent part: the kind, the IATA number and the commission the agent earns. */
export function AgentFields({ v, set }: { v: AgentFieldsValue; set: (v: AgentFieldsValue) => void }) {
  const { t } = useT();
  return (
    <fieldset className="stack">
      <legend>{t('ag.kindLabel')}</legend>
      <label className="check"><input type="radio" name="co-kind" checked={v.kind === 'COMPANY'} onChange={() => set({ ...v, kind: 'COMPANY' })} /> {t('ag.k.COMPANY')}</label>
      <label className="check"><input type="radio" name="co-kind" checked={v.kind === 'TRAVEL_AGENT'} onChange={() => set({ ...v, kind: 'TRAVEL_AGENT' })} /> {t('ag.k.TRAVEL_AGENT')}</label>
      {v.kind === 'TRAVEL_AGENT' && <>
        <label>{t('ag.iata')} ({t('common.optional')})<input value={v.iataCode} onChange={(e) => set({ ...v, iataCode: e.target.value })} inputMode="numeric" dir="ltr" /></label>
        <div className="grid2">
          <label>{t('ag.pct')} ({t('common.optional')})<input value={v.pct} onChange={(e) => set({ ...v, pct: e.target.value })} inputMode="decimal" dir="ltr" /></label>
          <label>{t('ag.base')}<select value={v.base} onChange={(e) => set({ ...v, base: e.target.value as Commission['base'] })}><option value="ROOM">{t('ag.b.ROOM')}</option><option value="ROOM_EXTRAS">{t('ag.b.ROOM_EXTRAS')}</option></select></label>
        </div>
        <label>{t('ag.settlement')}<select value={v.settlement} onChange={(e) => set({ ...v, settlement: e.target.value as Commission['settlement'] })}><option value="WE_PAY">{t('ag.s.WE_PAY')}</option><option value="THEY_DEDUCT">{t('ag.s.THEY_DEDUCT')}</option></select></label>
        <label className="check"><input type="checkbox" checked={v.onFees} onChange={(e) => set({ ...v, onFees: e.target.checked })} /> {t('ag.onFees')}</label>
        <span className="muted small">{t('ag.termsHelp')}</span>
      </>}
    </fieldset>
  );
}

/** The agent's details on its company card. */
export function AgentSummary({ c }: { c: WithKind & { commission?: Commission | null; commissionOnFees?: boolean } }) {
  const { t } = useT();
  if (!isAgent(c)) return null;
  return (<>
    <div className="row between"><span className="muted">{t('ag.kindLabel')}</span><span>{t('ag.k.TRAVEL_AGENT')}{c.iataCode ? ` · IATA ${c.iataCode}` : ''}</span></div>
    <div className="row between"><span className="muted">{t('ag.commission')}</span><span>{c.commission ? t('ag.terms', { pct: c.commission.pct, base: t(`ag.b.${c.commission.base}` as Key), how: t(`ag.s.${c.commission.settlement}` as Key) }) : t('ag.noTerms')}{c.commissionOnFees ? ` · ${t('ag.onFeesShort')}` : ''}</span></div>
  </>);
}

/** On a booking: the travel agent it came through, changed by whoever may change the booking (not once commission rests on it). */
export function BookingAgent({ r, onChanged }: { r: { id: string; version: number; agent?: { id: string; name: string; iataCode: string | null } | null }; onChanged: () => void }) {
  const { t } = useT();
  const { can, property } = useAuth();
  const agents = useLive<{ items: WithKind[] }>(can('company.view') && can('reservation.modify') ? '/v1/companies?kind=TRAVEL_AGENT' : null, 300_000);
  const [msg, setMsg] = useState<string | null>(null);
  const label = r.agent ? `${r.agent.name}${r.agent.iataCode ? ` · IATA ${r.agent.iataCode}` : ''}` : t('ag.none');
  const list = (agents.data?.items ?? []).filter((a) => a.status !== 'ARCHIVED');
  if (!agents.data || (!list.length && !r.agent)) return r.agent ? <p className="small muted">{t('ag.agent')}: {label}</p> : null;
  const change = async (agentId: string) => {
    setMsg(null);
    try { await api('PATCH', `/v1/properties/${property!.id}/reservations/${r.id}`, { agentId: agentId || null, version: r.version }); onChanged(); }
    catch (err) { setMsg(err instanceof ApiError ? t(`err.${err.code}` as Key) : t('err.network')); }
  };
  return (<>
    <p className="small muted"><label>{t('ag.agent')}: <select aria-label={t('ag.agent')} value={r.agent?.id ?? ''} onChange={(e) => void change(e.target.value)}>
      <option value="">{t('ag.none')}</option>
      {r.agent && !list.some((a) => a.id === r.agent!.id) && <option value={r.agent.id}>{label}</option>}
      {list.map((a) => <option key={a.id} value={a.id}>{a.name}{a.iataCode ? ` · IATA ${a.iataCode}` : ''}</option>)}
    </select></label></p>
    {msg && <p className="small" role="alert">{msg}</p>}
  </>);
}

/** On the rates screen: who can book a rate. Everyone, or only the contracted companies, or only the contracted travel agents (each chosen by name). */
export function PlanSoldTo({ base, plan, onSaved }: { base: string; plan: { id: string }; onSaved: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const detail = useLive<{ id: string; audience: 'PUBLIC' | 'CORPORATE' | 'AGENT' | 'MEMBER'; companyIds: string[]; version: number; commissionable?: boolean; commissionPct?: number | null }>(`${base}/rate-plans/${plan.id}`, 120_000);
  const all = useLive<{ items: WithKind[] }>(can('company.view') ? '/v1/companies' : null, 300_000);
  const [draft, setDraft] = useState<{ audience: 'PUBLIC' | 'CORPORATE' | 'AGENT' | 'MEMBER'; ids: string[] } | null>(null);
  const open = (x: string) => x === 'PUBLIC' || x === 'MEMBER';                       // sold to everyone, or to every loyalty member (D9): no companies to choose
  const a = useAction();
  if (!detail.data) return null;
  const d = detail.data; const edit = can('rate.manage');
  const cur = draft ?? { audience: d.audience, ids: d.companyIds };
  const pool = (all.data?.items ?? []).filter((c) => (cur.audience === 'AGENT' ? isAgent(c) : !isAgent(c)) && (c.status !== 'ARCHIVED' || cur.ids.includes(c.id)));
  const names = (all.data?.items ?? []).filter((c) => d.companyIds.includes(c.id)).map((c) => c.name);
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
            {pool.map((c) => <label key={c.id} className="check"><input type="checkbox" checked={cur.ids.includes(c.id)} onChange={(e) => setDraft({ ...cur, ids: e.target.checked ? [...cur.ids, c.id] : cur.ids.filter((x) => x !== c.id) })} /> {c.name}{c.iataCode ? ` · IATA ${c.iataCode}` : ''}</label>)}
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
        {cur.how === 'OWN' && <label>{t('ag.pct')}<input inputMode="decimal" dir="ltr" value={cur.pct} onChange={(e) => setDraft({ ...cur, pct: e.target.value.replace(/[^\d.]/g, '') })} /></label>}
        <span className="muted small">{t('ag.pc.help')}</span>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {draft && <div className="actions"><button className="primary" disabled={a.busy || !pctOk} onClick={save}>{t('common.save')}</button><button onClick={() => setDraft(null)}>{t('common.cancel')}</button></div>}
      </>}
    </section>
  );
}
