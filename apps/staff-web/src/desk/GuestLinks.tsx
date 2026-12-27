import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2, work package D2, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): profile relationships (07.17) on the guest's profile: the company the
 * guest works for and family who stay with the hotel. The same link shows on the company and on the other guest.
 */
interface Links {
  worksFor: Array<{ linkId: string; relation: string | null; company: { id: string; name: string; status: string } }>;
  family: Array<{ linkId: string; relation: string | null; reads: 'THEIRS' | 'THIS'; guest: { id: string; fullName: string; phone: string | null; vip: boolean } }>;
}
interface Found { id: string; name: string; sub: string | null }

export function GuestLinks({ guestId, editable, onOpen }: { guestId: string; editable: boolean; onOpen?: (id: string) => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const path = `/v1/guests/${guestId}/links`;
  const d = useLive<Links>(path, 120_000);
  const a = useAction();
  const [adding, setAdding] = useState(false);
  if (!d.data) return <Waiting on={d} rows={1} />;
  const v = d.data;
  const edit = editable && can('guest.manage');
  const remove = async (linkId: string) => { if (await a.run(() => api('DELETE', `${path}/${linkId}`))) d.reload(); };
  return (
    <section className="card inner stack" aria-labelledby={`lk-${guestId}`}>
      <h3 id={`lk-${guestId}`}>{t('lk.title')}</h3>
      <p className="muted small">{t('lk.help')}</p>
      {v.worksFor.length === 0 && v.family.length === 0 && <p className="muted small">{t('lk.none')}</p>}
      {v.worksFor.length > 0 && <ul className="plain small" aria-label={t('lk.worksFor')}>{v.worksFor.map((w) => (
        <li key={w.linkId} className="row between wrap"><span><span className="muted">{t('lk.worksFor')}: </span>{w.company.name}{w.relation ? <span className="muted"> · {w.relation}</span> : null}</span>
          {edit && <button className="small" aria-label={t('lk.removeOf', { name: w.company.name })} disabled={a.busy} onClick={() => remove(w.linkId)}>{t('lk.remove')}</button>}</li>))}</ul>}
      {v.family.length > 0 && <ul className="plain small" aria-label={t('lk.family')}>{v.family.map((f) => (
        <li key={f.linkId} className="row between wrap"><span><span className="muted">{t('lk.family')}: </span>
          {onOpen ? <button className="link" aria-label={t('lk.open', { name: f.guest.fullName })} onClick={() => onOpen(f.guest.id)}>{f.guest.fullName}</button> : f.guest.fullName}
          {f.relation ? <span className="muted"> · {f.reads === 'THEIRS' ? f.relation : t('lk.this', { relation: f.relation })}</span> : null}</span>
          {edit && <button className="small" aria-label={t('lk.removeOf', { name: f.guest.fullName })} disabled={a.busy} onClick={() => remove(f.linkId)}>{t('lk.remove')}</button>}</li>))}</ul>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {edit && (adding ? <AddLink path={path} guestId={guestId} onDone={() => { setAdding(false); d.reload(); }} onCancel={() => setAdding(false)} />
        : <div><button onClick={() => setAdding(true)}>{t('lk.add')}</button></div>)}
    </section>
  );
}

function AddLink({ path, guestId, onDone, onCancel }: { path: string; guestId: string; onDone: () => void; onCancel: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const a = useAction();
  const [kind, setKind] = useState<'WORKS_FOR' | 'FAMILY'>(can('company.view') ? 'WORKS_FOR' : 'FAMILY');
  const [q, setQ] = useState(''); const [found, setFound] = useState<Found[] | null>(null); const [pick, setPick] = useState<Found | null>(null);
  const [relation, setRelation] = useState('');
  useEffect(() => {
    setFound(null);
    if (q.trim().length < 2 || pick) return;
    const timer = window.setTimeout(async () => {
      try {
        if (kind === 'WORKS_FOR') {
          const r = await api<{ items: Array<{ id: string; name: string; status: string }> }>('GET', `/v1/companies?q=${encodeURIComponent(q.trim())}&limit=8`);
          setFound(r.items.filter((c) => c.status !== 'ARCHIVED').map((c) => ({ id: c.id, name: c.name, sub: null })));
        } else {
          const r = await api<{ items: Array<{ id: string; fullName: string; phone: string | null }> }>('GET', `/v1/guests/search?q=${encodeURIComponent(q.trim())}`);
          setFound(r.items.filter((g) => g.id !== guestId).slice(0, 8).map((g) => ({ id: g.id, name: g.fullName, sub: g.phone })));
        }
      } catch { setFound([]); }
    }, 300);
    return () => window.clearTimeout(timer);
  }, [q, kind, pick, guestId]);
  const save = async () => {
    if (!pick) return;
    const body = kind === 'WORKS_FOR' ? { kind, companyId: pick.id } : { kind, guestId: pick.id };
    if (await a.run(() => api('POST', path, { ...body, ...(relation.trim().length >= 2 ? { relation: relation.trim() } : {}) }))) onDone();
  };
  return (
    <div className="stack" role="group" aria-label={t('lk.add')}>
      <label>{t('lk.kind')}<select value={kind} onChange={(e) => { setKind(e.target.value as typeof kind); setPick(null); setQ(''); }}>
        {can('company.view') && <option value="WORKS_FOR">{t('lk.kind.WORKS_FOR')}</option>}<option value="FAMILY">{t('lk.kind.FAMILY')}</option></select></label>
      {pick ? <div className="row between wrap"><strong>{pick.name}</strong><button className="small" onClick={() => { setPick(null); setQ(''); }}>{t('cc.cancel')}</button></div> : <>
        <label>{kind === 'WORKS_FOR' ? t('lk.findCompany') : t('lk.findGuest')}<input value={q} maxLength={80} onChange={(e) => setQ(e.target.value)} /></label>
        {found && (found.length === 0 ? <p className="muted small">{t('lk.noMatch')}</p> : (
          <ul className="plain small">{found.map((x) => <li key={x.id} className="row between wrap"><span>{x.name}{x.sub ? <span className="muted" dir="ltr"> · {x.sub}</span> : null}</span>
            <button className="small" aria-label={`${t('lk.pick')} ${x.name}`} onClick={() => setPick(x)}>{t('lk.pick')}</button></li>)}</ul>))}
      </>}
      <label>{kind === 'WORKS_FOR' ? t('lk.relationWork') : t('lk.relationFamily')}<input value={relation} maxLength={40} placeholder={kind === 'FAMILY' ? t('lk.relationHint') : ''} onChange={(e) => setRelation(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || !pick} onClick={save}>{t('lk.save')}</button><button onClick={onCancel}>{t('cc.cancel')}</button></div>
    </div>
  );
}
