import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { SidePanel, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { money } from '../lib/format.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2 D9 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): the loyalty programme. One programme for the business, set up and switched on
 * here by someone over every branch; members are recognised at every branch, on their profile and their booking. While it is off, nothing of it shows
 * anywhere else. Slice 2: the rules members earn points by, what it takes to reach each tier, and the nightly run that does both. Slice 3: what a
 * point is worth on a bill, the rewards members spend points on, and points given back.
 */
interface Money { amount: string; currency: string }
interface Qualify { nights: number | null; stays: number | null; spend: Money | null }
interface Rule { id: string; name: string; nameUr: string | null; basis: 'STAY' | 'NIGHT' | 'SPEND'; points: number; perAmount: Money | null; spendOn: 'ROOM' | 'ALL' | null; propertyId: string | null; branch: string | null; active: boolean; version: number }
interface RunResult { stays: number; points: number; up: number; down: number }
interface Progress { months: number; from: string; stays: number; nights: number; spend: Money; next: { name: string; nameUr: string | null; reached: boolean; left: Qualify } | null; hold: { reached: boolean; until: string } | null }
interface Benefit { en: string; ur: string | null }
export interface Tier { id: string; code: string; name: string; nameUr: string | null; rank: number; benefits: Benefit[]; active: boolean; version: number; members?: number; qualify: Qualify | null }
interface Programme { name: string; nameUr: string | null; active: boolean; numberPrefix: string; guestPageJoin: boolean; terms: string | null; termsUr: string | null; version: number; updatedAt: string; updatedBy: string | null;
  qualifyMonths: number; earnFrom: string | null; lastRun: (RunResult & { at: string }) | null; currency: string; pointValue: Money | null }
interface Reward { id: string; name: string; nameUr: string | null; description: string | null; descriptionUr: string | null; points: number; propertyId: string | null; branch: string | null; active: boolean; version: number }
interface Setup { programme: Programme | null; tiers: Tier[]; members: { active: number; closed: number } }
export interface Member { id: string; guestId: string; memberNo: string; status: 'ACTIVE' | 'CLOSED'; tier: Tier; tierSince: string; points: number; joinedAt: string; joinedVia: 'DESK' | 'GUEST_PAGE'; joinedBranch: string; closedReason: string | null; version: number; progress: Progress | null; worth?: Money | null }
interface Card { programme: { name: string; nameUr: string | null; active: boolean } | null; member: Member | null }
interface Row { id: string; guestId: string; memberNo: string; guestName: string; phone: string | null; status: string; tier: { id: string; name: string; nameUr: string | null; rank: number }; points: number; joinedAt: string; joinedVia: string; branch: string }
interface History {
  member: Member;
  points: Array<{ id: string; at: string; kind: string; points: number; balance: number; note: string | null; branch: string | null; booking: { id: string; confirmationNo: string } | null; by: string | null; otherMember: string | null; rule: { name: string; nameUr: string | null } | null;
    reward?: { name: string; nameUr: string | null } | null; bill?: { folioNo: string; amount: Money } | null; branchId?: string | null; givesBack?: string | null; givenBack?: boolean }>;
  tiers: Array<{ id: string; at: string; source: string; reason: string | null; basis: { nights: number; stays: number; spend: Money; months: number } | null; from: { name: string; nameUr: string | null } | null; to: { name: string; nameUr: string | null }; by: string | null }>;
}

export const tierName = (x: { name: string; nameUr: string | null }, locale: Locale) => (locale === 'ur' && x.nameUr ? x.nameUr : x.name);
const benefitText = (b: Benefit, locale: Locale) => (locale === 'ur' && b.ur ? b.ur : b.en);
const num = (n: number, locale: Locale) => new Intl.NumberFormat(intlTag(locale)).format(n);
const day = (iso: string, locale: Locale) => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
/** "10 nights or 5 stays or PKR 100,000 spent": any one reaches the tier. `more` for what is still to go. */
function qualifyList(q: Qualify, t: ReturnType<typeof useT>['t'], locale: Locale, more = false): string {
  const one = (n: number, k1: Key, kn: Key) => (n === 1 ? t(k1) : t(kn, { n: num(n, locale) }));
  const parts = [q.nights !== null ? one(q.nights, more ? 'loy.qNmore1' : 'loy.qN1', more ? 'loy.qNmore' : 'loy.qN') : null, q.stays !== null ? one(q.stays, more ? 'loy.qSmore1' : 'loy.qS1', more ? 'loy.qSmore' : 'loy.qS') : null,
    q.spend ? t(more ? 'loy.qMmore' : 'loy.qM', { amount: money(q.spend) }) : null].filter((x): x is string => !!x);
  return parts.join(t('loy.or'));
}
/** Over every branch: the programme belongs to the business, so only such a grant may change it (the server decides; this only hides what would be refused). */
const useBusinessWide = (permission: string) => { const { me } = useAuth(); return !!me?.grants.some((g) => g.permission === permission && g.scopeType === 'TENANT'); };

/** Administration → Loyalty: the programme, its tiers and its members. */
export function LoyaltyAdmin() {
  const { t } = useT();
  const s = useLive<Setup>('/v1/loyalty', 120_000);
  const editable = useBusinessWide('loyalty.manage');
  const [open, setOpen] = useState<string | null>(null);
  if (!s.data) return <Waiting on={s} />;
  return (
    <section className="stack" data-loyalty-admin>
      <h2>{t('loy.nav')}</h2>
      <p className="muted small">{t('loy.intro')}</p>
      {!editable && <p className="muted small">{t('loy.readOnly')}</p>}
      <ProgrammeForm setup={s.data} editable={editable} onSaved={s.reload} />
      {s.data.programme && <Earning programme={s.data.programme} editable={editable} onChanged={s.reload} />}
      {s.data.programme && <Rewards editable={editable} />}
      {s.data.programme && <Tiers tiers={s.data.tiers} editable={editable} months={s.data.programme.qualifyMonths} onChanged={s.reload} />}
      {s.data.programme && <Members tiers={s.data.tiers} onOpen={setOpen} />}
      {open && <MemberPanel id={open} tiers={s.data.tiers} onClose={() => setOpen(null)} onChanged={s.reload} />}
    </section>
  );
}

function ProgrammeForm({ setup, editable, onSaved }: { setup: Setup; editable: boolean; onSaved: () => void }) {
  const { t, locale } = useT();
  const p = setup.programme;
  const init = () => ({ name: p?.name ?? '', nameUr: p?.nameUr ?? '', active: p?.active ?? false, numberPrefix: p?.numberPrefix ?? 'M', guestPageJoin: p?.guestPageJoin ?? false, terms: p?.terms ?? '', termsUr: p?.termsUr ?? '', qualifyMonths: p?.qualifyMonths ?? 12,
    pointValue: p?.pointValue ? p.pointValue.amount.replace(/\.00$/, '') : '' });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [p?.version]);                                                  // eslint-disable-line react-hooks/exhaustive-deps
  const a = useAction(); const [saved, setSaved] = useState(false);
  const save = async () => {
    setSaved(false);
    const out = await a.run(() => api('PUT', '/v1/loyalty', { name: f.name.trim(), nameUr: f.nameUr.trim() || null, active: f.active, numberPrefix: f.numberPrefix.trim(), guestPageJoin: f.guestPageJoin, terms: f.terms.trim() || null, termsUr: f.termsUr.trim() || null, qualifyMonths: f.qualifyMonths, pointValue: f.pointValue.trim() || null, ...(p ? { version: p.version } : {}) }));
    if (out) { setSaved(true); onSaved(); }
  };
  return (
    <fieldset className="card inner stack" data-programme>
      <legend>{t('loy.programme')}</legend>
      <p className="row wrap">{p?.active ? <StatusBadge tone="ok" icon="check">{t('loy.on')}</StatusBadge> : <StatusBadge tone="neutral" icon="ring">{t('loy.off')}</StatusBadge>}
        {p && <span className="muted small">{t('loy.counts', { active: setup.members.active, closed: setup.members.closed })}</span>}</p>
      {!p && <p className="muted small">{t('loy.startHelp')}</p>}
      <div className="grid2">
        <label>{t('loy.name')}<input value={f.name} maxLength={60} disabled={!editable} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>{t('loy.nameUr')} ({t('common.optional')})<input value={f.nameUr} maxLength={60} dir="rtl" lang="ur" disabled={!editable} onChange={(e) => setF({ ...f, nameUr: e.target.value })} /></label>
      </div>
      <label>{t('loy.prefix')}<input value={f.numberPrefix} maxLength={4} dir="ltr" size={6} disabled={!editable} aria-describedby="loy-prefix-help" onChange={(e) => setF({ ...f, numberPrefix: e.target.value.toUpperCase().replace(/[^A-Z]/g, '') })} /></label>
      <p className="muted small" id="loy-prefix-help">{t('loy.prefixHelp', { example: `${f.numberPrefix || 'M'}0000017` })}</p>
      <label className="row"><input type="checkbox" checked={f.guestPageJoin} disabled={!editable} onChange={(e) => setF({ ...f, guestPageJoin: e.target.checked })} />{t('loy.guestPageJoin')}</label>
      <label>{t('loy.terms')} ({t('common.optional')})<textarea value={f.terms} maxLength={2000} rows={3} disabled={!editable} onChange={(e) => setF({ ...f, terms: e.target.value })} /></label>
      <label>{t('loy.termsUr')} ({t('common.optional')})<textarea value={f.termsUr} maxLength={2000} rows={3} dir="rtl" lang="ur" disabled={!editable} onChange={(e) => setF({ ...f, termsUr: e.target.value })} /></label>
      <label>{t('loy.qualifyMonths')}<select value={f.qualifyMonths} disabled={!editable} aria-describedby="loy-months-help" onChange={(e) => setF({ ...f, qualifyMonths: Number(e.target.value) })}>
        {[3, 6, 12, 18, 24, 36].map((n) => <option key={n} value={n}>{t('loy.monthsN', { n })}</option>)}</select></label>
      <p className="muted small" id="loy-months-help">{t('loy.qualifyMonthsHelp')}</p>
      <label>{t('loy.pointValue', { currency: p?.currency ?? 'PKR' })} ({t('common.optional')})<input inputMode="decimal" dir="ltr" size={8} value={f.pointValue} disabled={!editable} aria-describedby="loy-value-help" onChange={(e) => setF({ ...f, pointValue: e.target.value.replace(/[^0-9.]/g, '') })} /></label>
      <p className="muted small" id="loy-value-help">{t('loy.pointValueHelp')}</p>
      <label className="row"><input type="checkbox" checked={f.active} disabled={!editable} onChange={(e) => setF({ ...f, active: e.target.checked })} /><strong>{t('loy.switch')}</strong></label>
      <p className="muted small">{t('loy.switchHelp')}</p>
      {p?.active && p.earnFrom && <p className="small" data-earn-from={p.earnFrom}>{t('loy.earnFrom', { date: day(p.earnFrom, locale) })}</p>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {saved && <p className="muted small" role="status">{t('loy.saved')}</p>}
      {editable && <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !f.numberPrefix || (!!f.pointValue.trim() && !(/^\d{1,4}(\.\d{1,2})?$/.test(f.pointValue.trim()) && Number(f.pointValue) >= 0.01))} onClick={() => void save()}>{p ? t('common.save') : t('loy.create')}</button></div>}
    </fieldset>
  );
}

