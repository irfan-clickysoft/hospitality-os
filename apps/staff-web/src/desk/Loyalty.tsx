import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT, type Locale } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { SidePanel, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Phase 2 D9 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): the loyalty programme. One programme for the business, set up and switched on
 * here by someone over every branch; members are recognised at every branch, on their profile and their booking. While it is off, nothing of it shows
 * anywhere else.
 */
interface Benefit { en: string; ur: string | null }
export interface Tier { id: string; code: string; name: string; nameUr: string | null; rank: number; benefits: Benefit[]; active: boolean; version: number; members?: number }
interface Programme { name: string; nameUr: string | null; active: boolean; numberPrefix: string; guestPageJoin: boolean; terms: string | null; termsUr: string | null; version: number; updatedAt: string; updatedBy: string | null }
interface Setup { programme: Programme | null; tiers: Tier[]; members: { active: number; closed: number } }
export interface Member { id: string; guestId: string; memberNo: string; status: 'ACTIVE' | 'CLOSED'; tier: Tier; tierSince: string; points: number; joinedAt: string; joinedVia: 'DESK' | 'GUEST_PAGE'; joinedBranch: string; closedReason: string | null; version: number }
interface Card { programme: { name: string; nameUr: string | null; active: boolean } | null; member: Member | null }
interface Row { id: string; guestId: string; memberNo: string; guestName: string; phone: string | null; status: string; tier: { id: string; name: string; nameUr: string | null; rank: number }; points: number; joinedAt: string; joinedVia: string; branch: string }
interface History {
  member: Member;
  points: Array<{ id: string; at: string; kind: string; points: number; balance: number; note: string | null; branch: string | null; booking: { id: string; confirmationNo: string } | null; by: string | null; otherMember: string | null }>;
  tiers: Array<{ id: string; at: string; source: string; reason: string | null; from: { name: string; nameUr: string | null } | null; to: { name: string; nameUr: string | null }; by: string | null }>;
}

export const tierName = (x: { name: string; nameUr: string | null }, locale: Locale) => (locale === 'ur' && x.nameUr ? x.nameUr : x.name);
const benefitText = (b: Benefit, locale: Locale) => (locale === 'ur' && b.ur ? b.ur : b.en);
const num = (n: number, locale: Locale) => new Intl.NumberFormat(intlTag(locale)).format(n);
const day = (iso: string, locale: Locale) => new Intl.DateTimeFormat(intlTag(locale), { day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(iso));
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
      {s.data.programme && <Tiers tiers={s.data.tiers} editable={editable} onChanged={s.reload} />}
      {s.data.programme && <Members tiers={s.data.tiers} onOpen={setOpen} />}
      {open && <MemberPanel id={open} tiers={s.data.tiers} onClose={() => setOpen(null)} onChanged={s.reload} />}
    </section>
  );
}

