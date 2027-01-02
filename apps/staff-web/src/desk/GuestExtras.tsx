import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Banner, StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/** Phase 1, work package A4: the guest profile (docs/opera-gap-analysis/01-phase-1-plan.md). */
interface Option { id: string; category: string; code: string; name: string; nameUr: string | null; roomMatch: string | null; active: boolean; sortOrder: number }
interface Level { id: string; code: string; name: string; nameUr: string | null; rank: number; amenity: string | null; arrivalAlert: string | null; active: boolean }
interface Lists { preferences: Option[]; vipLevels: Level[] }
interface Amount { amount: string; currency: string }
interface Merge { id: string; keepId: string; keepName: string; mergeId: string; mergeName: string; reason: string; by: string | null; at: string; mine: boolean; status?: string; moved?: Record<string, number> | null }
interface Food { most: Array<{ name: string; quantity: number; orders: number; last: string }>; lastStay: { reservationId: string; branch: string; items: Array<{ on: string; name: string; variant: string | null; quantity: number; extras: string[]; without: string[]; note: string | null }> } | null }
interface Profile {
  guestId: string; mergedInto: string | null; vipLevel: Level | null; company: { id: string; name: string } | null; designation: string | null; food: Food;
  preferences: Array<{ optionId: string; category: string; code: string; name: string; nameUr: string | null; roomMatch: string | null; note: string | null; source?: 'STAFF' | 'GUEST' }>;
  consent: Array<{ channel: string; purpose: string; granted: boolean; source: string; at: string; by: string | null }>;
  summary: { stays: number; nights: number; firstStay: string | null; lastStay: string | null; spend: { total: Amount; byType: Array<{ type: string; amount: Amount }> }; onlyBranches?: boolean };
  duplicates: Array<{ id: string; fullName: string; phone: string | null; email: string | null; reasons: string[] }>;
  pendingMerges: Merge[];
}
const CATS = ['DRINK', 'DIET', 'PARKING', 'ROOM', 'FLOOR', 'PILLOW', 'OTHER'] as const;
/** Owners and top executives: staff are reminded that a VIP level can be given. It is never given by itself. */
export const TOP_JOB = /\b(owner|founder|co-?founder|partner|chair(man|woman|person)?|president|director|md|managing director|chief|c[a-z]o)\b/i;
const CHANNELS = ['WHATSAPP', 'SMS', 'EMAIL'] as const;
const PURPOSES = ['SERVICE', 'MARKETING'] as const;
export const nameIn = (x: { name: string; nameUr: string | null }, locale: string) => (locale === 'ur' && x.nameUr ? x.nameUr : x.name);
/** The business's preference list and VIP levels, kept for ten minutes: the same for every branch. */
export const useGuestLists = () => useLive<Lists>('/v1/guest-lists', 600_000, 'guest-lists');

/** What was ordered, as the kitchen saw it: "2 × Steak (large): without onion · Well done". */
const dishText = (x: NonNullable<Food['lastStay']>['items'][number], t: (k: Key, p?: Record<string, string | number>) => string) =>
  [`${x.quantity} × ${x.name}${x.variant ? ` (${x.variant})` : ''}`, ...x.extras, x.without.length ? t('gx.without', { what: x.without.join(', ') }) : '', x.note ?? ''].filter(Boolean).join(' · ');

