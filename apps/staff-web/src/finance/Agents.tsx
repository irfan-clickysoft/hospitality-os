import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { Link } from '../shell/router.js';
import { useAuth, useLive } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Kind = 'PERCENT' | 'PER_BOOKING' | 'PER_NIGHT';
type Settlement = 'WE_PAY' | 'THEY_DEDUCT';
interface Agent {
  id: string; name: string; phone: string | null; note: string | null; active: boolean; currency: string; terms: { kind: Kind; pct: number | null; amount: string | null; base: 'ROOM' | 'ROOM_EXTRAS'; onFees?: boolean }; bookings: number; owed: string; settled: string;
  /** D5: the agent's IATA number, the company that bills for it, and how its commission is settled */
  iataCode?: string | null; companyId?: string | null; settlement?: Settlement;
}
interface Draft { name: string; phone: string; note: string; kind: Kind; value: string; base: 'ROOM' | 'ROOM_EXTRAS'; onFees: boolean; iata: string; settlement: Settlement; companyId: string }
const blank: Draft = { name: '', phone: '', note: '', kind: 'PERCENT', value: '', base: 'ROOM', onFees: false, iata: '', settlement: 'WE_PAY', companyId: '' };
const fmt = (v: string) => { const [i, d] = v.split('.'); return `${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${d ? `.${d}` : ''}`; };
const termsOf = (d: Draft) => (d.kind === 'PERCENT' ? { kind: d.kind, pct: Number(d.value), base: d.base, onFees: d.onFees } : { kind: d.kind, amount: d.value });
const valid = (d: Draft) => d.name.trim().length >= 2 && /^\d+(\.\d{1,2})?$/.test(d.value) && Number(d.value) > 0 && (d.kind !== 'PERCENT' || Number(d.value) <= 100) && (d.iata.trim() === '' || /^\d{7,8}$/.test(d.iata.trim()));

