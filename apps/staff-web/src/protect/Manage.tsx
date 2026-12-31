import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { type Amount, type Factor, Factors, RiskBadge, useWhen, whyText } from './Work.js';

/** "12000.50" → "1200050" (paisa); null when it is not an amount. */
export const toMinor = (v: string): string | null => { const m = /^\s*(\d{1,11})(?:\.(\d{1,2}))?\s*$/.exec(v); return m ? (BigInt(m[1]!) * 100n + BigInt((m[2] ?? '0').padEnd(2, '0'))).toString() : null; };
export const fromMinor = (m: string | number): string => { const b = BigInt(m); return `${b / 100n}.${String(b % 100n).padStart(2, '0')}`; };
const num = (v: string, d: number) => (Number.isFinite(Number(v)) && v.trim() !== '' ? Number(v) : d);

// ───────────── dashboard ─────────────
interface Dash {
  currency: string;
  bookings: { total: number; needingAdvance: number; secured: number; securedPct: number | null; stillOpen: number; lostUnpaid: number; otaCollected: number; holdsConfirmedByPayment: number; holdsLapsed: number };
  money: { advanceRequired: Amount; advanceCollected: Amount; collectedOnline: Amount; refunded: Amount; heldNet: Amount; collectedAfterFollowUp: Amount; bookingsPaidAfterFollowUp: number };
  noShows: { count: number; feesCharged: Amount; feesWaived: Amount };
  followUp: { contacts: number; tasksDone: number; emailsSent: number; promises: number; promisesKept: number };
  otaCases: Array<{ kind: string; status: string; n: number }>; inventory: { roomNightsReleased: number; roomNightsResold: number }; notMeasured: string[];
}
const monthStart = (d: string) => `${d.slice(0, 7)}-01`;
/** What Revenue Protect measured: only recorded facts, with what each figure means and what is not measured. */
export function Dashboard() {
  const { t } = useT(); const { property } = useAuth();
  const today = property!.businessDate;
  const [from, setFrom] = useState(monthStart(today)); const [to, setTo] = useState(today);
  const d = useLive<Dash>(from <= to ? `/v1/properties/${property!.id}/revenue-protect/dashboard?from=${from}&to=${to}` : null, 300_000);
  const tile = (label: Key, value: string | number, hint?: Key) => <div className="card inner stack"><span className="muted small">{t(label)}</span><strong>{value}</strong>{hint && <span className="muted small">{t(hint)}</span>}</div>;
  return (
    <section className="stack">
      <h2>{t('rvp.dash.title')}</h2>
      <p className="muted small">{t('rvp.dash.intro')}</p>
      <div className="row wrap"><label>{t('rvp.from')}<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></label><label>{t('rvp.to')}<input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></label></div>
      {from > to ? <p className="error">{t('rp.badPeriod')}</p> : !d.data ? <Waiting on={d} /> : <>
        <h3>{t('rvp.dash.bookings')}</h3>
        <div className="rvp-tiles">
          {tile('rvp.dash.total', d.data.bookings.total)}
          {tile('rvp.dash.needing', d.data.bookings.needingAdvance)}
          {tile('rvp.dash.secured', d.data.bookings.securedPct === null ? `${d.data.bookings.secured}` : `${d.data.bookings.secured} (${d.data.bookings.securedPct}%)`)}
          {tile('rvp.dash.stillOpen', d.data.bookings.stillOpen)}
          {tile('rvp.dash.lost', d.data.bookings.lostUnpaid, 'rvp.dash.lostHint')}
          {tile('rvp.dash.otaCollected', d.data.bookings.otaCollected)}
          {tile('rvp.dash.holdsPaid', d.data.bookings.holdsConfirmedByPayment)}
          {tile('rvp.dash.holdsLapsed', d.data.bookings.holdsLapsed)}
        </div>
        <h3>{t('rvp.dash.money')}</h3>
        <div className="rvp-tiles">
          {tile('rvp.dash.required', money(d.data.money.advanceRequired))}
          {tile('rvp.dash.collected', money(d.data.money.advanceCollected), 'rvp.dash.collectedHint')}
          {tile('rvp.dash.online', money(d.data.money.collectedOnline))}
          {tile('rvp.dash.refunded', money(d.data.money.refunded))}
          {tile('rvp.dash.held', money(d.data.money.heldNet), 'rvp.dash.heldHint')}
          {tile('rvp.dash.afterFollowUp', `${money(d.data.money.collectedAfterFollowUp)} · ${d.data.money.bookingsPaidAfterFollowUp}`, 'rvp.dash.afterHint')}
        </div>
        <h3>{t('rvp.dash.work')}</h3>
        <div className="rvp-tiles">
          {tile('rvp.dash.contacts', d.data.followUp.contacts)}
          {tile('rvp.dash.tasksDone', d.data.followUp.tasksDone)}
          {tile('rvp.dash.emails', d.data.followUp.emailsSent)}
          {tile('rvp.dash.promises', `${d.data.followUp.promisesKept} / ${d.data.followUp.promises}`, 'rvp.dash.promisesHint')}
          {tile('rvp.dash.noShows', `${d.data.noShows.count} · ${money(d.data.noShows.feesCharged)}`, 'rvp.dash.noShowsHint')}
          {tile('rvp.dash.released', `${d.data.inventory.roomNightsResold} / ${d.data.inventory.roomNightsReleased}`, 'rvp.dash.releasedHint')}
        </div>
        {d.data.otaCases.length > 0 && <><h3>{t('rvp.cases')}</h3><ul className="small">{d.data.otaCases.map((c) => <li key={`${c.kind}-${c.status}`}>{t(`rvp.ck.${c.kind}` as Key)} · {t(`rvp.cs.${c.status}` as Key)}: {c.n}</li>)}</ul></>}
        <p className="muted small">{t('rvp.dash.notMeasured')}</p>
      </>}
    </section>
  );
}

