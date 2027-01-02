import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount, ReservationDetail } from './types.js';

interface Name { id: string; name: string }
/** The companies a guest or a booking may be linked to, by name only. Null for someone who may not choose one, or until the list is here. */
export function useCompanyNames(): Name[] | null {
  const { can } = useAuth();
  return useLive<{ items: Name[] }>(can('company.choose') || can('company.view') ? '/v1/company-names' : null, 300_000).data?.items ?? null;
}
/** The names as options. A company the record has already, which is no longer offered, stays in the list. */
export const CompanyOptions = ({ items, current }: { items: Name[]; current?: Name | null }) => <>
  {current && !items.some((c) => c.id === current.id) && <option value={current.id}>{current.name}</option>}
  {items.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</>;

/** The company of a booking or a walk-in. Nothing is shown to someone who may not choose one, or where the business has no company. */
export function CompanyField({ names, value, onChange }: { names: Name[] | null; value: string; onChange: (id: string) => void }) {
  const { t } = useT();
  if (!names?.length) return null;
  return <label>{t('ar.company')} ({t('common.optional')})<select value={value} onChange={(e) => onChange(e.target.value)}><option value="">—</option><CompanyOptions items={names} /></select></label>;
}

/** The booking's company on its page, with the way to add, change or take it off. A group's bookings follow their group. */
export function CompanyLine({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t } = useT(); const { can } = useAuth(); const names = useCompanyNames(); const [open, setOpen] = useState(false);
  const may = can('reservation.modify') && !r.group && ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(r.status) && !!names && (!!r.company || names.length > 0);
  if (!r.company && !may) return null;
  return (<>
    <p className="small muted">{t('ar.company')}: {r.company ? <strong>{r.company.name}</strong> : t('gp.noCompany')}{may && <> <button className="link small" onClick={() => setOpen(true)}>{t(r.company ? 'bkc.change' : 'bkc.add')}</button></>}</p>
    {open && names && <CompanyChangeSheet r={r} names={names} onDone={onChanged} onClose={() => setOpen(false)} />}
  </>);
}

interface Change {
  company: Name | null; previousTotal: Amount; newTotal: Amount; difference: Amount; noCompanyRate: boolean; leftOnOldBill: Amount | null; billing: { window: number; pays: string[]; note: string | null } | null;
  rooms: Array<{ lineId: string; roomType: string; plan: { before: string; after: string }; mealPlan: { before: string; after: string }; nightsRepriced: number; nightsCharged: number; discountRemoved: Amount | null }>;
}
/**
 * Adds, changes or takes off the company of a booking, before arrival or during the stay. The server works out first what it would do: which nights get
 * the company's rate, what the stay then costs and what the company pays for. Nights already on the bill stay as they are.
 */
function CompanyChangeSheet({ r, names, onDone, onClose }: { r: ReservationDetail; names: Name[]; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction();
  const url = `/v1/properties/${property!.id}/reservations/${r.id}/company`;
  const had = r.company?.id ?? '';
  const [companyId, setCompanyId] = useState(had); const [keep, setKeep] = useState(false); const [reason, setReason] = useState('');
  const [pre, setPre] = useState<Change | null>(null); const [preErr, setPreErr] = useState<string | null>(null); const [saved, setSaved] = useState<Change | null>(null);
  const [version] = useState(r.version);      // the booking as it was when this opened: a change by someone else since is told, not written over
  const changed = companyId !== had;
  const body = (why: string) => ({ companyId: companyId || null, reprice: !keep, reason: why, version });
  useEffect(() => {
    setPre(null); setPreErr(null);
    if (!changed || saved) return;
    let dead = false;
    api<Change>('POST', `${url}/preview`, body('preview')).then((x) => { if (!dead) setPre(x); }).catch((e) => { if (!dead) setPreErr(e instanceof ApiError ? e.code : 'network'); });
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, keep]);
  const save = async () => { const x = await run(() => api<{ change: Change }>('PUT', url, body(reason.trim()))); if (x) { setSaved(x.change); onDone(); } };
  const diff = (c: Change) => `${Number(c.difference.amount) > 0 ? '+' : ''}${money(c.difference)}`;
  const details = (c: Change) => (<>
    {c.noCompanyRate && <p className="warnbox small">{t('bkc.noRate', { company: c.company?.name ?? '' })}</p>}
    {c.rooms.map((x) => (
      <div key={x.lineId} className="small">
        <strong>{x.roomType}</strong>: {x.plan.before === x.plan.after ? t('bkc.samePlan', { plan: x.plan.after }) : t('bkc.newPlan', { before: x.plan.before, after: x.plan.after, n: x.nightsRepriced })}
        {x.nightsCharged > 0 && <> {t('bkc.charged', { n: x.nightsCharged })}</>}
        {x.mealPlan.before !== x.mealPlan.after && <> {t('bkc.meals', { before: t(`gp.meal.${x.mealPlan.before}` as Key), after: t(`gp.meal.${x.mealPlan.after}` as Key) })}</>}
        {x.discountRemoved && <> {t('bkc.discountGone', { amount: money(x.discountRemoved) })}</>}
      </div>))}
    {c.billing && <p className="small">{t('bkc.billing', { company: c.company?.name ?? '', n: c.billing.window, what: c.billing.pays.length ? c.billing.pays.map((k) => t(`bw.key.${k}` as Key)).join(', ') : '—' })}{c.billing.note ? ` ${c.billing.note}` : ''}</p>}
    {c.leftOnOldBill && <p className="warnbox small">{t('bkc.leftOnOld', { company: r.company?.name ?? '', amount: money(c.leftOnOldBill) })}</p>}
  </>);
  return (
    <Sheet title={t(had ? 'bkc.change' : 'bkc.add')} onClose={onClose}>
      {saved ? (<div className="stack">
        <p className="ok big" role="status">✓ {saved.company ? t('bkc.saved', { company: saved.company.name }) : t('bkc.removed')}</p>
        <p>{t('eb.newTotal')}: <strong>{money(saved.newTotal)}</strong> <span className="muted small">({diff(saved)}) {t('d.exTax')}</span></p>
        {details(saved)}
        <div className="actions"><button className="primary" onClick={onClose}>{t('common.close')}</button></div>
      </div>) : (<div className="stack">
        <p className="muted small">{t('bkc.help')}</p>
        <label>{t('ar.company')}<select value={companyId} autoFocus onChange={(e) => setCompanyId(e.target.value)}><option value="">{t('gp.noCompany')}</option><CompanyOptions items={names} current={r.company} /></select></label>
        <label className="check"><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> {t('bkc.keep')}</label>
        {changed && (pre ? (
          <div className="card inner stack" role="status"><div className="row between"><span>{t('eb.newTotal')}</span><strong className="big">{money(pre.newTotal)}</strong></div>
            <p className="small">{t('snd.was')}: <span dir="ltr">{money(pre.previousTotal)}</span> · {t('snd.change')}: <strong dir="ltr">{diff(pre)}</strong> · {t('d.exTax')}</p>
            {details(pre)}</div>
        ) : preErr ? <ErrorLine code={preErr} /> : <p className="muted small" role="status">{t('common.loading')}</p>)}
        <label>{t('eb.why')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} placeholder={t('bkc.whyHint')} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || !pre || reason.trim().length < 3} onClick={() => void save()}>{t('common.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>)}
    </Sheet>
  );
}