const ruleName = (r: { name: string; nameUr: string | null }, locale: Locale) => (locale === 'ur' && r.nameUr ? r.nameUr : r.name);
function ruleText(r: Rule, t: ReturnType<typeof useT>['t'], locale: Locale) {
  const points = num(r.points, locale);
  if (r.basis === 'SPEND') return t(r.spendOn === 'ROOM' ? 'loy.rule.SPEND_ROOM' : 'loy.rule.SPEND_ALL', { points, amount: money(r.perAmount!) });
  return t(r.basis === 'STAY' ? 'loy.rule.STAY' : 'loy.rule.NIGHT', { points });
}
const runText = (r: RunResult, t: ReturnType<typeof useT>['t'], locale: Locale) => t('loy.runCounts', { stays: num(r.stays, locale), points: num(r.points, locale), up: num(r.up, locale), down: num(r.down, locale) });

/** How members earn points, and the nightly run that counts finished stays and moves members between tiers. */
function Earning({ programme, editable, onChanged }: { programme: Programme; editable: boolean; onChanged: () => void }) {
  const { t, locale } = useT();
  const { properties } = useAuth();
  const rules = useLive<{ currency: string; items: Rule[] }>('/v1/loyalty/rules', 120_000);
  const a = useAction(); const r = useAction();
  const blank = { name: '', nameUr: '', basis: 'NIGHT' as Rule['basis'], points: '', perAmount: '', spendOn: 'ROOM' as 'ROOM' | 'ALL', propertyId: '' };
  const [draft, setDraft] = useState<typeof blank | null>(null);
  const [ran, setRan] = useState<RunResult | null>(null);
  const add = async () => {
    if (!draft) return;
    const body = { name: draft.name.trim(), nameUr: draft.nameUr.trim() || null, basis: draft.basis, points: Number(draft.points), ...(draft.basis === 'SPEND' ? { perAmount: draft.perAmount.trim(), spendOn: draft.spendOn } : {}), propertyId: draft.propertyId || null };
    if (await a.run(() => api('POST', '/v1/loyalty/rules', body))) { setDraft(null); rules.reload(); }
  };
  const toggle = async (x: Rule) => { if (await a.run(() => api('PATCH', `/v1/loyalty/rules/${x.id}`, { active: !x.active, version: x.version }))) rules.reload(); };
  const runNow = async () => { setRan(null); const out = await r.run(() => api<RunResult>('POST', '/v1/loyalty/run', {})); if (out) { setRan(out); onChanged(); } };
  const pts = Number(draft?.points);
  const ok = !!draft && draft.name.trim().length >= 2 && Number.isInteger(pts) && pts >= 1 && pts <= 100000 && (draft.basis !== 'SPEND' || /^\d{1,9}(\.\d{1,2})?$/.test(draft.perAmount.trim()));
  return (
    <fieldset className="card inner stack" data-earning>
      <legend>{t('loy.earning')}</legend>
      <p className="muted small">{t('loy.earningHelp')}</p>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {!rules.data ? <Waiting on={rules} rows={2} /> : rules.data.items.length === 0 ? <p className="muted small">{t('loy.noRules')}</p> : (
        <ul className="plain stack">{rules.data.items.map((x) => (
          <li key={x.id} className={`row between wrap${x.active ? '' : ' struck'}`} data-rule={x.name}>
            <span><strong>{ruleName(x, locale)}</strong> · {ruleText(x, t, locale)} <span className="muted small">· {x.branch ?? t('loy.ruleAllBranches')}{x.active ? '' : ` · ${t('loy.ruleOff')}`}</span></span>
            {editable && <button className="small" disabled={a.busy} aria-label={`${x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}: ${ruleName(x, locale)}`} onClick={() => void toggle(x)}>{x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}</button>}
          </li>))}</ul>)}
      {editable && (draft ? (
        <div className="card inner stack" role="group" aria-label={t('loy.ruleAdd')}>
          <div className="grid2">
            <label>{t('loy.ruleName')}<input value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label>{t('loy.ruleNameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          </div>
          <div className="grid2">
            <label>{t('loy.rulePoints')}<input inputMode="numeric" dir="ltr" value={draft.points} onChange={(e) => setDraft({ ...draft, points: e.target.value.replace(/\D/g, '') })} /></label>
            <label>{t('loy.ruleBasis')}<select value={draft.basis} onChange={(e) => setDraft({ ...draft, basis: e.target.value as Rule['basis'] })}>
              {(['STAY', 'NIGHT', 'SPEND'] as const).map((b) => <option key={b} value={b}>{t(`loy.basis.${b}`)}</option>)}</select></label>
          </div>
          {draft.basis === 'SPEND' && (<>
            <div className="grid2">
              <label>{t('loy.rulePer', { currency: rules.data?.currency ?? programme.currency })}<input inputMode="decimal" dir="ltr" value={draft.perAmount} onChange={(e) => setDraft({ ...draft, perAmount: e.target.value.replace(/[^0-9.]/g, '') })} /></label>
              <label>{t('loy.ruleOn')}<select value={draft.spendOn} onChange={(e) => setDraft({ ...draft, spendOn: e.target.value as 'ROOM' | 'ALL' })}>
                <option value="ROOM">{t('loy.on.ROOM')}</option><option value="ALL">{t('loy.on.ALL')}</option></select></label>
            </div>
            <p className="muted small">{t('loy.ruleSpendHelp')}</p>
          </>)}
          <label>{t('loy.ruleBranch')}<select value={draft.propertyId} onChange={(e) => setDraft({ ...draft, propertyId: e.target.value })}>
            <option value="">{t('loy.ruleAllBranches')}</option>{properties.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
          <div className="actions"><button onClick={() => setDraft(null)}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || !ok} onClick={() => void add()}>{t('loy.ruleAdd')}</button></div>
        </div>
      ) : <div><button onClick={() => setDraft(blank)}>{t('loy.ruleAdd')}</button></div>)}
      <h4>{t('loy.nightly')}</h4>
      <p className="small" data-last-run>{programme.lastRun ? `${t('loy.lastRun', { date: day(programme.lastRun.at, locale) })} ${runText(programme.lastRun, t, locale)}` : t('loy.neverRun')}</p>
      <ErrorLine code={r.problem?.code} detail={r.problem?.detail} />
      {ran && <p className="small" role="status" data-run-done>{t('loy.runDone')} {runText(ran, t, locale)}</p>}
      {editable && programme.active && <div><button disabled={r.busy} onClick={() => void runNow()}>{t('loy.runNow')}</button></div>}
    </fieldset>
  );
}

const rewardName = (r: { name: string; nameUr: string | null }, locale: Locale) => (locale === 'ur' && r.nameUr ? r.nameUr : r.name);
const costText = (n: number, t: ReturnType<typeof useT>['t'], locale: Locale) => (n === 1 ? t('loy.rewardCost1') : t('loy.rewardCost', { n: num(n, locale) }));

/** The catalogue of rewards members spend points on, handed over at the desk: for every branch, or one. */
function Rewards({ editable }: { editable: boolean }) {
  const { t, locale } = useT();
  const { properties } = useAuth();
  const list = useLive<{ items: Reward[] }>('/v1/loyalty/rewards', 120_000);
  const a = useAction();
  const blank = { name: '', nameUr: '', description: '', descriptionUr: '', points: '', propertyId: '' };
  const [draft, setDraft] = useState<typeof blank | null>(null);
  const pts = Number(draft?.points);
  const ok = !!draft && draft.name.trim().length >= 2 && Number.isInteger(pts) && pts >= 1 && pts <= 10_000_000;
  const add = async () => {
    if (!draft) return;
    const body = { name: draft.name.trim(), nameUr: draft.nameUr.trim() || null, description: draft.description.trim() || null, descriptionUr: draft.descriptionUr.trim() || null, points: pts, propertyId: draft.propertyId || null };
    if (await a.run(() => api('POST', '/v1/loyalty/rewards', body))) { setDraft(null); list.reload(); }
  };
  const toggle = async (x: Reward) => { if (await a.run(() => api('PATCH', `/v1/loyalty/rewards/${x.id}`, { active: !x.active, version: x.version }))) list.reload(); };
  return (
    <fieldset className="card inner stack" data-rewards>
      <legend>{t('loy.rewards')}</legend>
      <p className="muted small">{t('loy.rewardsHelp')}</p>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {!list.data ? <Waiting on={list} rows={2} /> : list.data.items.length === 0 ? <p className="muted small">{t('loy.noRewards')}</p> : (
        <ul className="plain stack">{list.data.items.map((x) => (
          <li key={x.id} className={`row between wrap${x.active ? '' : ' struck'}`} data-reward={x.name}>
            <span><strong>{rewardName(x, locale)}</strong> · {costText(x.points, t, locale)} <span className="muted small">· {x.branch ?? t('loy.ruleAllBranches')}{x.active ? '' : ` · ${t('loy.ruleOff')}`}</span>
              {x.description && <span className="muted small"><br />{locale === 'ur' && x.descriptionUr ? x.descriptionUr : x.description}</span>}</span>
            {editable && <button className="small" disabled={a.busy} aria-label={`${x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}: ${rewardName(x, locale)}`} onClick={() => void toggle(x)}>{x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}</button>}
          </li>))}</ul>)}
      {editable && (draft ? (
        <div className="card inner stack" role="group" aria-label={t('loy.rewardAdd')}>
          <div className="grid2">
            <label>{t('loy.rewardName')}<input value={draft.name} maxLength={60} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label>{t('loy.rewardNameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          </div>
          <div className="grid2">
            <label>{t('loy.rewardDesc')} ({t('common.optional')})<input value={draft.description} maxLength={300} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></label>
            <label>{t('loy.rewardDescUr')} ({t('common.optional')})<input value={draft.descriptionUr} maxLength={300} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, descriptionUr: e.target.value })} /></label>
          </div>
          <div className="grid2">
            <label>{t('loy.rewardPoints')}<input inputMode="numeric" dir="ltr" value={draft.points} onChange={(e) => setDraft({ ...draft, points: e.target.value.replace(/\D/g, '') })} /></label>
            <label>{t('loy.ruleBranch')}<select value={draft.propertyId} onChange={(e) => setDraft({ ...draft, propertyId: e.target.value })}>
              <option value="">{t('loy.ruleAllBranches')}</option>{properties.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
          </div>
          <div className="actions"><button onClick={() => setDraft(null)}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || !ok} onClick={() => void add()}>{t('loy.rewardAdd')}</button></div>
        </div>
      ) : <div><button onClick={() => setDraft(blank)}>{t('loy.rewardAdd')}</button></div>)}
    </fieldset>
  );
}

/** At the desk: a member spends points on a reward offered at this branch. */
function GiveReward({ memberId, points, onDone }: { memberId: string; points: number; onDone: () => void }) {
  const { t, locale } = useT();
  const { property } = useAuth();
  const list = useLive<{ items: Reward[] }>('/v1/loyalty/rewards', 120_000);
  const a = useAction();
  const [rewardId, setRewardId] = useState(''); const [note, setNote] = useState(''); const [given, setGiven] = useState(false);
  const here = (list.data?.items ?? []).filter((x) => x.active && (!x.propertyId || x.propertyId === property?.id));
  const pick = here.find((x) => x.id === rewardId);
  const give = async () => {
    setGiven(false);
    if (property && await a.run(() => api('POST', `/v1/properties/${property.id}/loyalty/members/${memberId}/rewards`, { rewardId, ...(note.trim() ? { note: note.trim() } : {}) }))) { setRewardId(''); setNote(''); setGiven(true); onDone(); }
  };
  if (!list.data) return null;
  return (
    <fieldset className="card inner stack" data-give-reward><legend>{t('loy.give')}</legend>
      {here.length === 0 ? <p className="muted small">{t('loy.giveNone')}</p> : (<>
        <label>{t('loy.reward')}<select value={rewardId} onChange={(e) => { setRewardId(e.target.value); setGiven(false); }}><option value="">—</option>
          {here.map((x) => <option key={x.id} value={x.id} disabled={x.points > points}>{rewardName(x, locale)} · {costText(x.points, t, locale)}</option>)}</select></label>
        <label>{t('common.note')} ({t('common.optional')})<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <p className="muted small">{t('loy.giveHelp')}</p>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {given && <p className="muted small" role="status">{t('loy.given')}</p>}
        <div className="actions"><button className="primary" disabled={a.busy || !pick || pick.points > points} onClick={() => void give()}>{t('loy.giveSave')}</button></div>
      </>)}
    </fieldset>
  );
}

function BenefitsEditor({ value, onChange, disabled, label }: { value: Benefit[]; onChange: (b: Benefit[]) => void; disabled: boolean; label: string }) {
  const { t } = useT();
  return (
    <div className="stack" role="group" aria-label={label}>
      {value.map((b, i) => (
        <div key={i} className="row wrap">
          <input aria-label={t('loy.benefitEn', { n: i + 1 })} value={b.en} maxLength={120} disabled={disabled} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, en: e.target.value } : x)))} />
          <input aria-label={t('loy.benefitUr', { n: i + 1 })} value={b.ur ?? ''} maxLength={120} dir="rtl" lang="ur" disabled={disabled} onChange={(e) => onChange(value.map((x, j) => (j === i ? { ...x, ur: e.target.value } : x)))} />
          {!disabled && <button className="small" aria-label={t('loy.benefitRemove', { n: i + 1 })} onClick={() => onChange(value.filter((_, j) => j !== i))}>×</button>}
        </div>))}
      {!disabled && value.length < 8 && <div><button className="small" onClick={() => onChange([...value, { en: '', ur: null }])}>{t('loy.benefitAdd')}</button></div>}
    </div>
  );
}