// ───────────── capabilities ─────────────
interface Caps { gateway: { available: boolean; why: string | null; via: string | null }; providers: Record<string, { built: boolean; notes: string; can: Record<string, string> }>; features: Array<{ feature: string; on: boolean }>; cardGuarantees: { approved: boolean } }
const CAPS = ['HOSTED_CHECKOUT', 'PAYMENT_LINK', 'SIGNED_NOTIFICATION', 'STATUS_QUERY', 'CARD_3DS', 'WALLET_JAZZCASH', 'WALLET_EASYPAISA', 'BANK_ACCOUNT', 'RAAST', 'REFUND_API', 'SETTLEMENT_REPORT_API', 'TOKENIZATION', 'PREAUTH_CAPTURE', 'MOTO', 'MERCHANT_INITIATED', 'NO_SHOW_CHARGE', 'OTA_VIRTUAL_CARD'];
const EV_TONE: Record<string, 'ok' | 'info' | 'warn' | 'neutral'> = { VERIFIED_SANDBOX: 'ok', VERIFIED_LIVE: 'ok', DOCUMENTED_UNTESTED: 'info', MANUAL_IN_PORTAL: 'warn', NOT_OFFERED: 'neutral', UNKNOWN: 'neutral' };
/** What each payment provider can do and how sure we are. Card guarantees stay off until a provider is verified and contractually approved for them. */
export function Capabilities() {
  const { t } = useT(); const { property } = useAuth();
  const c = useLive<Caps>(`/v1/properties/${property!.id}/revenue-protect/capabilities`, 300_000);
  if (!c.data) return <Waiting on={c} />;
  const built = Object.entries(c.data.providers).filter(([, p]) => p.built);
  return (
    <section className="stack">
      <h2>{t('rvp.caps.title')}</h2>
      <p className="muted small">{t('rvp.caps.intro')}</p>
      <p className="small"><strong>{t(c.data.gateway.available ? 'rvp.caps.gatewayOn' : 'rvp.caps.gatewayOff', { via: c.data.gateway.via ?? '—' })}</strong></p>
      <p className="small">{t('rvp.caps.noCardGuarantee')}</p>
      {built.map(([name, p]) => (
        <div key={name} className="stack"><h3>{name}</h3>
          <table className="rvp-table small"><tbody>{CAPS.map((k) => { const ev = p.can[k] ?? 'UNKNOWN'; return <tr key={k}><td>{t(`rvp.cap.${k}` as Key)}</td><td><StatusBadge tone={EV_TONE[ev] ?? 'neutral'} icon={ev.startsWith('VERIFIED') ? 'check' : ev === 'UNKNOWN' ? 'ring' : 'info'}>{t(`rvp.ev.${ev}` as Key)}</StatusBadge></td></tr>; })}</tbody></table>
        </div>))}
      <p className="muted small">{t('rvp.caps.others', { names: Object.entries(c.data.providers).filter(([, p]) => !p.built).map(([n]) => n).join(', ') })}</p>
      <h3>{t('rvp.caps.plan')}</h3>
      <ul className="small">{c.data.features.map((f) => <li key={f.feature}>{f.on ? '✓' : '—'} {t(`rvp.feat.${f.feature}` as Key)}</li>)}</ul>
    </section>
  );
}

// ───────────── payment policies ─────────────
interface Requirement { method: string; nights?: number; amountMinor?: string; percentBp?: number; due: { at: 'BOOKING'; withinHours: number } | { at: 'FREE_CANCEL_END'; withinHours?: number } | { at: 'BEFORE_ARRIVAL'; days: number } }
interface Policy { id: string; key: string; version: number; allBranches: boolean; name: string; priority: number; conditions: Record<string, unknown>; requirement: Requirement; status: 'DRAFT' | 'PUBLISHED' | 'RETIRED'; note: string | null;
  createdBy: string | null; createdAt: string; editedBy?: string[]; publishedBy: string | null; publishedAt: string | null; mine: boolean; bookings: number }
const SOURCES = ['PHONE', 'WHATSAPP', 'WEBSITE', 'WALK_IN', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'CORPORATE', 'TRAVEL_AGENT', 'OTHER'];
const METHODS = ['NONE', 'FIRST_NIGHT', 'NIGHTS', 'PERCENT', 'FIXED', 'PER_ROOM', 'FULL', 'CORPORATE_CREDIT'];
const CLASSES = ['NEW', 'RETURNING', 'VIP', 'CORPORATE', 'PRIOR_NO_SHOW'];
const RISK_LEVELS = ['MEDIUM', 'HIGH', 'CRITICAL'];

function describe(t: (k: Key, v?: Record<string, string | number>) => string, r: Requirement): string {
  const what = r.method === 'NIGHTS' ? t('rvp.m.NIGHTS_n', { n: r.nights ?? 1 }) : r.method === 'PERCENT' ? t('rvp.m.PERCENT_n', { pct: (r.percentBp ?? 0) / 100 }) : r.method === 'FIXED' || r.method === 'PER_ROOM' ? t(`rvp.m.${r.method}_n` as Key, { amount: money({ amount: fromMinor(r.amountMinor ?? '0') }) }) : t(`rvp.m.${r.method}` as Key);
  const due = r.due.at === 'BOOKING' ? t('rvp.due.BOOKING_n', { h: r.due.withinHours }) : r.due.at === 'BEFORE_ARRIVAL' ? t('rvp.due.BEFORE_ARRIVAL_n', { d: r.due.days }) : t('rvp.due.FREE_CANCEL_END');
  return `${what} · ${due}`;
}

