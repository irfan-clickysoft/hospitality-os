import { useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Banner, Tabs } from '../ui/ds.js';
import { Chip, ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount } from './types.js';
import { Waiting } from '../ui/Waiting.js';

interface Plan { id: string; code: string; name: string; kind: 'BASE' | 'DERIVED'; parentPlanId: string | null; audience?: string; status: string }
interface RoomType { id: string; code: string; name: string; status: string }
interface Season { id: string; name: string; startDate: string; endDate: string; priority: number; values: Array<{ roomTypeId: string; amount: Amount; weekendAmount: Amount | null }> }
interface Restriction { id: string; roomTypeId: string | null; startDate: string; endDate: string; minLos: number | null; maxLos: number | null; closedToArrival: boolean; closedToDeparture: boolean; stopSell: boolean }
interface PlanDetail extends Plan { baseRates: Array<{ roomTypeId: string; amount: Amount; weekendAmount: Amount | null }>; seasons: Season[]; restrictions: Restriction[] }
interface Change { id: string; plan: string; planId: string; kind: string; summary: string; detail: Array<Record<string, string | null>>; status: string; createdBy: string; author: string | null; createdAt: string; decider: string | null; decidedAt: string | null; decisionNote: string | null }
interface CalNight { date: string; price: string | null; source: string | null; stopSell: boolean; closedToArrival: boolean; minLos: number | null; available: number | null }
interface Calendar { roomTypes: Array<{ roomTypeId: string; code: string; name: string; nights: CalNight[] }> }
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const monthStart = (d: string) => `${d.slice(0, 8)}01`;
const nextMonth = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() + 1, 1); return x.toISOString().slice(0, 10); };
const prevMonth = (d: string) => { const x = new Date(`${d}T00:00:00Z`); x.setUTCMonth(x.getUTCMonth() - 1, 1); return x.toISOString().slice(0, 10); };

/**
 * Seasons (peak, wedding, Ramadan), single-date prices and closures, for managers.
 * Nothing here changes what guests are quoted by itself: each change is sent for approval and goes live when a different manager approves it.
 */
export function Seasons() {
  const { t } = useT(); const { property, can, me } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const plans = useLive<{ items: Plan[] }>(`${base}/rate-plans`, 120_000);
  const types = useLive<{ items: RoomType[] }>(`${base}/room-types`, 120_000);
  const changes = useLive<{ items: Change[] }>(`${base}/rate-changes`, 30_000);
  const [pick, setPick] = useState(''); const [tab, setTab] = useState<'seasons' | 'calendar' | 'waiting'>('seasons');
  const all = plans.data?.items ?? []; const bases = all.filter((p) => p.kind === 'BASE' && p.status === 'ACTIVE');
  const plan = bases.find((p) => p.id === pick) ?? bases[0];
  const waiting = (changes.data?.items ?? []).filter((c) => c.status === 'PENDING');
  const reloadAll = () => { changes.reload(); };
  if (!plans.data || !types.data) return <Waiting on={[plans, types]} />;
  const activeTypes = types.data.items.filter((x) => x.status === 'ACTIVE');
  return (
    <section className="stack">
      <h2>{t('sea.title')}</h2>
      <p className="muted small">{t('sea.intro')}</p>
      {waiting.length > 0 && tab !== 'waiting' && <Banner level="ACTION" title={t('sea.waitingN', { n: waiting.length })} action={<button className="primary" onClick={() => setTab('waiting')}>{t('sea.review')}</button>} />}
      <div className="chips" role="group" aria-label={t('sea.plan')}>{bases.map((p) => <Chip key={p.id} active={plan?.id === p.id} onClick={() => setPick(p.id)}>{p.name}</Chip>)}</div>
      {plan && <Followers plan={plan} all={all} />}
      <Tabs label={t('sea.title')} value={tab} onChange={setTab} tabs={[{ id: 'seasons', label: t('sea.tabSeasons') }, { id: 'calendar', label: t('sea.tabCalendar') }, { id: 'waiting', label: t('sea.tabWaiting'), badge: waiting.length }]} />
      {tab === 'seasons' && plan && <SeasonList key={plan.id} base={base} plan={plan} types={activeTypes} canEdit={can('rate.manage')} onProposed={reloadAll} />}
      {tab === 'calendar' && plan && <RateCalendar key={plan.id} base={base} plan={plan} types={activeTypes} canEdit={can('rate.manage')} onProposed={reloadAll} />}
      {tab === 'waiting' && <WaitingChanges base={base} changes={changes.data?.items ?? []} meId={me!.user.id} canApprove={can('rate.approve')} canEdit={can('rate.manage')} onDone={reloadAll} />}
    </section>
  );
}