const cleanBenefits = (b: Benefit[]) => b.map((x) => ({ en: x.en.trim(), ur: x.ur?.trim() || null })).filter((x) => x.en.length >= 2);
type Q = { nights: string; stays: string; spend: string };
const qOf = (q: Qualify | null): Q => ({ nights: q?.nights != null ? String(q.nights) : '', stays: q?.stays != null ? String(q.stays) : '', spend: q?.spend ? q.spend.amount.replace(/\.00$/, '') : '' });
const qBody = (q: Q) => ({ nights: q.nights ? Number(q.nights) : null, stays: q.stays ? Number(q.stays) : null, spend: q.spend.trim() || null });
const qOk = (q: Q) => (!q.nights || (Number(q.nights) >= 1 && Number(q.nights) <= 366)) && (!q.stays || (Number(q.stays) >= 1 && Number(q.stays) <= 366)) && (!q.spend || /^\d{1,9}(\.\d{1,2})?$/.test(q.spend.trim()));

/** What it takes to reach a tier: any one of nights, stays or spend over the look-back. Empty: given by hand only. */
function QualifyEditor({ value, onChange, label }: { value: Q; onChange: (q: Q) => void; label: string }) {
  const { t } = useT();
  const digits = (x: string) => x.replace(/\D/g, '').slice(0, 3);
  return (
    <div className="stack" role="group" aria-label={label}>
      <span className="small">{t('loy.qualify')}</span>
      <div className="row wrap">
        <label>{t('loy.qNights')}<input inputMode="numeric" dir="ltr" size={5} value={value.nights} onChange={(e) => onChange({ ...value, nights: digits(e.target.value) })} /></label>
        <label>{t('loy.qStays')}<input inputMode="numeric" dir="ltr" size={5} value={value.stays} onChange={(e) => onChange({ ...value, stays: digits(e.target.value) })} /></label>
        <label>{t('loy.qSpend')}<input inputMode="decimal" dir="ltr" size={10} value={value.spend} onChange={(e) => onChange({ ...value, spend: e.target.value.replace(/[^0-9.]/g, '') })} /></label>
      </div>
      <p className="muted small">{t('loy.qualifyHelp')}</p>
    </div>
  );
}