/** The branch's payment policies: drafted by one person, published by another, never changed once published; a change is a new version. */
export function Policies() {
  const { t } = useT(); const { property, can } = useAuth(); const when = useWhen(); const stepUp = useStepUp();
  const base = `/v1/properties/${property!.id}/revenue-protect/policies`;
  const list = useLive<{ active: boolean; items: Policy[] }>(base, 120_000);
  const [edit, setEdit] = useState<null | { from?: Policy }>(null); const [sim, setSim] = useState(false);
  const { busy, problem, run } = useAction();
  if (!list.data) return <Waiting on={list} />;
  const act = async (p: Policy, what: 'publish' | 'retire' | 'discard') => {
    if (await run(() => stepUp(() => (what === 'discard' ? api('DELETE', `${base}/${p.id}`) : api('POST', `${base}/${p.id}/${what}`))))) list.reload();
  };
  const tone = (s: Policy['status']) => (s === 'PUBLISHED' ? 'ok' : s === 'DRAFT' ? 'info' : 'neutral') as 'ok' | 'info' | 'neutral';
  const shown = list.data.items.filter((p, k, all) => p.status !== 'RETIRED' || all.findIndex((x) => x.key === p.key) === k);
  return (
    <section className="stack">
      <h2>{t('rvp.pol.title')}</h2>
      <p className="muted small">{t('rvp.pol.intro')}</p>
      {!list.data.active && <p className="small">{t('rvp.pol.notInPlan')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions">{can('revenue_protect.manage') && <button className="primary" onClick={() => setEdit({})}>{t('rvp.pol.new')}</button>}<button onClick={() => setSim(true)}>{t('rvp.pol.simulate')}</button></div>
      {shown.length === 0 ? <Empty text={t('rvp.pol.none')} /> : <ul className="plain stack">{shown.map((p) => (
        <li key={p.id} className="card inner stack">
          <div className="row between wrap"><strong>{p.name} <span className="muted small" dir="ltr">{p.key} v{p.version}</span></strong><StatusBadge tone={tone(p.status)} icon={p.status === 'PUBLISHED' ? 'check' : p.status === 'DRAFT' ? 'half' : 'x'}>{t(`rvp.ps.${p.status}` as Key)}</StatusBadge></div>
          <span className="small">{describe(t, p.requirement)}</span>
          {!!(p.conditions as { riskLevels?: string[] }).riskLevels?.length && <span className="small">{t('rvp.pol.forRisk', { levels: (p.conditions as { riskLevels: string[] }).riskLevels.map((l) => t(`rvp.risk.${l}` as Key)).join(', ') })}</span>}
          <span className="muted small">{[p.allBranches ? t('rvp.pol.allBranches') : t('rvp.pol.thisBranch'), t('rvp.pol.priority', { n: p.priority }), t('rvp.pol.bookings', { n: p.bookings }), t('rvp.pol.by', { who: p.createdBy ?? '—', when: when(p.createdAt) }), !!p.editedBy?.length && t('rvp.pol.changedBy', { who: p.editedBy.join(', ') }), p.publishedBy && t('rvp.pol.publishedBy', { who: p.publishedBy, when: when(p.publishedAt) })].filter(Boolean).join(' · ')}</span>
          <div className="actions">
            {p.status === 'DRAFT' && can('revenue_protect.policy_publish') && !p.mine && <button className="primary" disabled={busy} onClick={() => void act(p, 'publish')}>{t('rvp.pol.publish')}</button>}
            {p.status === 'DRAFT' && p.mine && <span className="muted small">{t('rvp.pol.otherPublishes')}</span>}
            {p.status === 'DRAFT' && can('revenue_protect.manage') && <><button disabled={busy} onClick={() => setEdit({ from: p })}>{t('rvp.pol.edit')}</button><button disabled={busy} onClick={() => void act(p, 'discard')}>{t('rvp.pol.discard')}</button></>}
            {p.status === 'PUBLISHED' && can('revenue_protect.manage') && <button disabled={busy} onClick={() => setEdit({ from: { ...p, status: 'DRAFT', id: '' } })}>{t('rvp.pol.newVersion')}</button>}
            {p.status === 'PUBLISHED' && can('revenue_protect.policy_publish') && <button disabled={busy} onClick={() => void act(p, 'retire')}>{t('rvp.pol.retire')}</button>}
          </div>
        </li>))}</ul>}
      {edit && <PolicySheet base={base} from={edit.from} onDone={() => { setEdit(null); list.reload(); }} onClose={() => setEdit(null)} />}
      {sim && <SimulateSheet base={base} drafts={list.data.items.filter((p) => p.status === 'DRAFT')} onClose={() => setSim(false)} />}
    </section>
  );
}

function PolicySheet({ base, from, onDone, onClose }: { base: string; from?: Policy; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const c = (from?.conditions ?? {}) as { sources?: string[]; refundability?: string; minNights?: number; minRooms?: number; minValueMinor?: string; minLeadDays?: number; maxLeadDays?: number; guestClasses?: string[]; riskLevels?: string[] };
  const r = from?.requirement;
  const [key, setKey] = useState(from?.key ?? ''); const [name, setName] = useState(from?.name ?? ''); const [priority, setPriority] = useState(String(from?.priority ?? 0)); const [allBranches, setAll] = useState(from?.allBranches ?? false);
  const [sources, setSources] = useState<string[]>(c.sources ?? []); const [refund, setRefund] = useState(c.refundability ?? ''); const [minNights, setMinNights] = useState(c.minNights ? String(c.minNights) : '');
  const [minRooms, setMinRooms] = useState(c.minRooms ? String(c.minRooms) : ''); const [minValue, setMinValue] = useState(c.minValueMinor ? fromMinor(c.minValueMinor) : ''); const [classes, setClasses] = useState<string[]>(c.guestClasses ?? []);
  const [levels, setLevels] = useState<string[]>(c.riskLevels ?? []);
  const [minLead, setMinLead] = useState(c.minLeadDays !== undefined ? String(c.minLeadDays) : ''); const [maxLead, setMaxLead] = useState(c.maxLeadDays !== undefined ? String(c.maxLeadDays) : '');
  const [method, setMethod] = useState(r?.method ?? 'FIRST_NIGHT'); const [nights, setNights] = useState(String(r?.nights ?? 1)); const [pct, setPct] = useState(String((r?.percentBp ?? 5000) / 100)); const [amount, setAmount] = useState(r?.amountMinor ? fromMinor(r.amountMinor) : '');
  const [dueAt, setDueAt] = useState<'BOOKING' | 'FREE_CANCEL_END' | 'BEFORE_ARRIVAL'>(r?.due.at ?? 'BOOKING'); const [dueN, setDueN] = useState(String(r?.due.at === 'BEFORE_ARRIVAL' ? r.due.days : r?.due.at === 'BOOKING' ? r.due.withinHours : 24));
  const { busy, problem, run, setProblem } = useAction();
  const editing = !!from?.id;
  const toggle = (list: string[], set: (v: string[]) => void, v: string) => set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  const go = async () => {
    const amountMinor = method === 'FIXED' || method === 'PER_ROOM' ? toMinor(amount) : null;
    if ((method === 'FIXED' || method === 'PER_ROOM') && !amountMinor) { setProblem({ code: 'RVP_BAD_AMOUNT' }); return; }
    const conditions = { ...(sources.length ? { sources } : {}), ...(refund ? { refundability: refund } : {}), ...(minNights ? { minNights: num(minNights, 1) } : {}), ...(minRooms ? { minRooms: num(minRooms, 1) } : {}),
      ...(minValue && toMinor(minValue) ? { minValueMinor: toMinor(minValue)! } : {}), ...(minLead ? { minLeadDays: num(minLead, 0) } : {}), ...(maxLead ? { maxLeadDays: num(maxLead, 0) } : {}), ...(classes.length ? { guestClasses: classes } : {}), ...(levels.length ? { riskLevels: levels } : {}) };
    const requirement = { method, ...(method === 'NIGHTS' ? { nights: num(nights, 1) } : {}), ...(method === 'PERCENT' ? { percentBp: Math.round(num(pct, 50) * 100) } : {}), ...(amountMinor ? { amountMinor } : {}),
      due: dueAt === 'BOOKING' ? { at: 'BOOKING', withinHours: num(dueN, 24) } : dueAt === 'BEFORE_ARRIVAL' ? { at: 'BEFORE_ARRIVAL', days: num(dueN, 1) } : { at: 'FREE_CANCEL_END' } };
    const body = { name: name.trim(), priority: num(priority, 0), conditions, requirement };
    if (await run(() => (editing ? api('PUT', `${base}/${from!.id}`, body) : api('POST', base, { ...body, key: key.trim(), allBranches })))) onDone();
  };
  return (
    <Sheet title={t(editing ? 'rvp.pol.edit' : 'rvp.pol.new')} onClose={onClose} wide>
      <p className="muted small">{t('rvp.pol.formHelp')}</p>
      <div className="row wrap">
        <label>{t('rvp.pol.key')}<input value={key} disabled={!!from} onChange={(e) => setKey(e.target.value.toLowerCase())} dir="ltr" placeholder="full-prepay" /></label>
        <label>{t('rvp.pol.name')}<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label>{t('rvp.pol.priorityLabel')}<input type="number" min={-100} max={100} value={priority} onChange={(e) => setPriority(e.target.value)} /></label>
      </div>
      {!from && <label className="row"><input type="checkbox" checked={allBranches} onChange={(e) => setAll(e.target.checked)} />{t('rvp.pol.allBranches')}</label>}
      <fieldset><legend>{t('rvp.pol.when')}</legend>
        <div className="row wrap">{SOURCES.map((s) => <label key={s} className="row small"><input type="checkbox" checked={sources.includes(s)} onChange={() => toggle(sources, setSources, s)} />{t(`src.${s}` as Key)}</label>)}</div>
        <div className="row wrap">
          <label>{t('rvp.pol.refund')}<select value={refund} onChange={(e) => setRefund(e.target.value)}><option value="">{t('rvp.pol.any')}</option><option value="NON_REFUNDABLE">{t('rvp.ref.NON_REFUNDABLE')}</option><option value="FLEXIBLE">{t('rvp.ref.FLEXIBLE')}</option></select></label>
          <label>{t('rvp.pol.minNights')}<input type="number" min={1} value={minNights} onChange={(e) => setMinNights(e.target.value)} /></label>
          <label>{t('rvp.pol.minRooms')}<input type="number" min={1} value={minRooms} onChange={(e) => setMinRooms(e.target.value)} /></label>
          <label>{t('rvp.pol.minValue')}<input inputMode="decimal" value={minValue} onChange={(e) => setMinValue(e.target.value)} dir="ltr" /></label>
          <label>{t('rvp.pol.minLead')}<input type="number" min={0} value={minLead} onChange={(e) => setMinLead(e.target.value)} /></label>
          <label>{t('rvp.pol.maxLead')}<input type="number" min={0} value={maxLead} onChange={(e) => setMaxLead(e.target.value)} /></label>
        </div>
        <div className="row wrap">{CLASSES.map((k) => <label key={k} className="row small"><input type="checkbox" checked={classes.includes(k)} onChange={() => toggle(classes, setClasses, k)} />{t(`rvp.gc.${k}` as Key)}</label>)}</div>
        <div className="row wrap" role="group" aria-label={t('rvp.pol.riskLevels')}><span className="small">{t('rvp.pol.riskLevels')}</span>{RISK_LEVELS.map((k) => <label key={k} className="row small"><input type="checkbox" checked={levels.includes(k)} onChange={() => toggle(levels, setLevels, k)} />{t(`rvp.risk.${k}` as Key)}</label>)}</div>
        <p className="muted small">{t('rvp.pol.riskHelp')}</p>
        <p className="muted small">{t('rvp.pol.fairness')}</p>
      </fieldset>
      <fieldset><legend>{t('rvp.pol.ask')}</legend>
        <div className="row wrap">
          <label>{t('rvp.pol.method')}<select value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map((m) => <option key={m} value={m}>{t(`rvp.m.${m}` as Key)}</option>)}<option disabled>{t('rvp.m.CARD_GUARANTEE')}</option><option disabled>{t('rvp.m.CARD_PREAUTH')}</option></select></label>
          {method === 'NIGHTS' && <label>{t('rvp.pol.nights')}<input type="number" min={1} max={30} value={nights} onChange={(e) => setNights(e.target.value)} /></label>}
          {method === 'PERCENT' && <label>{t('rvp.pol.percent')}<input inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} dir="ltr" /></label>}
          {(method === 'FIXED' || method === 'PER_ROOM') && <label>{t('ar.amount')}<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} dir="ltr" /></label>}
          <label>{t('rvp.pol.due')}<select value={dueAt} onChange={(e) => setDueAt(e.target.value as typeof dueAt)}>{(['BOOKING', 'FREE_CANCEL_END', 'BEFORE_ARRIVAL'] as const).map((d) => <option key={d} value={d}>{t(`rvp.dueKind.${d}` as Key)}</option>)}</select></label>
          {dueAt !== 'FREE_CANCEL_END' && <label>{t(dueAt === 'BOOKING' ? 'rvp.pol.withinHours' : 'rvp.pol.daysBefore')}<input type="number" min={0} value={dueN} onChange={(e) => setDueN(e.target.value)} /></label>}
        </div>
        <p className="muted small">{t('rvp.pol.cardLocked')}</p>
      </fieldset>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || name.trim().length < 2 || (!from && !/^[a-z0-9-]{2,40}$/.test(key.trim()))} onClick={() => void go()}>{t('rvp.pol.saveDraft')}</button></div>
    </Sheet>
  );
}