function ProgrammeForm({ setup, editable, onSaved }: { setup: Setup; editable: boolean; onSaved: () => void }) {
  const { t } = useT();
  const p = setup.programme;
  const init = () => ({ name: p?.name ?? '', nameUr: p?.nameUr ?? '', active: p?.active ?? false, numberPrefix: p?.numberPrefix ?? 'M', guestPageJoin: p?.guestPageJoin ?? false, terms: p?.terms ?? '', termsUr: p?.termsUr ?? '' });
  const [f, setF] = useState(init);
  useEffect(() => setF(init()), [p?.version]);                                                  // eslint-disable-line react-hooks/exhaustive-deps
  const a = useAction(); const [saved, setSaved] = useState(false);
  const save = async () => {
    setSaved(false);
    const out = await a.run(() => api('PUT', '/v1/loyalty', { name: f.name.trim(), nameUr: f.nameUr.trim() || null, active: f.active, numberPrefix: f.numberPrefix.trim(), guestPageJoin: f.guestPageJoin, terms: f.terms.trim() || null, termsUr: f.termsUr.trim() || null, ...(p ? { version: p.version } : {}) }));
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
      <label className="row"><input type="checkbox" checked={f.active} disabled={!editable} onChange={(e) => setF({ ...f, active: e.target.checked })} /><strong>{t('loy.switch')}</strong></label>
      <p className="muted small">{t('loy.switchHelp')}</p>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {saved && <p className="muted small" role="status">{t('loy.saved')}</p>}
      {editable && <div className="actions"><button className="primary" disabled={a.busy || f.name.trim().length < 2 || !f.numberPrefix} onClick={() => void save()}>{p ? t('common.save') : t('loy.create')}</button></div>}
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

function Tiers({ tiers, editable, onChanged }: { tiers: Tier[]; editable: boolean; onChanged: () => void }) {
  const { t, locale } = useT();
  const a = useAction();
  const [edits, setEdits] = useState<Record<string, { name: string; nameUr: string; rank: number; benefits: Benefit[] }>>({});
  const [draft, setDraft] = useState<{ name: string; nameUr: string; rank: number; benefits: Benefit[] } | null>(null);
  const val = (x: Tier) => edits[x.id] ?? { name: x.name, nameUr: x.nameUr ?? '', rank: x.rank, benefits: x.benefits };
  const patch = async (x: Tier, body: Record<string, unknown>) => {
    if (await a.run(() => api('PATCH', `/v1/loyalty/tiers/${x.id}`, { ...body, version: x.version }))) { setEdits((e) => { const { [x.id]: _, ...rest } = e; return rest; }); onChanged(); }
  };
  const used = new Set(tiers.filter((x) => x.active).map((x) => x.rank));
  const add = async () => {
    if (!draft) return;
    if (await a.run(() => api('POST', '/v1/loyalty/tiers', { name: draft.name.trim(), nameUr: draft.nameUr.trim() || null, rank: draft.rank, benefits: cleanBenefits(draft.benefits) }))) { setDraft(null); onChanged(); }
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
            {editable ? (<>
              <div className="grid2">
                <label>{t('loy.tierName')}<input value={v.name} maxLength={40} onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, name: e.target.value } })} /></label>
                <label>{t('loy.tierNameUr')}<input value={v.nameUr} maxLength={40} dir="rtl" lang="ur" onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, nameUr: e.target.value } })} /></label>
              </div>
              <label>{t('loy.rank')}<select value={v.rank} onChange={(e) => setEdits({ ...edits, [x.id]: { ...v, rank: Number(e.target.value) } })}>{Array.from({ length: 9 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
              <BenefitsEditor label={t('loy.benefitsOf', { tier: tierName(x, locale) })} value={v.benefits} disabled={false} onChange={(b) => setEdits({ ...edits, [x.id]: { ...v, benefits: b } })} />
              <div className="actions">
                <button disabled={a.busy} onClick={() => void patch(x, { active: !x.active })}>{x.active ? t('loy.tierSwitchOff') : t('loy.tierSwitchOn')}</button>
                {dirty && <button className="primary" disabled={a.busy || v.name.trim().length < 2} onClick={() => void patch(x, { name: v.name.trim(), nameUr: v.nameUr.trim() || null, rank: v.rank, benefits: cleanBenefits(v.benefits) })}>{t('common.save')}</button>}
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
          <BenefitsEditor label={t('loy.benefits')} value={draft.benefits} disabled={false} onChange={(b) => setDraft({ ...draft, benefits: b })} />
          <div className="actions"><button onClick={() => setDraft(null)}>{t('common.cancel')}</button><button className="primary" disabled={a.busy || draft.name.trim().length < 2} onClick={() => void add()}>{t('loy.tierAdd')}</button></div>
        </div>
      ) : <div><button onClick={() => setDraft({ name: '', nameUr: '', rank: Array.from({ length: 9 }, (_, i) => i + 1).find((n) => !used.has(n)) ?? 9, benefits: [] })}>{t('loy.tierAdd')}</button></div>)}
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
export function MemberHistory({ id, data }: { id: string; data?: History }) {
  const { t, locale } = useT();
  const h = useLive<History>(data ? null : `/v1/loyalty/members/${id}`, 60_000);
  const d = data ?? h.data;
  if (!d) return <Waiting on={h} rows={2} />;
  return (
    <div className="stack" data-history>
      <h4>{t('loy.pointsHistory')}</h4>
      {d.points.length === 0 ? <p className="muted small">{t('loy.noPoints')}</p> : (
        <ul className="plain small" aria-label={t('loy.pointsHistory')}>{d.points.map((x) => (
          <li key={x.id} data-points-line={x.kind}>
            <strong dir="ltr">{x.points > 0 ? '+' : '−'}{num(Math.abs(x.points), locale)}</strong> {t(KIND[x.kind] ?? 'loy.kind.ADJUST')}
            <span className="muted"> · {t('loy.balanceAfter', { n: num(x.balance, locale) })} · {day(x.at, locale)}{x.branch ? ` · ${x.branch}` : ''}{x.by ? ` · ${x.by}` : ''}</span>
            {(x.note || x.booking || x.otherMember) && <div className="muted">{[x.note, x.booking ? x.booking.confirmationNo : null].filter(Boolean).join(' · ')}</div>}
          </li>))}</ul>)}
      <h4>{t('loy.tierHistory')}</h4>
      <ul className="plain small">{d.tiers.map((c) => (
        <li key={c.id}>{c.from ? t('loy.tierMoved', { from: tierName(c.from, locale), to: tierName(c.to, locale) }) : t('loy.tierJoined', { to: tierName(c.to, locale) })}
          <span className="muted"> · {t(`loy.src.${c.source}` as Key)} · {day(c.at, locale)}{c.by ? ` · ${c.by}` : ''}{c.reason ? ` · ${c.reason}` : ''}</span></li>))}</ul>
    </div>
  );
}

/** One member, opened from the list: their card and history, and what a manager may do. */
function MemberPanel({ id, tiers, onClose, onChanged }: { id: string; tiers: Tier[]; onClose: () => void; onChanged: () => void }) {
  const { t, locale } = useT();
  const h = useLive<History>(`/v1/loyalty/members/${id}`, 60_000);
  const canAdjust = useBusinessWide('loyalty.adjust'); const canManage = useBusinessWide('loyalty.manage');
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
        <MemberHistory id={id} data={h.data} />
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
      <p className="small">{t('loy.pointsN', { n: num(m.points, locale) })} · <span className="muted">{t('loy.since', { date: day(m.joinedAt, locale), branch: m.joinedBranch })}{m.joinedVia === 'GUEST_PAGE' ? ` · ${t('loy.viaPage')}` : ''}</span></p>
      {m.status === 'CLOSED' && <p className="muted small">{t('loy.closedBecause', { reason: m.closedReason ?? '' })}</p>}
      {m.status === 'ACTIVE' && m.tier.benefits.length > 0 && <ul className="small" aria-label={t('loy.benefitsOf', { tier: tierName(m.tier, locale) })}>{m.tier.benefits.map((b, i) => <li key={i}>{benefitText(b, locale)}</li>)}</ul>}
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
        {hist && <MemberHistory id={m.id} />}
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