/** On the booking and at check-in: who the guest is at their company, what they like, and what they ate last time. Nothing is shown for a guest nothing is known about. */
export function GuestKnown({ guestId, heading = 'h2' }: { guestId: string; heading?: 'h2' | 'h3' }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const d = useLive<Profile>(can('guest.view') ? `/v1/guests/${guestId}/profile` : null, 60_000).data;
  if (!d) return null;
  const job = [d.designation, d.company?.name].filter(Boolean).join(', ');
  if (!job && !d.vipLevel && !d.preferences.length && !d.food.most.length) return null;
  const H = heading;
  return (
    <section className="ctx-card" aria-labelledby="ctx-known"><H id="ctx-known">{t('gx.known')}</H>
      {d.vipLevel && <p><StatusBadge tone="info" icon="info">{nameIn(d.vipLevel, locale)}</StatusBadge></p>}
      {job && <p className="small">{job}</p>}
      {d.preferences.length > 0 && <ul className="plain small">{d.preferences.map((x) => <li key={x.optionId}>{nameIn(x, locale)}{x.note ? `: ${x.note}` : ''}</li>)}</ul>}
      {d.food.most.length > 0 && <p className="small">{t('gx.usually', { what: d.food.most.slice(0, 4).map((x) => x.name).join(', ') })}</p>}
    </section>
  );
}

/** A note on a chosen preference ("steak medium, biryani", the car's number), saved when the field is left. */
function PrefNote({ label, value, disabled, onSave }: { label: string; value: string; disabled: boolean; onSave: (v: string) => void }) {
  const { t } = useT();
  const [v, setV] = useState(value);
  return <label className="small">{t('gx.noteFor', { what: label })}<input value={v} maxLength={200} disabled={disabled} onChange={(e) => setV(e.target.value)} onBlur={() => { if (v.trim() !== value.trim()) onSave(v); }} /></label>;
}