function Tiers({ tiers, editable, months, onChanged }: { tiers: Tier[]; editable: boolean; months: number; onChanged: () => void }) {
  const { t, locale } = useT();
  const a = useAction();
  type E = { name: string; nameUr: string; rank: number; benefits: Benefit[]; q: Q };
  const [edits, setEdits] = useState<Record<string, E>>({});
  const [draft, setDraft] = useState<E | null>(null);
  const val = (x: Tier): E => edits[x.id] ?? { name: x.name, nameUr: x.nameUr ?? '', rank: x.rank, benefits: x.benefits, q: qOf(x.qualify) };
  const reach = (x: Tier) => (x.rank === 1 ? t('loy.entryTier') : x.qualify ? t('loy.qualifyText', { list: qualifyList(x.qualify, t, locale), months: num(months, locale) }) : t('loy.byHand'));
  const patch = async (x: Tier, body: Record<string, unknown>) => {
    if (await a.run(() => api('PATCH', `/v1/loyalty/tiers/${x.id}`, { ...body, version: x.version }))) { setEdits((e) => { const { [x.id]: _, ...rest } = e; return rest; }); onChanged(); }
  };
  const used = new Set(tiers.filter((x) => x.active).map((x) => x.rank));
  const add = async () => {
    if (!draft) return;
    if (await a.run(() => api('POST', '/v1/loyalty/tiers', { name: draft.name.trim(), nameUr: draft.nameUr.trim() || null, rank: draft.rank, benefits: cleanBenefits(draft.benefits), ...(draft.rank > 1 ? { qualify: qBody(draft.q) } : {}) }))) { setDraft(null); onChanged(); }
  };
  return (
    <fieldset className="card inner stack" data-tiers>
      <legend>{t('loy.tiers')}</legend>
      <p className="muted small">{t('loy.tiersHelp')}</p>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <ul className="plain stack">{tiers.map((x) => {
        const v = val(x); const dirty = !!edits[x.id];
        return (
          <li key={x.id} className={`card inner stack${x.active ? '' : ' struck'}`} data-tier={x.code}>
            <div className="row between wrap"><strong>{tierName(x, locale)}</strong><span className="muted small">{t('loy.rankN', { n: x.rank })} · {t('loy.membersN', { n: x.members ?? 0 })}{x.active ? '' : ` · ${t('loy.tierOff')}`}</span></div>
            <p className="small" data-reach>{reach(x)}</p>
            {editable ? (<>
              <div className="grid2">
                <label>{t('loy.tierName')}<input value={v.name} maxLength={40} onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, name: e.target.value } })} /></label>
                <label>{t('loy.tierNameUr')}<input value={v.nameUr} maxLength={40} dir="rtl" lang="ur" onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, nameUr: e.target.value } })} /></label>
              </div>
              <label>{t('loy.rank')}<select value={v.rank} onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, rank: Number(e.target.value) } })}>{Array.from({ length: 9 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
              {v.rank > 1 && <QualifyEditor label={t('loy.qualifyOf', { tier: tierName(x, locale) })} value={v.q} onChange={(q) => setEdits({ ...edits, [x.id]: { ...v, q } })} />}
              <BenefitsEditor label={t('loy.benefitsOf', { tier: tierName(x, locale) })} value={v.benefits} disabled={false} onChange={(b) => setEdits({ ...edits, [x.id]: { ...v, benefits: b } })} />
              <div className="actions">
                <button disabled={a.busy} onClick={() => void patch(x, { active: !x.active })}>{x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}</button>
                {dirty && <button className="primary" disabled={a.busy || v.name.trim().length < 2 || !qOk(v.q)} onClick={() => void patch(x, { name: v.name.trim(), nameUr: v.nameUr.trim() || null, rank: v.rank, benefits: cleanBenefits(v.benefits), ...(v.rank > 1 ? { qualify: qBody(v.q) } : {}) })}>{t('common.save')}</button>}
              </div>
            </>) : (x.benefits.length ? <ul className="small">{x.benefits.map((b, i) => <li key={i}>{benefitText(b, locale)}</li>)}</ul> : <p className="muted small">{t('loy.noBenefits')}</p>)}
          </li>);
      })}</ul>
      {editable && (draft ? (
        <div className="card inner stack" role="group" aria-label={t('loy.tierAdd')}>
          <div className="grid2">
            <label>{t('loy.tierName')}<input value={draft.name} maxLength={40} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
            <label>{t('loy.tierNameUr')} ({t('common.optional')})<input value={draft.nameUr} maxLength={40} dir="rtl" lang="ur" onChange={(e) => setDraft({ ...draft, nameUr: e.target.value })} /></label>
          </div>
          <label>{t('loy.rank')}<select value={draft.rank} onChange={(e) => setDraft({ ...draft, rank: Number(e.target.value) })}>{Array.from({ length: 9 }, (_, i) => i + 1).map((n) => <option key={n} value={n} disabled={used.has(n)}>{n}</option>)}</select></label>
          {draft.rank > 1 && <QualifyEditor label={t('loy.qualify')} value={draft.q} onChange={(q) => setDraft({ ...draft, q })} />}
          <BenefitsEditor label={t('loy.benefits')} value={draft.benefits} disabled={false} onChange={(b) => setDraft({ ...draft, benefits: b })} />
          <div className="actions"><button onClick={() => setDraft(null)}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || draft.name.trim().length < 2 || !qOk(draft.q)} onClick={() => void add()}>{t('loy.tierAdd')}</button></div>
        </div>
      ) : <div><button onClick={() => setDraft({ name: '', nameUr: '', rank: Array.from({ length: 9 }, (_, i) => i + 1).find((n) => !used.has(n)) ?? 9, benefits: [], q: { nights: '', stays: '', spend: '' } })}>{t('loy.tierAdd')}</button></div>)}
    </fieldset>
  );
}