/** Plans that take their prices from this one: a change here moves them too (a corporate plan derived from it follows). */
function Followers({ plan, all }: { plan: Plan; all: Plan[] }) {
  const { t } = useT();
  const kids = all.filter((p) => p.kind === 'DERIVED' && p.parentPlanId === plan.id && p.status === 'ACTIVE');
  if (!kids.length) return <p className="muted small">{t('sea.noFollowers')}</p>;
  return <p className="muted small">{t('sea.followers', { names: kids.map((k) => k.name).join(', ') })}</p>;
}

function SeasonList({ base, plan, types, canEdit, onProposed }: { base: string; plan: Plan; types: RoomType[]; canEdit: boolean; onProposed: () => void }) {
  const { t, locale } = useT();
  const detail = useLive<PlanDetail>(`${base}/rate-plans/${plan.id}`, 60_000);
  const [adding, setAdding] = useState(false); const [sent, setSent] = useState(false);
  const { busy, problem, run } = useAction();
  const typeName = (id: string) => types.find((x) => x.id === id)?.name ?? '';
  if (!detail.data) return <Waiting on={detail} />;
  const remove = async (s: Season) => { if (await run(() => api('DELETE', `${base}/rate-plans/${plan.id}/seasons/${s.id}`))) { setSent(true); onProposed(); } };
  const seasons = [...detail.data.seasons].sort((a, b) => a.startDate.localeCompare(b.startDate));
  return (
    <div className="stack">
      {sent && <p className="ok" role="status">{t('sea.sent')}</p>}
      <div className="actions">{canEdit && <button className="primary" onClick={() => { setSent(false); setAdding(true); }}>{t('sea.add')}</button>}</div>
      {seasons.length === 0 ? <p className="muted center">{t('sea.none')}</p> : (
        <ul className="plain stack">{seasons.map((s) => (
          <li key={s.id} className="card inner stack">
            <div className="row between"><strong>{s.name}</strong><span className="muted small">{shortDate(s.startDate, locale)} → {shortDate(addDays(s.endDate, -1), locale)} · {t('sea.priority')} {s.priority}</span></div>
            <ul className="plain">{s.values.map((v) => <li key={v.roomTypeId} className="row between"><span>{typeName(v.roomTypeId)}</span><span dir="ltr">{money(v.amount)}{v.weekendAmount ? ` · ${t('sea.weekend')} ${money(v.weekendAmount)}` : ''}</span></li>)}</ul>
            {canEdit && <div className="actions"><button disabled={busy} onClick={() => void remove(s)}>{t('sea.remove')}</button></div>}
          </li>))}</ul>)}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {adding && <AddSeason base={base} plan={plan} detail={detail.data} types={types} onClose={() => setAdding(false)} onSent={() => { setAdding(false); setSent(true); onProposed(); }} />}
    </div>
  );
}

const TEMPLATES: Array<{ id: string; name: Key; pct: number }> = [{ id: 'peak', name: 'sea.t.peak', pct: 25 }, { id: 'wedding', name: 'sea.t.wedding', pct: 100 }, { id: 'ramadan', name: 'sea.t.ramadan', pct: -20 }];