function Fields({ d, set }: { d: Draft; set: (d: Draft) => void }) {
  const { t } = useT(); const { can } = useAuth();
  const companies = useLive<{ items: Array<{ id: string; name: string; status: string }> }>(can('company.view') ? '/v1/companies' : null, 300_000);
  const billers = (companies.data?.items ?? []).filter((c) => c.status === 'ACTIVE' || c.id === d.companyId);
  return (<>
    <div className="grid2"><label>{t('ag.name')}<input value={d.name} maxLength={120} onChange={(e) => set({ ...d, name: e.target.value })} /></label>
      <label>{t('ag.phone')} ({t('common.optional')})<input value={d.phone} maxLength={30} dir="ltr" inputMode="tel" onChange={(e) => set({ ...d, phone: e.target.value })} /></label></div>
    <div className="grid2"><label>{t('ag.kind')}<select value={d.kind} onChange={(e) => set({ ...d, kind: e.target.value as Kind, value: '' })}>{(['PERCENT', 'PER_BOOKING', 'PER_NIGHT'] as const).map((k) => <option key={k} value={k}>{t(`ag.kind.${k}`)}</option>)}</select></label>
      <label>{d.kind === 'PERCENT' ? `${t('ag.pct')} (%)` : t('ag.amount')}<input value={d.value} inputMode="decimal" dir="ltr" onChange={(e) => set({ ...d, value: e.target.value.replace(/[^\d.]/g, '') })} /></label></div>
    {d.kind === 'PERCENT' && <label>{t('cm.base')}<select value={d.base} onChange={(e) => set({ ...d, base: e.target.value as Draft['base'] })}><option value="ROOM">{t('cm.base.ROOM')}</option><option value="ROOM_EXTRAS">{t('cm.base.ROOM_EXTRAS')}</option></select></label>}
    <p className="muted small">{t(`ag.h.${d.kind}`)}</p>
    {d.kind === 'PERCENT' && <label className="check"><input type="checkbox" checked={d.onFees} onChange={(e) => set({ ...d, onFees: e.target.checked })} /> {t('ag.onFees')}</label>}
    <div className="grid2"><label>{t('ag.settlement')}<select value={d.settlement} onChange={(e) => set({ ...d, settlement: e.target.value as Settlement })}><option value="WE_PAY">{t('ag.s.WE_PAY')}</option><option value="THEY_DEDUCT">{t('ag.s.THEY_DEDUCT')}</option></select></label>
      <label>{t('ag.iata')} ({t('common.optional')})<input value={d.iata} maxLength={8} inputMode="numeric" dir="ltr" onChange={(e) => set({ ...d, iata: e.target.value.replace(/\D/g, '') })} /></label></div>
    {billers.length > 0 && <label>{t('ag.billTo')} ({t('common.optional')})<select value={d.companyId} onChange={(e) => set({ ...d, companyId: e.target.value })}><option value="">—</option>{billers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>}
    <label>{t('ag.note')} ({t('common.optional')})<input value={d.note} maxLength={300} onChange={(e) => set({ ...d, note: e.target.value })} /></label>
  </>);
}

/** The people who bring guests for a commission: their terms (one list for the whole business), and what each has brought and is owed at a branch. */
export function FinAgents() {
  const { t } = useT(); const { me, property, properties } = useAuth(); const { busy, problem, run, clear } = useAction();
  const [pid, setPid] = useState(property!.id); const [rows, setRows] = useState<Agent[] | null>(null);
  const [draft, setDraft] = useState(blank); const [edit, setEdit] = useState<{ a: Agent; d: Draft } | null>(null); const [msg, setMsg] = useState<string | null>(null);
  const editable = !!me?.grants.some((g) => g.permission === 'rate.manage' && g.scopeType === 'TENANT');
  const load = async () => { const r = await run(() => api<{ items: Agent[] }>('GET', `/v1/properties/${pid}/commission/agents`)); if (r) setRows(r.items); };
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [pid]);
  if (!rows) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  // the billing company is sent only when it changes: one that has since been archived stays on the agent until someone picks another
  const body = (d: Draft, before?: Agent) => ({ name: d.name.trim(), phone: d.phone.trim() || null, note: d.note.trim() || null, iataCode: d.iata.trim() || null, settlement: d.settlement,
    ...((d.companyId || null) !== (before?.companyId ?? null) ? { companyId: d.companyId || null } : {}) });
  const save = async (fn: () => Promise<unknown>, after: () => void) => { setMsg(null); if (await run(fn)) { after(); await load(); setMsg(t('ag.saved')); } };
  const words = (a: Agent) => [a.terms.kind === 'PERCENT' ? t(a.terms.base === 'ROOM' ? 'ag.t.PERCENT' : 'ag.t.PERCENT_EXTRAS', { v: a.terms.pct! }) : t(`ag.t.${a.terms.kind}`, { v: `${a.currency} ${fmt(a.terms.amount!)}` }),
    a.terms.onFees ? t('ag.onFeesShort') : '', a.settlement === 'THEY_DEDUCT' ? t('ag.s.THEY_DEDUCT') : ''].filter(Boolean).join(' · ');
  const open = (a: Agent) => { clear(); setMsg(null); setEdit({ a, d: { name: a.name, phone: a.phone ?? '', note: a.note ?? '', kind: a.terms.kind, value: a.terms.kind === 'PERCENT' ? String(a.terms.pct) : a.terms.amount!, base: a.terms.base, onFees: !!a.terms.onFees, iata: a.iataCode ?? '', settlement: a.settlement ?? 'WE_PAY', companyId: a.companyId ?? '' } }); };
  const same = (a: Agent, d: Draft) => a.terms.kind === d.kind && (d.kind === 'PERCENT' ? a.terms.pct === Number(d.value) && a.terms.base === d.base && !!a.terms.onFees === d.onFees : Number(a.terms.amount) === Number(d.value));
  return (
    <section className="stack">
      <div className="row between"><h2>{t('ag.nav')}</h2>{properties.length > 1 && <label>{t('fin.branch')}<select value={pid} onChange={(e) => setPid(e.target.value)}>{properties.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>}</div>
      <p className="muted">{t('ag.help')}</p>
      {!edit && <ErrorLine code={problem?.code} detail={problem?.detail} />}{msg && <p className="okbox" role="status">{msg}</p>}
      <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ag.agent')}</th><th scope="col">{t('ag.earns')}</th><th scope="col">{t('ag.bookings')}</th><th scope="col">{t('ag.owed')}</th><th scope="col">{t('ag.paid')}</th><th scope="col"><span className="sr-only">{t('ag.see')}</span></th></tr></thead>
        <tbody>{rows.length === 0 && <tr><td colSpan={6} className="muted">{t('ag.none')}</td></tr>}{rows.map((a) => (
          <tr key={a.id}><th scope="row">{a.name} {a.phone && <span className="muted small" dir="ltr">{a.phone}</span>}{a.iataCode && <span className="muted small" dir="ltr"> · IATA {a.iataCode}</span>}{!a.active && <> <Badge tone="neutral">{t('ag.off')}</Badge></>}{a.note && <><br /><span className="muted small">{a.note}</span></>}</th>
            <td><bdi>{words(a)}</bdi></td><td dir="ltr">{a.bookings}</td><td dir="ltr"><strong>{fmt(a.owed)}</strong></td><td dir="ltr">{fmt(a.settled)}</td>
            <td><Link to={`/finance?tab=commissions&agent=${a.id}&branch=${pid}`}>{t('ag.see')}</Link>{editable && <> <button className="link" onClick={() => open(a)} aria-label={t('ag.changeOf', { name: a.name })}>{t('ag.change')}</button></>}</td></tr>))}</tbody></table></div>
      {!editable && <p className="muted small">{t('ag.readOnly')}</p>}
      {editable && (
        <form className="card inner stack" onSubmit={(e) => { e.preventDefault(); void save(() => api('POST', '/v1/booking-agents', { ...body(draft), terms: termsOf(draft) }), () => setDraft(blank)); }}>
          <h3>{t('ag.add')}</h3><Fields d={draft} set={setDraft} />
          <div className="actions"><button className="primary" type="submit" disabled={busy || !valid(draft)}>{t('ag.add')}</button></div>
        </form>)}
      {edit && (
        <Sheet title={t('ag.changeOf', { name: edit.a.name })} onClose={() => { setEdit(null); clear(); }}>
          <Fields d={edit.d} set={(d) => setEdit({ ...edit, d })} />
          <p className="muted small">{t('ag.termsNote')}</p>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button disabled={busy} onClick={() => void save(() => api('PATCH', `/v1/booking-agents/${edit.a.id}`, { active: !edit.a.active }), () => setEdit(null))}>{edit.a.active ? t('ag.switchOff') : t('ag.switchOn')}</button>
            <button className="primary" disabled={busy || !valid(edit.d)} onClick={() => void save(() => api('PATCH', `/v1/booking-agents/${edit.a.id}`, { ...body(edit.d, edit.a), ...(same(edit.a, edit.d) ? {} : { terms: termsOf(edit.d) }) }), () => setEdit(null))}>{t('common.save')}</button></div>
        </Sheet>)}
    </section>
  );
}