/** The parts of a guest's profile beyond contact details: what they spent, their VIP level, preferences, consent, and other profiles that may be the same person. */
export function GuestExtras({ id, saves = 0, editable, onChanged, onOpen }: { id: string; saves?: number; editable: boolean; onChanged: () => void; onOpen?: (id: string) => void }) {
  const { t, locale } = useT();
  const { can } = useAuth();
  const p = useLive<Profile>(`/v1/guests/${id}/profile`, 60_000);
  const lists = useGuestLists();
  useEffect(() => { if (saves) p.reload(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [saves]);
  const { busy, problem, run, clear } = useAction();
  const [mine, setMine] = useState<Map<string, string> | null>(null);     // the ticks as just changed, shown at once while they are saved
  if (!p.data || !lists.data) return <Waiting on={[p, lists]} rows={3} />;
  const d = p.data; const L = lists.data;
  const after = async (fn: () => Promise<unknown>) => { clear(); const ok = await run(fn); p.reload(); if (ok) onChanged(); return ok; };
  const chosen = mine ?? new Map(d.preferences.map((x) => [x.optionId, x.note ?? '']));
  const setPrefs = async (next: Map<string, string>) => { setMine(next); await after(() => api('PUT', `/v1/guests/${id}/preferences`, { items: [...next].map(([optionId, note]) => ({ optionId, ...(note.trim() ? { note: note.trim() } : {}) })) })); setMine(null); };
  const consentOf = (c: string, pu: string) => d.consent.find((x) => x.channel === c && x.purpose === pu);
  if (d.mergedInto) return <Banner level="INFO" title={t('gx.merged')} action={onOpen ? <button onClick={() => onOpen(d.mergedInto!)}>{t('gx.openKept')}</button> : undefined}>{t('gx.mergedBody')}</Banner>;
  return (
    <div className="stack">
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <section className="card inner stack" aria-labelledby={`gx-h-${id}`}>
        <h3 id={`gx-h-${id}`}>{t('gx.history')}</h3>
        {d.summary.stays === 0 ? <p className="muted small">{t('gx.noStays')}</p> : (<>
          <p><strong>{t('gx.staysNights', { stays: d.summary.stays, nights: d.summary.nights })}</strong>{d.summary.firstStay && <span className="muted small"> · {t('gx.since', { date: shortDate(d.summary.firstStay, locale) })}{d.summary.lastStay && d.summary.lastStay !== d.summary.firstStay ? ` · ${t('gx.last', { date: shortDate(d.summary.lastStay, locale) })}` : ''}</span>}</p>
          <p>{t('gx.spent')} <strong dir="ltr">{money(d.summary.spend.total)}</strong></p>
          {d.summary.spend.byType.length > 0 && <ul className="plain small">{d.summary.spend.byType.map((s) => <li key={s.type} className="row between"><span>{t(`gx.t.${s.type}` as Key)}</span><span dir="ltr">{money(s.amount)}</span></li>)}</ul>}
        </>)}
        {d.summary.onlyBranches && <p className="muted small">{t('gx.onlyBranches')}</p>}
      </section>

      <section className="card inner stack" aria-labelledby={`gx-f-${id}`}>
        <h3 id={`gx-f-${id}`}>{t('gx.food')}</h3>
        {!d.food.lastStay ? <p className="muted small">{t('gx.noFood')}</p> : (<>
          <h4 className="small">{t('gx.most')}</h4>
          <ul className="plain small">{d.food.most.map((x) => <li key={x.name} className="row between"><span>{x.name}</span><span className="muted">{t('gx.times', { n: x.orders, date: shortDate(x.last, locale) })}</span></li>)}</ul>
          <h4 className="small">{t('gx.lastFood', { branch: d.food.lastStay.branch })}</h4>
          <ul className="plain small">{d.food.lastStay.items.map((x, i) => <li key={i} className="row between"><span>{dishText(x, t)}</span><span className="muted">{shortDate(x.on, locale)}</span></li>)}</ul>
          <p className="muted small">{t('gx.foodHint')}</p>
        </>)}
      </section>

      <section className="card inner stack" aria-labelledby={`gx-v-${id}`}>
        <h3 id={`gx-v-${id}`}>{t('gx.vip')}</h3>
        <label>{t('gx.level')}
          <select value={d.vipLevel?.id ?? ''} disabled={!editable || busy} onChange={(e) => void after(() => api('PUT', `/v1/guests/${id}/vip-level`, { levelId: e.target.value || null }))}>
            <option value="">{t('gx.noLevel')}</option>
            {L.vipLevels.filter((l) => l.active || l.id === d.vipLevel?.id).map((l) => <option key={l.id} value={l.id}>{nameIn(l, locale)}</option>)}
          </select>
        </label>
        {d.company && !can('company.view') && !can('company.choose') && <p className="small">{t('gp.company')}: {d.company.name}</p>}   {/* the list of companies is not theirs to see, so there is no box to choose from */}
        {!d.vipLevel && d.designation && TOP_JOB.test(d.designation) && <p className="small"><StatusBadge tone="info" icon="info">{t('gx.topJob', { job: d.designation })}</StatusBadge></p>}
        {d.vipLevel && <p className="muted small">{[d.vipLevel.amenity && t('gx.amenity', { what: d.vipLevel.amenity }), d.vipLevel.arrivalAlert && t('gx.alert', { what: d.vipLevel.arrivalAlert })].filter(Boolean).join(' · ')}</p>}
      </section>

      <section className="card inner stack" aria-labelledby={`gx-p-${id}`}>
        <h3 id={`gx-p-${id}`}>{t('gx.prefs')}</h3>
        <p className="muted small">{t('gx.prefsHint')}</p>
        {CATS.map((c) => {
          const opts = L.preferences.filter((o) => o.category === c && (o.active || chosen.has(o.id)));
          if (!opts.length) return null;
          return (
            <fieldset key={c} className="stack"><legend className="small">{t(`gx.c.${c}` as Key)}</legend>
              <div className="row wrap">{opts.map((o) => (
                <label key={o.id} className="check"><input type="checkbox" checked={chosen.has(o.id)} disabled={!editable} onChange={(e) => { const n = new Map(chosen); if (e.target.checked) n.set(o.id, ''); else n.delete(o.id); void setPrefs(n); }} /> {nameIn(o, locale)}{o.roomMatch && <span className="muted small"> ({t('gx.usedForRoom')})</span>}</label>))}
              </div>
              {opts.filter((o) => chosen.has(o.id)).map((o) => <PrefNote key={`${o.id}:${chosen.get(o.id)}`} label={nameIn(o, locale)} value={chosen.get(o.id)!} disabled={!editable} onSave={(v) => void setPrefs(new Map(chosen).set(o.id, v))} />)}
            </fieldset>);
        })}
        {d.preferences.some((x) => x.source === 'GUEST') && <p className="muted small">{t('gx.fromGuest', { list: d.preferences.filter((x) => x.source === 'GUEST').map((x) => nameIn(x, locale)).join(', ') })}</p>}
        {d.preferences.some((x) => x.note) && <ul className="plain small">{d.preferences.filter((x) => x.note).map((x) => <li key={x.optionId}>{nameIn(x, locale)}: {x.note}</li>)}</ul>}
      </section>

      <section className="card inner stack" aria-labelledby={`gx-c-${id}`}>
        <h3 id={`gx-c-${id}`}>{t('gx.consent')}</h3>
        <p className="muted small">{t('gx.consentHint')}</p>
        <table className="table small">
          <thead><tr><th scope="col">{t('gx.channel')}</th>{PURPOSES.map((pu) => <th key={pu} scope="col">{t(`gx.p.${pu}` as Key)}</th>)}</tr></thead>
          <tbody>{CHANNELS.map((c) => (
            <tr key={c}><th scope="row">{t(`gx.ch.${c}` as Key)}</th>{PURPOSES.map((pu) => {
              const v = consentOf(c, pu);
              return (
                <td key={pu}>
                  <select aria-label={`${t(`gx.ch.${c}` as Key)}: ${t(`gx.p.${pu}` as Key)}`} value={v ? (v.granted ? 'yes' : 'no') : ''} disabled={!editable || busy}
                    onChange={(e) => e.target.value && void after(() => api('PUT', `/v1/guests/${id}/consent`, { channel: c, purpose: pu, granted: e.target.value === 'yes', source: 'ASKED_AT_DESK' }))}>
                    {!v && <option value="">{t('gx.notAsked')}</option>}
                    <option value="yes">{t('gx.yes')}</option><option value="no">{t('gx.no')}</option>
                  </select>
                  {v && <div className="muted small">{v.by ?? (v.source === 'BOOKING_PAGE' || v.source === 'EMAIL_LINK' ? t(`gx.src.${v.source}` as Key) : '')}</div>}   {/* the guest's own word has no staff member */}
                </td>);
            })}</tr>))}</tbody>
        </table>
      </section>

      {(d.duplicates.length > 0 || d.pendingMerges.length > 0) && (
        <section className="card inner stack" aria-labelledby={`gx-d-${id}`}>
          <h3 id={`gx-d-${id}`}>{t('gx.dups')}</h3>
          {d.pendingMerges.map((m) => <MergeRow key={m.id} m={m} canDecide={editable} onDone={() => { p.reload(); onChanged(); }} />)}
          {d.duplicates.filter((x) => !d.pendingMerges.some((m) => m.mergeId === x.id || m.keepId === x.id)).map((x) => <DuplicateRow key={x.id} keepId={id} other={x} editable={editable} onDone={() => p.reload()} onOpen={onOpen} />)}
        </section>)}
    </div>
  );
}

const reasonText = (t: (k: Key) => string, rs: string[]) => rs.map((r) => t(`gx.r.${r}` as Key)).join(', ');

/** Another profile that may be the same person: ask for the two to be merged, keeping this one. A second person approves. */
function DuplicateRow({ keepId, other, editable, onDone, onOpen }: { keepId: string; other: { id: string; fullName: string; phone: string | null; email: string | null; reasons: string[] }; editable: boolean; onDone: () => void; onOpen?: (id: string) => void }) {
  const { t } = useT();
  const [asking, setAsking] = useState(false); const [why, setWhy] = useState('');
  const { busy, problem, run } = useAction();
  return (
    <div className="stack">
      <div className="row between">
        <span><strong>{other.fullName}</strong> <span className="muted small" dir="ltr">{[other.phone, other.email].filter(Boolean).join(' · ')}</span><br /><span className="muted small">{t('gx.same', { what: reasonText(t, other.reasons) })}</span></span>
        <span className="actions">{onOpen && <button className="link" onClick={() => onOpen(other.id)}>{t('gx.open')}</button>}{editable && !asking && <button onClick={() => setAsking(true)}>{t('gx.askMerge')}</button>}</span>
      </div>
      {asking && (
        <div className="stack">
          <p className="muted small">{t('gx.askMergeHint', { name: other.fullName })}</p>
          <label>{t('gx.why')}<input value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} /></label>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button onClick={() => setAsking(false)}>{t('common.cancel')}</button><button className="primary" disabled={busy || why.trim().length < 3} onClick={async () => { if (await run(() => api('POST', '/v1/guest-merges', { keepId, mergeId: other.id, reason: why.trim() }))) { setAsking(false); onDone(); } }}>{t('gx.sendForCheck')}</button></div>
        </div>)}
    </div>
  );
}

/** A merge waiting for a second person: anyone else with the right approves or turns it down; the person who asked can only withdraw it. */
export function MergeRow({ m, canDecide, onDone }: { m: Merge; canDecide: boolean; onDone: () => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const approver = can('guest.merge');                  // approving is a right of its own; anyone who looks after profiles may turn a request down
  const { busy, problem, run } = useAction();
  const decide = async (how: 'approve' | 'reject') => { if (await run(() => api('POST', `/v1/guest-merges/${m.id}/${how}`, {}))) onDone(); };
  return (
    <div className="stack">
      <div className="row between wrap">
        <span><StatusBadge tone="warn" icon="clock">{t('gx.waiting')}</StatusBadge> {t('gx.mergeInto', { gone: m.mergeName, keep: m.keepName })}<br /><span className="muted small">{m.reason} · {t('gx.askedBy', { who: m.by ?? '' })}</span></span>
        {canDecide && <span className="actions">{m.mine ? <button disabled={busy} onClick={() => void decide('reject')}>{t('gx.withdraw')}</button> : (<><button disabled={busy} onClick={() => void decide('reject')}>{t('gx.turnDown')}</button>{approver && <button className="primary" disabled={busy} onClick={() => void decide('approve')}>{t('gx.approve')}</button>}</>)}</span>}
      </div>
      {canDecide && !m.mine && <p className="muted small">{t(approver ? 'gx.approveHint' : 'gx.approveOthers')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </div>
  );
}

/** On the Guests page, for those who look after profiles: possible duplicates across the business and merges waiting for a second check. */
export function GuestDuplicates({ onOpen }: { onOpen: (id: string) => void }) {
  const { t } = useT();
  const { can } = useAuth();
  const ok = can('guest.manage');
  const dups = useLive<{ items: Array<{ a: { id: string; fullName: string; phone: string | null }; b: { id: string; fullName: string; phone: string | null }; reasons: string[] }> }>(ok ? '/v1/guest-duplicates' : null, 300_000);
  const merges = useLive<{ items: Merge[] }>(ok ? '/v1/guest-merges' : null, 60_000);
  if (!ok || !dups.data || !merges.data) return null;
  if (!dups.data.items.length && !merges.data.items.length) return null;
  return (
    <section className="card stack" aria-labelledby="gx-dups">
      <h2 id="gx-dups">{t('gx.dupsTitle')}</h2>
      {merges.data.items.map((m) => <MergeRow key={m.id} m={m} canDecide onDone={() => { merges.reload(); dups.reload(); }} />)}
      {dups.data.items.length > 0 && <p className="muted small">{t('gx.dupsHint')}</p>}
      <ul className="plain">{dups.data.items.slice(0, 30).map((x) => (
        <li key={`${x.a.id}-${x.b.id}`} className="row between wrap">
          <span><button className="link" onClick={() => onOpen(x.a.id)}>{x.a.fullName}</button> · <button className="link" onClick={() => onOpen(x.b.id)}>{x.b.fullName}</button></span>
          <span className="muted small">{t('gx.same', { what: reasonText(t, x.reasons) })}</span>
        </li>))}</ul>
    </section>
  );
}

/** Admin tab: the business's preference list and VIP levels. Only someone who manages the whole business changes them (the server decides). */
export function GuestLists() {
  const { t, locale } = useT();
  const { me } = useAuth();
  const lists = useGuestLists();
  const { busy, problem, run, clear } = useAction();
  const [pref, setPref] = useState({ category: 'OTHER', name: '', nameUr: '', roomMatch: '' });
  const [edit, setEdit] = useState<{ id: string; rank: string; amenity: string; arrivalAlert: string } | null>(null);
  const [lvl, setLvl] = useState({ name: '', rank: '2', amenity: '', arrivalAlert: '' });
  const editable = !!me?.grants.some((g) => g.permission === 'property.manage' && g.scopeType === 'TENANT');
  if (!lists.data) return <Waiting on={[lists]} />;
  const go = async (fn: () => Promise<unknown>, reset?: () => void) => { clear(); if (await run(fn)) { reset?.(); lists.reload(); } };
  return (
    <section className="stack">
      <h2>{t('gl.nav')}</h2>
      <p className="muted small">{t('gl.intro')}</p>
      {!editable && <p className="muted small">{t('seg.readOnly')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <h3>{t('gx.vip')}</h3>
      <ul className="plain">{lists.data.vipLevels.map((l) => (
        <li key={l.id} className={`card inner stack${l.active ? '' : ' struck'}`}>
          <div className="row between"><strong>{nameIn(l, locale)}</strong><span className="muted small">{t('gl.rank', { n: l.rank })}</span></div>
          <p className="muted small">{[l.amenity && t('gx.amenity', { what: l.amenity }), l.arrivalAlert && t('gx.alert', { what: l.arrivalAlert })].filter(Boolean).join(' · ') || t('gl.nothingExtra')}</p>
          {editable && edit?.id !== l.id && <div className="actions"><button disabled={busy} onClick={() => setEdit({ id: l.id, rank: String(l.rank), amenity: l.amenity ?? '', arrivalAlert: l.arrivalAlert ?? '' })}>{t('gl.edit')}</button><button disabled={busy} onClick={() => void go(() => api('PATCH', `/v1/guest-lists/vip-levels/${l.id}`, { active: !l.active }))}>{l.active ? t('seg.switchOff') : t('seg.switchOn')}</button></div>}
          {editable && edit?.id === l.id && (
            <div className="stack">
              <label>{t('gl.rankLabel')}<input type="number" min={1} max={9} dir="ltr" value={edit.rank} onChange={(e) => setEdit({ ...edit, rank: e.target.value })} /></label>
              <label>{t('gl.amenity')}<input value={edit.amenity} maxLength={200} onChange={(e) => setEdit({ ...edit, amenity: e.target.value })} /></label>
              <label>{t('gl.arrivalAlert')}<input value={edit.arrivalAlert} maxLength={300} onChange={(e) => setEdit({ ...edit, arrivalAlert: e.target.value })} /></label>
              <p className="muted small">{t('gl.editHint')}</p>
              <div className="actions"><button onClick={() => setEdit(null)}>{t('common.cancel')}</button><button className="primary" disabled={busy} onClick={() => void go(() => api('PATCH', `/v1/guest-lists/vip-levels/${l.id}`, { rank: Math.min(9, Math.max(1, Number(edit.rank) || 1)), amenity: edit.amenity.trim() || null, arrivalAlert: edit.arrivalAlert.trim() || null }), () => setEdit(null))}>{t('gl.save')}</button></div>
            </div>)}
        </li>))}</ul>
      {editable && (
        <fieldset className="card inner stack"><legend>{t('gl.addLevel')}</legend>
          <div className="grid2">
            <label>{t('seg.name')}<input value={lvl.name} maxLength={60} onChange={(e) => setLvl({ ...lvl, name: e.target.value })} /></label>
            <label>{t('gl.rankLabel')}<input type="number" min={1} max={9} dir="ltr" value={lvl.rank} onChange={(e) => setLvl({ ...lvl, rank: e.target.value })} /></label>
          </div>
          <label>{t('gl.amenity')}<input value={lvl.amenity} maxLength={200} onChange={(e) => setLvl({ ...lvl, amenity: e.target.value })} /></label>
          <label>{t('gl.arrivalAlert')}<input value={lvl.arrivalAlert} maxLength={300} onChange={(e) => setLvl({ ...lvl, arrivalAlert: e.target.value })} /></label>
          <div className="actions"><button className="primary" disabled={busy || lvl.name.trim().length < 2} onClick={() => void go(() => api('POST', '/v1/guest-lists/vip-levels', { name: lvl.name.trim(), rank: Math.min(9, Math.max(1, Number(lvl.rank) || 1)), ...(lvl.amenity.trim() ? { amenity: lvl.amenity.trim() } : {}), ...(lvl.arrivalAlert.trim() ? { arrivalAlert: lvl.arrivalAlert.trim() } : {}) }), () => setLvl({ name: '', rank: '2', amenity: '', arrivalAlert: '' }))}>{t('gl.addLevel')}</button></div>
        </fieldset>)}
      <h3>{t('gx.prefs')}</h3>
      {CATS.map((c) => {
        const opts = lists.data!.preferences.filter((o) => o.category === c); if (!opts.length) return null;
        return (
          <div key={c} className="stack"><h4 className="small">{t(`gx.c.${c}` as Key)}</h4>
            <ul className="plain">{opts.map((o) => (
              <li key={o.id} className={`row between${o.active ? '' : ' struck'}`}>
                <span>{nameIn(o, locale)}{o.roomMatch && <span className="muted small"> · {t(`gl.m.${o.roomMatch}` as Key)}</span>}</span>
                {editable && <button disabled={busy} onClick={() => void go(() => api('PATCH', `/v1/guest-lists/preferences/${o.id}`, { active: !o.active }))}>{o.active ? t('seg.switchOff') : t('seg.switchOn')}</button>}
              </li>))}</ul>
          </div>);
      })}
      {editable && (
        <fieldset className="card inner stack"><legend>{t('gl.addPref')}</legend>
          <div className="grid2">
            <label>{t('gl.category')}<select value={pref.category} onChange={(e) => setPref({ ...pref, category: e.target.value })}>{CATS.map((c) => <option key={c} value={c}>{t(`gx.c.${c}` as Key)}</option>)}</select></label>
            <label>{t('seg.name')}<input value={pref.name} maxLength={60} onChange={(e) => setPref({ ...pref, name: e.target.value })} /></label>
            <label>{t('seg.nameUr')} ({t('common.optional')})<input value={pref.nameUr} maxLength={60} dir="rtl" lang="ur" onChange={(e) => setPref({ ...pref, nameUr: e.target.value })} /></label>
            <label>{t('gl.roomRule')}<select value={pref.roomMatch} onChange={(e) => setPref({ ...pref, roomMatch: e.target.value })}><option value="">{t('gl.noRule')}</option>{['HIGH_FLOOR', 'LOW_FLOOR', 'NON_SMOKING', 'SMOKING', 'ACCESSIBLE', 'TWIN', 'DOUBLE', 'CONNECTING'].map((m) => <option key={m} value={m}>{t(`gl.m.${m}` as Key)}</option>)}</select></label>
          </div>
          <div className="actions"><button className="primary" disabled={busy || pref.name.trim().length < 2} onClick={() => void go(() => api('POST', '/v1/guest-lists/preferences', { category: pref.category, name: pref.name.trim(), ...(pref.nameUr.trim() ? { nameUr: pref.nameUr.trim() } : {}), ...(pref.roomMatch ? { roomMatch: pref.roomMatch } : {}) }), () => setPref({ category: 'OTHER', name: '', nameUr: '', roomMatch: '' }))}>{t('gl.addPref')}</button></div>
        </fieldset>)}
    </section>
  );
}