function Members({ tiers, onOpen }: { tiers: Tier[]; onOpen: (id: string) => void }) {
  const { t, locale } = useT();
  const [q, setQ] = useState(''); const [tier, setTier] = useState(''); const [shown, setShown] = useState('');
  useEffect(() => { const h = window.setTimeout(() => setShown(q.trim()), 350); return () => window.clearTimeout(h); }, [q]);
  const list = useLive<{ items: Row[] }>(`/v1/loyalty/members?${new URLSearchParams({ ...(shown ? { q: shown } : {}), ...(tier ? { tierId: tier } : {}) })}`, 60_000);
  return (
    <fieldset className="card inner stack" data-members>
      <legend>{t('loy.members')}</legend>
      <div className="row wrap">
        <label>{t('loy.search')}<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('loy.searchPh')} /></label>
        <label>{t('loy.tier')}<select value={tier} onChange={(e) => setTier(e.target.value)}><option value="">{t('loy.allTiers')}</option>{tiers.filter((x) => x.active).map((x) => <option key={x.id} value={x.id}>{tierName(x, locale)}</option>)}</select></label>
      </div>
      {!list.data ? <Waiting on={list} rows={3} /> : list.data.items.length === 0 ? <p className="muted small">{t('loy.noMembers')}</p> : (
        <div className="table-scroll"><table className="rvp-table small">
          <thead><tr><th>{t('loy.number')}</th><th>{t('loy.guest')}</th><th>{t('loy.tier')}</th><th>{t('loy.points')}</th><th>{t('loy.joined')}</th><th><span className="sr-only">{t('loy.open')}</span></th></tr></thead>
          <tbody>{list.data.items.map((r) => (
            <tr key={r.id} data-member={r.memberNo} className={r.status === 'CLOSED' ? 'struck' : ''}>
              <td dir="ltr">{r.memberNo}</td><td>{r.guestName}</td><td>{tierName(r.tier, locale)}</td><td>{num(r.points, locale)}</td>
              <td>{day(r.joinedAt, locale)} · {r.branch}</td>
              <td><button className="small" aria-label={t('loy.openOf', { who: r.guestName })} onClick={() => onOpen(r.id)}>{t('loy.open')}</button></td>
            </tr>))}</tbody>
        </table></div>)}
    </fieldset>
  );
}