function AddSeason({ base, plan, detail, types, onClose, onSent }: { base: string; plan: Plan; detail: PlanDetail; types: RoomType[]; onClose: () => void; onSent: () => void }) {
  const { t } = useT();
  const normal = (id: string) => Number(detail.baseRates.find((b) => b.roomTypeId === id)?.amount.amount ?? '0');
  const [name, setName] = useState(''); const [from, setFrom] = useState(''); const [last, setLast] = useState(''); const [priority, setPriority] = useState('5');
  const [pct, setPct] = useState('');
  const [rows, setRows] = useState<Record<string, { amount: string; weekend: string }>>(() => Object.fromEntries(types.map((x) => [x.id, { amount: '', weekend: '' }])));
  const { busy, problem, run } = useAction();
  const fill = (p: number) => setRows(Object.fromEntries(types.map((x) => [x.id, { amount: String(Math.round(normal(x.id) * (1 + p / 100))), weekend: '' }])));
  const pctOk = /^-?\d{1,4}(\.\d{1,2})?$/.test(pct.trim()) && Number(pct) > -100;
  const used = types.filter((x) => rows[x.id]!.amount.trim() !== '');
  const valid = name.trim().length >= 2 && /^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(last) && last >= from && used.length > 0
    && used.every((x) => MONEY.test(rows[x.id]!.amount) && Number(rows[x.id]!.amount) > 0 && (rows[x.id]!.weekend === '' || MONEY.test(rows[x.id]!.weekend))) && /^\d{1,3}$/.test(priority) && Number(priority) <= 100;
  const send = async () => {
    const body = { name: name.trim(), startDate: from, endDate: addDays(last, 1), priority: Number(priority), values: used.map((x) => ({ roomTypeId: x.id, amount: rows[x.id]!.amount, ...(rows[x.id]!.weekend ? { weekendAmount: rows[x.id]!.weekend } : {}) })) };
    if (await run(() => api('POST', `${base}/rate-plans/${plan.id}/seasons`, body))) onSent();
  };
  return (
    <Sheet title={t('sea.add')} onClose={onClose} wide>
      <div className="stack">
        <p className="muted small">{t('sea.addHelp', { plan: plan.name })}</p>
        <div className="chips" role="group" aria-label={t('sea.template')}>{TEMPLATES.map((x) => <Chip key={x.id} onClick={() => { setName(t(x.name)); setPct(String(x.pct)); fill(x.pct); }}>{t(x.name)}</Chip>)}</div>
        <label>{t('sea.name')}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <div className="grid2">
          <label>{t('sea.first')}<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} dir="ltr" /></label>
          <label>{t('sea.last')}<input type="date" min={from} value={last} onChange={(e) => setLast(e.target.value)} dir="ltr" /></label>
        </div>
        <label>{t('sea.priorityLabel')}<input value={priority} onChange={(e) => setPriority(e.target.value.replace(/\D/g, ''))} inputMode="numeric" dir="ltr" /></label>
        <div className="row"><label style={{ flex: 1 }}>{t('sea.pct')}<input value={pct} onChange={(e) => setPct(e.target.value.replace(/[^\d.-]/g, ''))} inputMode="decimal" dir="ltr" placeholder="25" /></label>
          <button type="button" disabled={!pctOk} onClick={() => fill(Number(pct))}>{t('sea.fill')}</button></div>
        <table className="table"><thead><tr><th>{t('sea.roomType')}</th><th>{t('sea.normal')}</th><th>{t('sea.seasonPrice')}</th><th>{t('sea.weekendPrice')}</th></tr></thead>
          <tbody>{types.map((x) => (
            <tr key={x.id}><td>{x.name}</td><td dir="ltr">{normal(x.id).toLocaleString('en-US')}</td>
              <td><input aria-label={`${x.name} ${t('sea.seasonPrice')}`} value={rows[x.id]!.amount} onChange={(e) => setRows({ ...rows, [x.id]: { ...rows[x.id]!, amount: e.target.value.replace(/[^\d.]/g, '') } })} inputMode="decimal" dir="ltr" /></td>
              <td><input aria-label={`${x.name} ${t('sea.weekendPrice')}`} value={rows[x.id]!.weekend} onChange={(e) => setRows({ ...rows, [x.id]: { ...rows[x.id]!, weekend: e.target.value.replace(/[^\d.]/g, '') } })} inputMode="decimal" dir="ltr" placeholder={t('rt.sameAsWeekday')} /></td></tr>))}</tbody></table>
        <p className="muted small">{t('sea.blankNote')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={!valid || busy} onClick={() => void send()}>{t('sea.send')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </Sheet>
  );
}

function RateCalendar({ base, plan, types, canEdit, onProposed }: { base: string; plan: Plan; types: RoomType[]; canEdit: boolean; onProposed: () => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const [month, setMonth] = useState(monthStart(property!.businessDate));
  const to = nextMonth(month);
  const cal = useLive<Calendar>(`${base}/rate-calendar?planId=${plan.id}&from=${month}&to=${to}`, 60_000, undefined);
  const [typeId, setTypeId] = useState(''); const [from, setFrom] = useState(''); const [last, setLast] = useState('');
  const [what, setWhat] = useState<'PRICE' | 'STOP' | 'MINLOS'>('PRICE'); const [val, setVal] = useState(''); const [sent, setSent] = useState(false);
  const { busy, problem, run } = useAction();
  const rows = cal.data?.roomTypes.filter((r) => !typeId || r.roomTypeId === typeId || true) ?? [];
  const chosenType = typeId || types[0]?.id || '';
  const pick = (d: string, rt: string) => { setSent(false); setTypeId(rt); if (!from || last || rt !== chosenType) { setFrom(d); setLast(''); } else if (d >= from) setLast(d); else { setFrom(d); setLast(''); } };
  const end = last || from;
  const inRange = (d: string, rt: string) => !!from && rt === chosenType && d >= from && d <= end;
  const valid = !!from && !!chosenType && (what === 'STOP' || (what === 'PRICE' ? MONEY.test(val) && Number(val) > 0 : /^\d{1,3}$/.test(val) && Number(val) >= 1));
  const send = async () => {
    const plansBase = `${base}/rate-plans/${plan.id}`;
    const r = await run(() => what === 'PRICE' ? api('POST', `${plansBase}/overrides`, { roomTypeId: chosenType, from, to: addDays(end, 1), amount: val, confirmWarnings: true })
      : api('POST', `${plansBase}/restrictions`, { roomTypeId: chosenType, startDate: from, endDate: addDays(end, 1), ...(what === 'STOP' ? { stopSell: true } : { minLos: Number(val) }) }));
    if (r) { setSent(true); setFrom(''); setLast(''); setVal(''); onProposed(); }
  };
  const monthLabel = new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${month}T00:00:00Z`));
  const cell = useMemo(() => (n: CalNight) => ({ cls: n.stopSell ? 'cal-stop' : n.source?.startsWith('OVERRIDE') ? 'cal-ovr' : n.source?.startsWith('SEASON') ? 'cal-season' : '' }), []);
  return (
    <div className="stack">
      <div className="row between"><button onClick={() => setMonth(prevMonth(month))} aria-label={t('sea.prev')}>‹</button><strong>{monthLabel}</strong><button onClick={() => setMonth(nextMonth(month))} aria-label={t('sea.next')}>›</button></div>
      {!cal.data ? <Waiting on={cal} /> : (
        <div style={{ overflowX: 'auto' }}>
          <table className="table" aria-label={t('sea.tabCalendar')}>
            <thead><tr><th>{t('sea.roomType')}</th>{cal.data.roomTypes[0]?.nights.map((n) => <th key={n.date} dir="ltr">{Number(n.date.slice(8))}</th>)}</tr></thead>
            <tbody>{rows.map((r) => (
              <tr key={r.roomTypeId}><th scope="row">{r.name}</th>{r.nights.map((n) => (
                <td key={n.date} className={cell(n).cls} style={inRange(n.date, r.roomTypeId) ? { outline: '2px solid currentColor' } : undefined}>
                  <button type="button" className="link" disabled={!canEdit} title={`${n.date}${n.source ? ` · ${n.source}` : ''}`} onClick={() => pick(n.date, r.roomTypeId)} dir="ltr">
                    {n.stopSell ? '✕' : n.price ? Number(n.price).toLocaleString('en-US', { maximumFractionDigits: 0 }) : '—'}{n.minLos ? ` ≥${n.minLos}` : ''}</button></td>))}</tr>))}</tbody>
          </table>
        </div>)}
      <p className="muted small">{t('sea.legend')}</p>
      {sent && <p className="ok" role="status">{t('sea.sent')}</p>}
      {canEdit && (
        <div className="card inner stack">
          <strong>{t('sea.change')}</strong>
          <p className="muted small">{from ? t('sea.picked', { type: types.find((x) => x.id === chosenType)?.name ?? '', from: shortDate(from, locale), to: shortDate(end, locale) }) : t('sea.pickHelp')}</p>
          <label>{t('sea.doWhat')}<select value={what} onChange={(e) => { setWhat(e.target.value as typeof what); setVal(''); }}><option value="PRICE">{t('sea.doPrice')}</option><option value="STOP">{t('sea.doStop')}</option><option value="MINLOS">{t('sea.doMin')}</option></select></label>
          {what !== 'STOP' && <label>{what === 'PRICE' ? t('sea.newPrice') : t('sea.minNights')}<input value={val} onChange={(e) => setVal(e.target.value.replace(/[^\d.]/g, ''))} inputMode="decimal" dir="ltr" /></label>}
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button className="primary" disabled={!valid || busy} onClick={() => void send()}>{t('sea.send')}</button></div>
        </div>)}
    </div>
  );
}

function WaitingChanges({ base, changes, meId, canApprove, canEdit, onDone }: { base: string; changes: Change[]; meId: string; canApprove: boolean; canEdit: boolean; onDone: () => void }) {
  const { t, locale } = useT();
  const { busy, problem, run } = useAction();
  const [note, setNote] = useState<Record<string, string>>({});
  const pending = changes.filter((c) => c.status === 'PENDING'); const done = changes.filter((c) => c.status !== 'PENDING').slice(0, 15);
  const decide = async (c: Change, approve: boolean) => { if (await run(() => api('POST', `${base}/rate-changes/${c.id}/decision`, { approve, ...(note[c.id]?.trim() ? { note: note[c.id]!.trim() } : {}) }))) onDone(); };
  const withdraw = async (c: Change) => { if (await run(() => api('POST', `${base}/rate-changes/${c.id}/cancel`))) onDone(); };
  const when = (iso: string) => new Date(iso).toLocaleString(locale === 'ur' ? 'ur-PK-u-nu-latn' : 'en-GB', { dateStyle: 'short', timeStyle: 'short' });
  return (
    <div className="stack">
      {pending.length === 0 && <p className="muted center">{t('sea.nothingWaiting')}</p>}
      <ul className="plain stack">{pending.map((c) => {
        const mine = c.createdBy === meId;
        return (
          <li key={c.id} className="card inner stack">
            <strong>{c.summary}</strong>
            <span className="muted small">{t('sea.by', { who: c.author ?? '', when: when(c.createdAt) })}</span>
            {c.detail.length > 0 && <table className="table"><tbody>{c.detail.slice(0, 10).map((d, i) => <tr key={i}><td>{d.roomType ?? d.date ?? d.season}</td>{d.now !== undefined && <td dir="ltr">{d.normal ?? '—'} → <strong>{d.now}</strong>{d.weekend ? ` (${t('sea.weekend')} ${d.weekend})` : ''}</td>}</tr>)}</tbody></table>}
            {mine ? <p className="muted small">{t('sea.mine')}</p> : canApprove && (<>
              <label>{t('sea.note')}<input value={note[c.id] ?? ''} onChange={(e) => setNote({ ...note, [c.id]: e.target.value })} /></label>
              <div className="actions"><button className="primary" disabled={busy} onClick={() => void decide(c, true)}>{t('sea.approve')}</button><button disabled={busy || !(note[c.id] ?? '').trim()} onClick={() => void decide(c, false)}>{t('sea.reject')}</button></div></>)}
            {mine && canEdit && <div className="actions"><button disabled={busy} onClick={() => void withdraw(c)}>{t('sea.withdraw')}</button></div>}
          </li>);
      })}</ul>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {done.length > 0 && <section className="stack"><h3>{t('sea.recent')}</h3><ul className="plain small">{done.map((c) => (
        <li key={c.id} className="card inner stack"><span><strong>{t(`sea.st.${c.status}` as Key)}</strong> · {c.summary}</span><span className="muted">{c.decider ?? c.author ?? ''}{c.decidedAt ? ` · ${when(c.decidedAt)}` : ''}{c.decisionNote ? ` · ${c.decisionNote}` : ''}</span></li>))}</ul></section>}
    </div>
  );
}