interface SimResult { currency: string; stayTotal: string; terms: { basis: string; responsibility: string; requiredMinor: string; dueAt: string | null; requestFrom: string | null; explanation: Array<{ code: string; params?: Record<string, string | number> }>;
    risk?: { level: string; score: number; factors: Factor[] } };
  candidates: Array<{ id: string; key: string; version: number; name: string; matched: boolean; failed: string[]; winner: boolean; draft: boolean }>; conflict: Array<{ name: string }> }
function SimulateSheet({ base, drafts, onClose }: { base: string; drafts: Policy[]; onClose: () => void }) {
  const { t } = useT(); const { property } = useAuth(); const when = useWhen();
  const pb = `/v1/properties/${property!.id}`;
  const types = useLive<{ items: Array<{ id: string; name: string }> }>(`${pb}/room-types`, 300_000); const plans = useLive<{ items: Array<{ id: string; name: string }> }>(`${pb}/rate-plans`, 300_000);
  const today = property!.businessDate;
  const [roomTypeId, setType] = useState(''); const [ratePlanId, setPlan] = useState(''); const [arrival, setArrival] = useState(today); const [departure, setDeparture] = useState(today);
  const [source, setSource] = useState('PHONE'); const [rooms, setRooms] = useState('1'); const [draftId, setDraft] = useState(''); const [classes, setClasses] = useState<string[]>(['NEW']);
  const [res, setRes] = useState<SimResult | null>(null);
  const { busy, problem, run } = useAction();
  useEffect(() => { if (!roomTypeId && types.data?.items[0]) setType(types.data.items[0].id); if (!ratePlanId && plans.data?.items[0]) setPlan(plans.data.items[0].id); }, [types.data, plans.data, roomTypeId, ratePlanId]);
  const channel = source.startsWith('OTA_') ? 'OTA' : source === 'WALK_IN' ? 'WALKIN' : source === 'CORPORATE' ? 'CORPORATE' : source === 'TRAVEL_AGENT' ? 'AGENT' : source === 'PHONE' || source === 'WHATSAPP' ? 'PHONE' : 'DIRECT';
  const go = async () => { const r = await run(() => api<SimResult>('POST', `${base}/simulate`, { roomTypeId, ratePlanId, arrival, departure, source, channel, rooms: num(rooms, 1), guestClasses: classes.length ? classes : ['NEW'], ...(draftId ? { draftId } : {}) })); if (r) setRes(r); };
  return (
    <Sheet title={t('rvp.pol.simulate')} onClose={onClose} wide>
      <p className="muted small">{t('rvp.sim.help')}</p>
      <div className="row wrap">
        <label>{t('rvp.sim.roomType')}<select value={roomTypeId} onChange={(e) => setType(e.target.value)}>{types.data?.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <label>{t('rvp.sim.ratePlan')}<select value={ratePlanId} onChange={(e) => setPlan(e.target.value)}>{plans.data?.items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
        <label>{t('rvp.sim.arrival')}<input type="date" value={arrival} onChange={(e) => setArrival(e.target.value)} /></label>
        <label>{t('rvp.sim.departure')}<input type="date" value={departure} onChange={(e) => setDeparture(e.target.value)} /></label>
        <label>{t('rvp.sim.source')}<select value={source} onChange={(e) => setSource(e.target.value)}>{SOURCES.map((s) => <option key={s} value={s}>{t(`src.${s}` as Key)}</option>)}</select></label>
        <label>{t('rvp.sim.rooms')}<input type="number" min={1} max={10} value={rooms} onChange={(e) => setRooms(e.target.value)} /></label>
        {drafts.length > 0 && <label>{t('rvp.sim.draft')}<select value={draftId} onChange={(e) => setDraft(e.target.value)}><option value="">—</option>{drafts.map((d) => <option key={d.id} value={d.id}>{d.name} v{d.version}</option>)}</select></label>}
      </div>
      <div className="row wrap">{CLASSES.map((k) => <label key={k} className="row small"><input type="checkbox" checked={classes.includes(k)} onChange={() => setClasses(classes.includes(k) ? classes.filter((x) => x !== k) : [...classes, k])} />{t(`rvp.gc.${k}` as Key)}</label>)}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !roomTypeId || !ratePlanId || departure <= arrival} onClick={() => void go()}>{t('rvp.sim.run')}</button></div>
      {res && <div className="stack card inner">
        <strong>{t('rvp.sim.result', { amount: money({ amount: fromMinor(res.terms.requiredMinor), currency: res.currency }), total: money({ amount: fromMinor(res.stayTotal), currency: res.currency }) })}</strong>
        <span className="small">{t(`rvp.basis.${res.terms.basis}` as Key)} · {t(`rvp.resp.${res.terms.responsibility}` as Key)}{res.terms.dueAt ? ` · ${t('rvp.dueBy', { when: when(res.terms.dueAt) })}` : ''}</span>
        <ul className="small">{res.terms.explanation.map((e, k) => <li key={k}>{whyText(t, when, e)}</li>)}</ul>
        {res.terms.risk && <div className="stack" data-sim-risk={res.terms.risk.level}><div className="row wrap"><span className="small">{t('rvp.sim.risk')}</span><RiskBadge level={res.terms.risk.level} /></div>
          {res.terms.risk.factors.length > 0 && <Factors factors={res.terms.risk.factors} />}</div>}
        {res.candidates.length > 0 && <table className="rvp-table small"><tbody>{res.candidates.map((c) => <tr key={c.id}><td>{c.name}{c.draft ? ` (${t('rvp.ps.DRAFT')})` : ''}</td><td>{c.winner ? t('rvp.sim.applies') : c.matched ? t('rvp.sim.matchedLower') : t('rvp.sim.notMatched', { why: c.failed.map((f) => t(`rvp.cond.${f}` as Key)).join(', ') })}</td></tr>)}</tbody></table>}
      </div>}
    </Sheet>
  );
}

// ───────────── settings ─────────────
interface Step { key: string; action: string; afterMinutes?: number; beforeDeadlineMinutes?: number }
interface FollowUpS { active: boolean; autoEmail: boolean; minGapMinutes: number; highValueMinor: string; extendedStayNights: number; peak: Array<{ from: string; to: string; name?: string }>; workflows: Record<string, Step[]> }
interface RiskS { weights: Record<string, number>; thresholds: { medium: number; high: number; critical: number }; highValueMinor: string; extendedStayNights: number; soonHours: number; unansweredHours: number;
  historyDays: number; minSample: number; highRatePct: number }
interface Channel { source: string; collection: string; offPlatformRequests: string; cardReplacementHours: number; noShowReportHours: number; termsNote: string | null; termsCheckedBy: string | null; termsCheckedAt: string | null }
interface SettingsData { followUp: FollowUpS; risk: RiskS; noShow: { cutoffTime: string; graceMinutes: number }; defaults: { workflows: Record<string, Step[]> }; channels: Channel[]; plan: { tier: string | null; features: string[] } }
const SEGMENTS = ['SAME_DAY', 'NEXT_DAY', 'HIGH_RISK', 'HIGH_VALUE', 'MULTI_ROOM', 'EXTENDED_STAY', 'PEAK', 'CORPORATE', 'FUTURE'];
const OTAS = ['OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER'];

/** The branch's Revenue Protect settings: follow-up, no-show times, risk weights and each OTA's payment terms. */
export function Settings() {
  const { t } = useT(); const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}/revenue-protect`;
  const s = useLive<SettingsData>(`${base}/settings`, 300_000);
  if (!s.data) return <Waiting on={s} />;
  const may = can('revenue_protect.manage');
  return (
    <section className="stack">
      <h2>{t('rvp.set.title')}</h2>
      <p className="muted small">{t('rvp.set.plan', { tier: s.data.plan.tier ? t(`rvp.tier.${s.data.plan.tier}` as Key) : t('rvp.tier.ALL') })}</p>
      <FollowUpForm base={base} data={s.data} may={may} onSaved={s.reload} />
      <ChannelForms base={base} channels={s.data.channels} may={may} onSaved={s.reload} />
      <NoShowRiskForm base={base} data={s.data} may={may} onSaved={s.reload} />
      {s.data.plan.features.includes('RP_RISK') && <NoShowRates base={base} key={`${s.data.risk.historyDays}-${s.data.risk.minSample}-${s.data.risk.highRatePct}`} />}
    </section>
  );
}

function FollowUpForm({ base, data, may, onSaved }: { base: string; data: SettingsData; may: boolean; onSaved: () => void }) {
  const { t } = useT();
  const f = data.followUp;
  const [active, setActive] = useState(f.active); const [autoEmail, setAuto] = useState(f.autoEmail); const [gap, setGap] = useState(String(f.minGapMinutes)); const [high, setHigh] = useState(fromMinor(f.highValueMinor)); const [ext, setExt] = useState(String(f.extendedStayNights));
  const [flows, setFlows] = useState<Record<string, Step[]>>(f.workflows); const [seg, setSeg] = useState('FUTURE');
  const [peak, setPeak] = useState<Array<{ from: string; to: string; name?: string }>>(f.peak ?? []);
  const { busy, problem, run, setProblem } = useAction(); const [saved, setSaved] = useState(false);
  const steps = flows[seg]?.length ? flows[seg]! : data.defaults.workflows[seg] ?? [];
  const setSteps = (next: Step[]) => setFlows({ ...flows, [seg]: next });
  const go = async () => {
    const hv = toMinor(high); if (!hv) { setProblem({ code: 'RVP_BAD_AMOUNT' }); return; }
    if (await run(() => api('PUT', `${base}/settings`, { followUp: { active, autoEmail, minGapMinutes: num(gap, 60), highValueMinor: hv, extendedStayNights: num(ext, 7), peak: peak.filter((x) => x.from && x.to).map((x) => ({ from: x.from, to: x.to, ...(x.name?.trim() ? { name: x.name.trim() } : {}) })), workflows: Object.fromEntries(Object.entries(flows).filter(([, v]) => v.length)) } }))) { setSaved(true); onSaved(); }
  };
  return (
    <fieldset disabled={!may}><legend>{t('rvp.set.followUp')}</legend>
      <p className="muted small">{t('rvp.set.followUpHelp')}</p>
      <label className="row"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />{t('rvp.set.active')}</label>
      <label className="row"><input type="checkbox" checked={autoEmail} onChange={(e) => setAuto(e.target.checked)} />{t('rvp.set.autoEmail')}</label>
      <div className="row wrap">
        <label>{t('rvp.set.minGap')}<input type="number" min={15} max={1440} value={gap} onChange={(e) => setGap(e.target.value)} /></label>
        <label>{t('rvp.set.highValue')}<input inputMode="decimal" value={high} onChange={(e) => setHigh(e.target.value)} dir="ltr" /></label>
        <label>{t('rvp.set.extended')}<input type="number" min={2} max={60} value={ext} onChange={(e) => setExt(e.target.value)} /></label>
      </div>
      <h4>{t('rvp.set.peak')}</h4>
      <p className="muted small">{t('rvp.set.peakHelp')}</p>
      {peak.map((x, k) => (
        <div className="row wrap" key={k}>
          <label>{t('rvp.set.peakFrom')}<input type="date" value={x.from} onChange={(e) => setPeak(peak.map((y, j) => (j === k ? { ...y, from: e.target.value } : y)))} /></label>
          <label>{t('rvp.set.peakTo')}<input type="date" value={x.to} min={x.from} onChange={(e) => setPeak(peak.map((y, j) => (j === k ? { ...y, to: e.target.value } : y)))} /></label>
          <label>{t('rvp.set.peakName')}<input value={x.name ?? ''} maxLength={60} onChange={(e) => setPeak(peak.map((y, j) => (j === k ? { ...y, name: e.target.value } : y)))} /></label>
          <button onClick={() => setPeak(peak.filter((_, j) => j !== k))} aria-label={t('rvp.set.peakRemove')}>×</button>
        </div>))}
      {peak.length < 20 && <div className="actions"><button onClick={() => setPeak([...peak, { from: '', to: '' }])}>{t('rvp.set.peakAdd')}</button></div>}
      <label>{t('rvp.set.segment')}<select value={seg} onChange={(e) => setSeg(e.target.value)}>{SEGMENTS.map((x) => <option key={x} value={x}>{t(`rvp.seg.${x}` as Key)}{flows[x]?.length ? ' *' : ''}</option>)}</select></label>
      <table className="rvp-table small"><tbody>{steps.map((st, k) => (
        <tr key={`${st.key}-${k}`}>
          <td><select aria-label={t('rvp.set.stepWhat')} value={st.action} onChange={(e) => setSteps(steps.map((x, j) => (j === k ? { ...x, action: e.target.value } : x)))}>{['REMIND', 'CALL', 'ESCALATE', 'FINAL_REMINDER', 'DEADLINE_REVIEW'].map((a) => <option key={a} value={a}>{t(`rvp.act.${a}` as Key)}</option>)}</select></td>
          <td><select aria-label={t('rvp.set.stepWhen')} value={st.beforeDeadlineMinutes !== undefined ? 'before' : 'after'} onChange={(e) => setSteps(steps.map((x, j) => (j === k ? (e.target.value === 'before' ? { key: x.key, action: x.action, beforeDeadlineMinutes: x.afterMinutes ?? 60 } : { key: x.key, action: x.action, afterMinutes: x.beforeDeadlineMinutes ?? 60 }) : x)))}><option value="after">{t('rvp.set.after')}</option><option value="before">{t('rvp.set.before')}</option></select></td>
          <td><input type="number" min={0} value={st.beforeDeadlineMinutes ?? st.afterMinutes ?? 0} onChange={(e) => setSteps(steps.map((x, j) => (j === k ? (x.beforeDeadlineMinutes !== undefined ? { ...x, beforeDeadlineMinutes: num(e.target.value, 0) } : { ...x, afterMinutes: num(e.target.value, 0) }) : x)))} aria-label={t('rvp.set.minutes')} /></td>
          <td><button onClick={() => setSteps(steps.filter((_, j) => j !== k))} aria-label={t('rvp.set.removeStep')}>×</button></td>
        </tr>))}</tbody></table>
      <div className="actions">
        <button onClick={() => setSteps([...steps, { key: `step-${Date.now() % 100000}`, action: 'CALL', afterMinutes: 60 }])}>{t('rvp.set.addStep')}</button>
        {flows[seg]?.length ? <button onClick={() => setSteps([])}>{t('rvp.set.useDefault')}</button> : null}
      </div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {saved && <p className="small">{t('rvp.saved')}</p>}
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('common.save')}</button></div>
    </fieldset>
  );
}

function ChannelForms({ base, channels, may, onSaved }: { base: string; channels: Channel[]; may: boolean; onSaved: () => void }) {
  const { t } = useT(); const when = useWhen();
  return (
    <fieldset disabled={!may}><legend>{t('rvp.set.channels')}</legend>
      <p className="muted small">{t('rvp.set.channelsHelp')}</p>
      {OTAS.map((src) => { const c = channels.find((x) => x.source === src); return <ChannelRow key={`${src}-${c?.termsCheckedAt ?? ''}-${c?.collection ?? ''}`} base={base} source={src} c={c} when={when} onSaved={onSaved} />; })}
    </fieldset>
  );
}
function ChannelRow({ base, source, c, when, onSaved }: { base: string; source: string; c?: Channel; when: (iso: string | null) => string; onSaved: () => void }) {
  const { t } = useT();
  const [collection, setCollection] = useState(c?.collection ?? 'PROPERTY_COLLECTS'); const [off, setOff] = useState(c?.offPlatformRequests ?? 'UNCONFIRMED'); const [replace, setReplace] = useState(String(c?.cardReplacementHours ?? 24)); const [report, setReport] = useState(String(c?.noShowReportHours ?? 48)); const [note, setNote] = useState(c?.termsNote ?? '');
  const { busy, problem, run } = useAction();
  const go = async () => { if (await run(() => api('PUT', `${base}/channels/${source}`, { collection, offPlatformRequests: off, cardReplacementHours: num(replace, 24), noShowReportHours: num(report, 48), termsNote: note.trim() || null }))) onSaved(); };
  return (
    <div className="card inner stack">
      <strong>{t(`src.${source}` as Key)}{!c ? ` · ${t('rvp.set.notSet')}` : ''}</strong>
      <div className="row wrap">
        <label>{t('rvp.set.collection')}<select value={collection} onChange={(e) => setCollection(e.target.value)}>{['OTA_COLLECTS', 'PROPERTY_COLLECTS', 'VIRTUAL_CARD'].map((x) => <option key={x} value={x}>{t(`rvp.col.${x}` as Key)}</option>)}</select></label>
        <label>{t('rvp.set.offPlatform')}<select value={off} onChange={(e) => setOff(e.target.value)}>{['UNCONFIRMED', 'NOT_ALLOWED', 'ALLOWED'].map((x) => <option key={x} value={x}>{t(`rvp.off.${x}` as Key)}</option>)}</select></label>
        <label>{t('rvp.set.replaceHours')}<input type="number" min={1} max={168} value={replace} onChange={(e) => setReplace(e.target.value)} /></label>
        <label>{t('rvp.set.reportHours')}<input type="number" min={1} max={720} value={report} onChange={(e) => setReport(e.target.value)} /></label>
      </div>
      <label>{t('rvp.set.termsNote')}<input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('rvp.set.termsNoteHint')} /></label>
      {c?.termsCheckedBy && <span className="muted small">{t('rvp.set.checkedBy', { who: c.termsCheckedBy, when: when(c.termsCheckedAt) })}</span>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button disabled={busy || (off === 'ALLOWED' && note.trim().length < 3)} onClick={() => void go()}>{t('common.save')}</button></div>
    </div>
  );
}

function NoShowRiskForm({ base, data, may, onSaved }: { base: string; data: SettingsData; may: boolean; onSaved: () => void }) {
  const { t } = useT();
  const [cutoff, setCutoff] = useState(data.noShow.cutoffTime); const [grace, setGrace] = useState(String(data.noShow.graceMinutes));
  const r = data.risk;
  const [weights, setWeights] = useState<Record<string, number>>(r.weights); const [th, setTh] = useState(r.thresholds);
  const [days, setDays] = useState(String(r.historyDays)); const [sample, setSample] = useState(String(r.minSample)); const [pct, setPct] = useState(String(r.highRatePct));
  const { busy, problem, run, setProblem } = useAction(); const [saved, setSaved] = useState(false);
  const go = async () => {
    if (!(th.medium < th.high && th.high < th.critical)) { setProblem({ code: 'RVP_BAD_THRESHOLDS' }); return; }
    if (await run(() => api('PUT', `${base}/settings`, { noShow: { cutoffTime: cutoff, graceMinutes: num(grace, 60) }, risk: { ...r, weights, thresholds: th, historyDays: num(days, 365), minSample: num(sample, 20), highRatePct: num(pct, 15) } }))) { setSaved(true); onSaved(); }
  };
  return (
    <fieldset disabled={!may}><legend>{t('rvp.set.noShowRisk')}</legend>
      <div className="row wrap">
        <label>{t('rvp.set.cutoff')}<input type="time" value={cutoff} onChange={(e) => setCutoff(e.target.value)} /></label>
        <label>{t('rvp.set.grace')}<input type="number" min={0} max={720} value={grace} onChange={(e) => setGrace(e.target.value)} /></label>
      </div>
      <p className="muted small">{t('rvp.set.cutoffHelp')}</p>
      <p className="muted small">{t('rvp.set.riskHelp')}</p>
      <div className="row wrap">{(['medium', 'high', 'critical'] as const).map((k) => <label key={k}>{t(`rvp.risk.${k.toUpperCase()}` as Key)}<input type="number" min={1} max={500} value={th[k]} onChange={(e) => setTh({ ...th, [k]: num(e.target.value, th[k]) })} /></label>)}</div>
      <p className="muted small">{t('rvp.set.ratesHelp')}</p>
      <div className="row wrap">
        <label>{t('rvp.set.historyDays')}<input type="number" min={30} max={1095} value={days} onChange={(e) => setDays(e.target.value)} /></label>
        <label>{t('rvp.set.minSample')}<input type="number" min={5} max={1000} value={sample} onChange={(e) => setSample(e.target.value)} /></label>
        <label>{t('rvp.set.highRatePct')}<input type="number" min={1} max={100} value={pct} onChange={(e) => setPct(e.target.value)} /></label>
      </div>
      <table className="rvp-table small"><tbody>{Object.keys(weights).map((f) => <tr key={f}><td>{t(`rvp.rf.${f}` as Key)}</td><td><input type="number" min={-100} max={100} value={weights[f]} onChange={(e) => setWeights({ ...weights, [f]: num(e.target.value, 0) })} aria-label={t(`rvp.rf.${f}` as Key)} /></td></tr>)}</tbody></table>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {saved && <p className="small">{t('rvp.saved')}</p>}
      <div className="actions"><button className="primary" disabled={busy} onClick={() => void go()}>{t('common.save')}</button></div>
    </fieldset>
  );
}

interface RateLine { key: string; noShows: number; total: number; rate: number | null; counts: boolean }
interface Rates { from: string; to: string; historyDays: number; minSample: number; highRatePct: number; points: { source: number; leadTime: number }; overall: { noShows: number; total: number; rate: number | null }; bySource: RateLine[]; byLead: RateLine[] }
/**
 * How the branch's own bookings have ended, per source and lead time: the rates the risk score uses (D8, 31.04). A rate on fewer bookings than the sample the
 * settings ask for is shown but not used.
 */
function NoShowRates({ base }: { base: string }) {
  const { t, locale } = useT();
  const r = useLive<Rates>(`${base}/no-show-rates`, 600_000);
  if (!r.data) return <Waiting on={r} />;
  const d = r.data;
  const longDate = (x: string) => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${x}T00:00:00Z`));
  const pct = (x: RateLine) => (x.rate === null ? (x.total ? t('rvp.rates.few') : '—') : `${x.rate}%`);
  const table = (title: string, lines: RateLine[], name: (k: string) => string, points: number) => (
    <table className="rvp-table rvp-rates small"><thead><tr><th>{title}</th><th>{t('rvp.rates.bookings')}</th><th>{t('rvp.rates.noShows')}</th><th>{t('rvp.rates.rate')}</th><th><span className="sr-only">{t('rvp.rates.counted')}</span></th></tr></thead>
      <tbody>{lines.map((x) => <tr key={x.key} data-rate={x.key}><td>{name(x.key)}</td><td dir="ltr">{x.total}</td><td dir="ltr">{x.noShows}</td><td dir="ltr">{pct(x)}</td>
        <td>{x.counts ? <span className="badge warn">{t('rvp.rates.counts', { n: points })}</span> : ''}</td></tr>)}</tbody></table>
  );
  return (
    <fieldset data-no-show-rates><legend>{t('rvp.rates.title')}</legend>
      <p className="muted small">{t('rvp.rates.help', { from: longDate(d.from), to: longDate(d.to), n: d.minSample, pct: d.highRatePct })}</p>
      <p className="small">{d.overall.total ? t('rvp.rates.overall', { n: d.overall.noShows, of: d.overall.total, pct: d.overall.rate ?? 0 }) : t('rvp.rates.none')}</p>
      {d.bySource.length > 0 && table(t('rvp.rates.source'), d.bySource, (k) => t(`src.${k}` as Key), d.points.source)}
      {d.overall.total > 0 && table(t('rvp.rates.lead'), d.byLead, (k) => t(`rvp.band.${k}` as Key), d.points.leadTime)}
    </fieldset>
  );
}