const KIND: Record<string, Key> = { EARN: 'loy.kind.EARN', REDEEM: 'loy.kind.REDEEM', ADJUST: 'loy.kind.ADJUST', MERGE: 'loy.kind.MERGE', REVERSAL: 'loy.kind.REVERSAL', EXPIRE: 'loy.kind.EXPIRE' };

/** A member's points history, newest first with the balance after each line, and the changes of their tier. */
export function MemberHistory({ id, data, onChanged }: { id: string; data?: History; onChanged?: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const h = useLive<History>(data ? null : `/v1/loyalty/members/${id}`, 60_000);
  const a = useAction(); const withStepUp = useStepUp();
  const [giving, setGiving] = useState<string | null>(null); const [reason, setReason] = useState('');
  const d = data ?? h.data;
  if (!d) return <Waiting on={h} rows={2} />;
  // points spent at this branch go back with the right to cancel payments, once and with a reason; on a bill, only while it is open
  const canBack = (x: History['points'][number]) => x.kind === 'REDEEM' && !x.givenBack && !!property && x.branchId === property.id && can('payment.void');
  const giveBack = async (lineId: string) => {
    if (property && await a.run(() => withStepUp(() => api('POST', `/v1/properties/${property.id}/loyalty/points/${lineId}/give-back`, { reason: reason.trim() })))) { setGiving(null); setReason(''); h.reload(); onChanged?.(); }
  };
  return (
    <div className="stack" data-history>
      <h4>{t('loy.pointsHistory')}</h4>
      {d.points.length === 0 ? <p className="muted small">{t('loy.noPoints')}</p> : (
        <ul className="plain small" aria-label={t('loy.pointsHistory')}>{d.points.map((x) => (
          <li key={x.id} data-points-line={x.kind}>
            <strong dir="ltr">{x.points > 0 ? '+' : '−'}{num(Math.abs(x.points), locale)}</strong> {t(KIND[x.kind] ?? 'loy.kind.ADJUST')}
            <span className="muted"> · {t('loy.balanceAfter', { n: num(x.balance, locale) })} · {day(x.at, locale)}{x.branch ? ` · ${x.branch}` : ''}{x.by ? ` · ${x.by}` : ''}</span>
            {x.givenBack && <span className="muted"> · {t('loy.givenBack')}</span>}
            {(x.note || x.booking || x.rule || x.reward || x.bill) && <div className="muted">{[x.rule ? ruleName(x.rule, locale) : null, x.reward ? rewardName(x.reward, locale) : null, x.bill ? t('loy.billLine', { folio: x.bill.folioNo, amount: money(x.bill.amount) }) : null, x.note, x.booking ? x.booking.confirmationNo : null].filter(Boolean).join(' · ')}</div>}
            {canBack(x) && (giving === x.id ? (
              <div className="row wrap">
                <label>{t('loy.giveBackReason')}<input value={reason} maxLength={300} autoFocus onChange={(e) => setReason(e.target.value)} /></label>
                <button className="small" disabled={a.busy || reason.trim().length < 3} onClick={() => void giveBack(x.id)}>{t('loy.giveBack')}</button>
                <button className="small" onClick={() => { setGiving(null); setReason(''); }}>{t('common.cancel')}</button>
              </div>
            ) : <div><button className="small" aria-label={t('loy.giveBackOf', { n: num(Math.abs(x.points), locale) })} onClick={() => { setGiving(x.id); setReason(''); }}>{t('loy.giveBack')}</button></div>)}
          </li>))}</ul>)}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <h4>{t('loy.tierHistory')}</h4>
      <ul className="plain small">{d.tiers.map((c) => (
        <li key={c.id}>{c.from ? t('loy.tierMoved', { from: tierName(c.from, locale), to: tierName(c.to, locale) }) : t('loy.tierJoined', { to: tierName(c.to, locale) })}
          <span className="muted"> · {t(`loy.src.${c.source}` as Key)} · {day(c.at, locale)}{c.by ? ` · ${c.by}` : ''}{c.reason ? ` · ${c.reason}` : ''}</span>
          {c.basis && <div className="muted" data-basis>{t('loy.basisLine', { stays: num(c.basis.stays, locale), nights: num(c.basis.nights, locale), spend: money(c.basis.spend), months: num(c.basis.months, locale) })}</div>}</li>))}</ul>
    </div>
  );
}

/** One member, opened from the list: their card and history, and what a manager may do. */
function MemberPanel({ id, tiers, onClose, onChanged }: { id: string; tiers: Tier[]; onClose: () => void; onChanged: () => void }) {
  const { t, locale } = useT();
  const h = useLive<History>(`/v1/loyalty/members/${id}`, 60_000);
  const canAdjust = useBusinessWide('loyalty.adjust'); const canManage = useBusinessWide('loyalty.manage');
  const { can } = useAuth();
  const a = useAction(); const withStepUp = useStepUp();
  const [pts, setPts] = useState({ points: '', note: '' });
  const [chg, setChg] = useState({ tierId: '', reason: '' });
  const m = h.data?.member;
  const done = () => { h.reload(); onChanged(); };
  const adjust = async () => { if (await a.run(() => withStepUp(() => api('POST', `/v1/loyalty/members/${id}/points`, { points: Number(pts.points), note: pts.note.trim() })))) { setPts({ points: '', note: '' }); done(); } };
  const change = async (body: Record<string, unknown>) => { if (m && await a.run(() => api('PATCH', `/v1/loyalty/members/${id}`, { ...body, reason: chg.reason.trim(), version: m.version }))) { setChg({ tierId: '', reason: '' }); done(); } };
  const n = Number(pts.points);
  return (
    <SidePanel title={m ? `${m.memberNo}` : t('common.loading')} onClose={onClose}>
      {!m || !h.data ? <Waiting on={h} rows={4} /> : (<div className="stack" data-member-panel>
        <MemberCard m={m} />
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {m.status === 'ACTIVE' && can('payment.take') && <GiveReward memberId={m.id} points={m.points} onDone={done} />}
        {canAdjust && m.status === 'ACTIVE' && (
          <fieldset className="card inner stack"><legend>{t('loy.adjust')}</legend>
            <label>{t('loy.adjustPoints')}<input inputMode="numeric" dir="ltr" value={pts.points} onChange={(e) => setPts({ ...pts, points: e.target.value.replace(/[^0-9-]/g, '') })} /></label>
            <label>{t('loy.reason')}<input value={pts.note} maxLength={300} onChange={(e) => setPts({ ...pts, note: e.target.value })} /></label>
            <p className="muted small">{t('loy.adjustHelp')}</p>
            <div className="actions"><button className="primary" disabled={a.busy || !Number.isInteger(n) || n === 0 || pts.note.trim().length < 3} onClick={() => void adjust()}>{t('loy.adjustSave')}</button></div>
          </fieldset>)}
        {canManage && (
          <fieldset className="card inner stack"><legend>{t('loy.manageMember')}</legend>
            <label>{t('loy.reason')}<input value={chg.reason} maxLength={300} onChange={(e) => setChg({ ...chg, reason: e.target.value })} /></label>
            {m.status === 'ACTIVE' && <label>{t('loy.moveTo')}<select value={chg.tierId} onChange={(e) => setChg({ ...chg, tierId: e.target.value })}><option value="">—</option>{tiers.filter((x) => x.active && x.id !== m.tier.id).map((x) => <option key={x.id} value={x.id}>{tierName(x, locale)}</option>)}</select></label>}
            <div className="actions">
              {m.status === 'ACTIVE' && <button disabled={a.busy || !chg.tierId || chg.reason.trim().length < 3} onClick={() => void change({ tierId: chg.tierId })}>{t('loy.moveSave')}</button>}
              <button disabled={a.busy || chg.reason.trim().length < 3} onClick={() => void change({ status: m.status === 'ACTIVE' ? 'CLOSED' : 'ACTIVE' })}>{m.status === 'ACTIVE' ? t('loy.close') : t('loy.reopen')}</button>
            </div>
          </fieldset>)}
        <MemberHistory id={id} data={h.data} onChanged={done} />
      </div>)}
    </SidePanel>
  );
}

export function MemberCard({ m, programme }: { m: Member; programme?: string }) {
  const { t, locale } = useT();
  return (
    <div className="stack" data-member-card={m.memberNo}>
      <p className="row wrap">
        <StatusBadge tone={m.status === 'ACTIVE' ? 'info' : 'neutral'} icon="user">{tierName(m.tier, locale)}</StatusBadge>
        <span dir="ltr"><strong>{m.memberNo}</strong></span>
        {programme && <span className="muted small">{programme}</span>}
      </p>
      <p className="small">{t('loy.pointsN', { n: num(m.points, locale) })}{m.worth ? <span data-worth> ({t('loy.worth', { amount: money(m.worth) })})</span> : null} · <span className="muted">{t('loy.since', { date: day(m.joinedAt, locale), branch: m.joinedBranch })}{m.joinedVia === 'GUEST_PAGE' ? ` · ${t('loy.viaPage')}` : ''}</span></p>
      {m.status === 'CLOSED' && <p className="muted small">{t('loy.closedBecause', { reason: m.closedReason ?? '' })}</p>}
      {m.status === 'ACTIVE' && m.tier.benefits.length > 0 && <ul className="small" aria-label={t('loy.benefitsOf', { tier: tierName(m.tier, locale) })}>{m.tier.benefits.map((b, i) => <li key={i}>{benefitText(b, locale)}</li>)}</ul>}
      {m.progress && <ProgressLine p={m.progress} tier={tierName(m.tier, locale)} />}
    </div>
  );
}

/** What the member stayed and spent over the look-back, what is left for the next tier, and how long they hold their own. */
function ProgressLine({ p, tier }: { p: Progress; tier: string }) {
  const { t, locale } = useT();
  return (
    <div className="small stack" data-progress>
      <p className="muted">{t('loy.progress', { months: num(p.months, locale), stays: num(p.stays, locale), nights: num(p.nights, locale), spend: money(p.spend) })}</p>
      {p.next && <p data-next={p.next.name}>{p.next.reached ? t('loy.nextReached', { tier: tierName(p.next, locale) }) : t('loy.nextLeft', { tier: tierName(p.next, locale), list: qualifyList(p.next.left, t, locale, true) })}</p>}
      {p.hold && <p data-hold>{p.hold.reached ? t('loy.holdOk', { tier }) : t('loy.holdUntil', { tier, date: day(p.hold.until, locale) })}</p>}
    </div>
  );
}

/** On the guest's profile: their membership, or joining at this branch. Nothing while the programme is off. */
export function GuestLoyalty({ guestId, editable }: { guestId: string; editable: boolean }) {
  const { t, locale } = useT();
  const { property } = useAuth();
  const c = useLive<Card>(`/v1/guests/${guestId}/loyalty`, 120_000);
  const a = useAction();
  const [hist, setHist] = useState(false);
  if (!c.data?.programme?.active) return null;
  const name = tierName(c.data.programme, locale);
  const join = async () => { if (property && await a.run(() => api('POST', `/v1/properties/${property.id}/loyalty/members`, { guestId }))) c.reload(); };
  const m = c.data.member;
  return (
    <section className="card inner stack" aria-labelledby={`loy-${guestId}`} data-guest-loyalty>
      <h3 id={`loy-${guestId}`}>{name}</h3>
      {m ? (<>
        <MemberCard m={m} />
        <div><button className="small" aria-expanded={hist} onClick={() => setHist(!hist)}>{hist ? t('loy.hideHistory') : t('loy.showHistory')}</button></div>
        {hist && <MemberHistory id={m.id} onChanged={c.reload} />}
      </>) : (<>
        <p className="muted small">{t('loy.notMember')}</p>
        <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        {editable && property && <div><button className="primary" disabled={a.busy} onClick={() => void join()}>{t('loy.join', { programme: name })}</button></div>}
      </>)}
    </section>
  );
}

/** Beside the guest's name on a booking, at every branch: their tier and member number. */
export function MemberBadge({ guestId }: { guestId: string }) {
  const { t, locale } = useT();
  const c = useLive<Card>(`/v1/guests/${guestId}/loyalty`, 300_000);
  const m = c.data?.member;
  if (!c.data?.programme?.active || !m || m.status !== 'ACTIVE') return null;
  return <span data-member-badge={m.memberNo} title={m.tier.benefits.map((b) => benefitText(b, locale)).join(' · ') || undefined}><StatusBadge tone="info" icon="user">{t('loy.badge', { tier: tierName(m.tier, locale), no: m.memberNo })}</StatusBadge></span>;
}
