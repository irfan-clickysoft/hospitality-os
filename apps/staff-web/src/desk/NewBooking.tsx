import { ReferenceProblem } from './OtaReference.js';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT, intlTag } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, newKey, nightsBetween, shortDate, houseCurrency } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { useStepUp } from '../lib/stepup.js';
import { GuestMessage } from './GuestMessage.js';
import { ApprovalBox, ComplianceNotes, type Hit } from './ComplianceBits.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { policyLines } from './policy.js';
import { NegotiateBox, negotiationParams, noNegotiation, type Negotiation } from './Negotiate.js';
import { ApprovalAsk, DiscountReasonField, noWhy, whyBody, type Approval, type DiscountWhy } from './DiscountApproval.js';
import type { Amount } from './types.js';
import { AgentField } from './AgentPicker.js';
import { CompanyField, useCompanyNames } from './CompanyPicker.js';
import { Banner } from '../ui/ds.js';
import { autoSegment, segName, useSegments } from './Segments.js';
import { WaitlistForm } from './Waitlist.js';
import { homeCountry } from '../lib/home.js';

interface Option {
  inCurrency?: { currency: string; rate: string; base: string; date: string; totalExTax: string; totalIncTax: string; depositDue: string };
  promo?: { code: string; name: string } | null;
  roomType: { id: string; code: string; name: string }; plan: { id: string; code: string; name: string; mealPlan: string; companyRate?: boolean; includes?: string[]; excludes?: string[] }; roomsLeft: number; bookable: boolean; reasons: Array<{ code: string; message: string }>;
  nights: Array<{ date: string; total: string; discountPct: number; discount: string; payable: string; rules?: Array<{ name: string; kind: string; change: string; occupancyPct?: number }> }>; totalExTax: Amount; taxes?: Array<{ code: string; ratePercent: number; tax: Amount }>; taxTotal?: Amount; totalIncTax?: Amount; pricesIncludeTax?: boolean; depositDue: Amount; policy: Parameters<typeof policyLines>[1]; quoteToken: string | null; discount: unknown;
}
/** Several rooms can go on one booking; a booking holds at most this many. */
const MAX_ROOMS = 10;
/** The member a quote was made for (D9): rates sold to members only open to them, and the booking is made for them. */
interface QuotedMember { id: string; memberNo: string; guestId: string; name: string; residency: 'RESIDENT' | 'NON_RESIDENT'; tier: { name: string; nameUr: string | null } }
export interface GuestHit { id: string; fullName: string; phone: string | null; email: string | null; nationality: string | null; residency: 'RESIDENT' | 'NON_RESIDENT'; vip: boolean; doNotRent?: boolean; stays?: number; matchedById?: boolean; companyId?: string | null }
const SOURCES = ['PHONE', 'WHATSAPP', 'WEBSITE', 'CORPORATE', 'TRAVEL_AGENT', 'OTA_BOOKING_COM', 'OTA_AIRBNB', 'OTA_AGODA', 'OTA_OTHER', 'OTHER'] as const;
const CHANNEL: Record<string, string> = { PHONE: 'PHONE', WHATSAPP: 'DIRECT', WEBSITE: 'DIRECT', CORPORATE: 'CORPORATE', TRAVEL_AGENT: 'AGENT', OTA_BOOKING_COM: 'OTA', OTA_AIRBNB: 'OTA', OTA_AGODA: 'OTA', OTA_OTHER: 'OTA', OTHER: 'DIRECT' };

/** A booking to copy: the new one starts from its guest, rooms, source, company, segment and notes, with dates the desk chooses. */
export interface CopyOf { id: string; confirmationNo: string; guest: GuestHit; source: string; companyId: string | null; agentId?: string | null; marketSegment: string | null; nights: number; adults: number; children: number; notes: string | null; lines: Array<{ roomTypeId: string; ratePlanId: string }> }

/** Quote → guest → book. The price shown is the one the server signed; the booking is refused if it changed. */
export function NewBooking({ initial, businessDate, today = businessDate, onClose, onOpenReservation, groupId, copyOf, forGuest }: { initial: { arrival: string; roomTypeId?: string }; businessDate: string; /** the day a guest who arrives now is booked from, when that is not the business date */ today?: string; onClose: () => void; onOpenReservation: (id: string) => void; groupId?: string; copyOf?: CopyOf; /** the guest the booking was started for */ forGuest?: GuestHit }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const [step, setStep] = useState<'search' | 'options' | 'guest' | 'confirm' | 'done'>('search');
  const [arrival, setArrival] = useState(initial.arrival); const [nights, setNights] = useState(copyOf?.nights ?? 1); const [roomsWanted, setRoomsWanted] = useState(copyOf ? Math.min(MAX_ROOMS, copyOf.lines.length) : 1); const [adults, setAdults] = useState(copyOf?.adults ?? 2); const [children, setChildren] = useState(copyOf?.children ?? 0);
  const fxList = useLive<{ base: string; items: Array<{ currency: string; status: string; today: { rate: string } | null }> }>(`${base}/currencies`, 300_000);      // the guest's currency (D6)
  const [showIn, setShowIn] = useState('');
  const names = useCompanyNames(); const mayChoose = can('company.choose') || can('company.view');
  const [companyId, setCompanyId] = useState((mayChoose && (copyOf ? copyOf.companyId : groupId ? null : forGuest?.companyId)) || '');      // the guest's own company fills in, so its rate shows
  useEffect(() => { if (names && companyId && !names.some((c) => c.id === companyId)) setCompanyId(''); }, [names, companyId]);      // archived since
  const companyName = names?.find((c) => c.id === companyId)?.name ?? '';
  const [meant, setMeant] = useState<GuestHit | null>(forGuest ?? null);      // the guest the prices are being looked up for
  const [agentId, setAgentId] = useState(copyOf?.agentId ?? ''); const [eta, setEta] = useState('');      // D5: the agent it comes through
  const [foreign, setForeign] = useState((copyOf?.guest ?? forGuest)?.residency === 'NON_RESIDENT'); const [source, setSource] = useState<(typeof SOURCES)[number]>((SOURCES as readonly string[]).includes(copyOf?.source ?? '') ? copyOf!.source as (typeof SOURCES)[number] : 'PHONE');
  const isOta = source.startsWith('OTA_');                                        // an OTA takes its own commission: no agent beside it
  const segments = useSegments(); const [segment, setSegment] = useState(copyOf?.marketSegment ?? '');        // '' = automatic: the server fills it in from the source, company or group
  const autoSeg = segments.data?.items.find((s) => s.code === autoSegment({ source, companyId: companyId || null, group: !!groupId }));
  const [options, setOptions] = useState<Option[]>([]); const [picks, setPicks] = useState<Record<string, number>>({});
  const [q, setQ] = useState(''); const [hits, setHits] = useState<GuestHit[]>([]); const [guest, setGuest] = useState<GuestHit | null>(null);
  const [nf, setNf] = useState({ fullName: '', phone: '', nationality: homeCountry() });
  const [hold, setHold] = useState(false); const [holdKind, setHoldKind] = useState<'half' | 'days' | 'date'>('half'); const [holdHalf, setHoldHalf] = useState(4); const [holdDays, setHoldDays] = useState(3); const [holdDate, setHoldDate] = useState(''); const [notes, setNotes] = useState(copyOf?.notes ?? ''); const [ext, setExt] = useState('');
  const holdLast = addDays(arrival, -1) < businessDate ? businessDate : addDays(arrival, -1); const holdUntil = holdDate || holdLast;     // default: keep it until the day before arrival
  const [result, setResult] = useState<{ id: string; confirmationNo: string; guarantee: { atRisk: boolean; depositRequired: Amount; deadline: string | null }; totalExTax: Amount; compliance?: Hit[] } | null>(null);
  const [neg, setNeg] = useState<Negotiation>(noNegotiation); const [nightPct, setNightPct] = useState<Record<string, string>>({});
  const [why, setWhy] = useState<DiscountWhy>(noWhy); const [discApproval, setDiscApproval] = useState<Approval | null>(null);
  const key = useMemo(newKey, []);
  const loyalty = useLive<{ programme: { active: boolean } | null }>(can('guest.view') ? '/v1/loyalty' : null, 300_000);
  const [memberNo, setMemberNo] = useState(''); const [member, setMember] = useState<QuotedMember | null>(null);
  const memberOk = /^[A-Za-z]{1,4}[0-9]{7}$/.test(memberNo.trim());
  const [promo, setPromo] = useState(''); const [holds, setHolds] = useState<Array<{ id: string; expiresAt: string }>>([]); const [waiting, setWaiting] = useState(false); const [waitDone, setWaitDone] = useState(false);
  const { busy, problem, run, clear } = useAction();
  const withStepUp = useStepUp();
  const lastBook = useState<{ g: { guestId?: string; guest?: Record<string, unknown> } } | null>(null);
  const departure = addDays(arrival, nights);
  const optKey = (o: Option) => `${o.roomType.id}-${o.plan.id}`;
  const rooms = options.filter((o) => (picks[optKey(o)] ?? 0) > 0 && o.quoteToken).map((o) => ({ o, n: picks[optKey(o)]! }));
  const roomCount = rooms.reduce((s, r) => s + r.n, 0);
  const totalOf = rooms.reduce((s, r) => s + Number(r.o.totalExTax.amount) * r.n, 0);
  const cur = rooms[0]?.o.totalExTax.currency ?? houseCurrency();
  const totalMoney = { amount: totalOf.toFixed(2), currency: cur } as Amount;
  const roomsLabel = rooms.map((r) => `${r.n} × ${r.o.roomType.name}`).join(', ');
  const bump = (o: Option, d: number) => setPicks((p) => { const k = optKey(o); const next = Math.max(0, Math.min(o.roomsLeft, (p[k] ?? 0) + d)); const total = Object.values({ ...p, [k]: next }).reduce((a, b) => a + b, 0); return total > MAX_ROOMS ? p : { ...p, [k]: next }; });

  const pct = (v: string) => Math.min(100, Math.max(0, Number(v) || 0));
  const quoteCore = (company = companyId) => ({ arrival, departure, adults, children, channel: CHANNEL[source], residency: foreign ? 'NON_RESIDENT' : 'RESIDENT', ...(company ? { companyId: company } : {}), ...(agentId && !isOta ? { agentId } : {}), ...(showIn ? { currency: showIn } : {}), ...(initial.roomTypeId ? { roomTypeId: initial.roomTypeId } : {}), ...(groupId ? { groupId } : {}),
    ...(promo.trim() ? { promoCode: promo.trim().toUpperCase() } : {}), ...(memberOk && !groupId ? { memberNo: memberNo.trim().toUpperCase() } : {}), ...agreedBody() });
  const quoteBody = () => ({ ...quoteCore(), ...(discApproval?.status === 'APPROVED' ? { approvalId: discApproval.id } : {}) });
  const negActive = Object.keys(negotiationParams(neg, arrival)).length > 0;
  const discountOn = rooms.some((r) => !r.o.promo && Number(r.o.discount ? (r.o.discount as { amount?: string }).amount ?? 0 : 0) > 0);     // a promotion code brings its own reason
  /** The same ways to give a special price as at the walk-in desk: a percentage off, an amount off or an agreed price, for the whole stay or only the first night. A percentage for particular nights is the alternative; the server works out the exact figures. */
  const agreedBody = (): Record<string, unknown> => {
    const n = negotiationParams(neg, arrival);
    if (Object.keys(n).length > 0) return n;
    return { discountPct: 0, nightDiscounts: Object.entries(nightPct).filter(([, v]) => v !== '').map(([date, v]) => ({ date, pct: pct(v) })) };
  };
  const search = async (company?: string) => {
    setPicks({});
    const r = await run(() => api<{ options: Option[]; member?: QuotedMember | null }>('POST', `${base}/quotes`, company === undefined ? quoteBody() : quoteCore(company)));
    if (r) {
      setOptions(r.options); setMember(r.member ?? null); setStep('options');
      if (copyOf) {                                     // a copy starts with the same rooms picked, where they are still free: same type and plan, else the same type
        const want: Record<string, number> = {};
        for (const l of copyOf.lines.slice(0, MAX_ROOMS)) {
          const o = r.options.find((x) => x.roomType.id === l.roomTypeId && x.plan.id === l.ratePlanId && x.bookable && x.quoteToken) ?? r.options.find((x) => x.roomType.id === l.roomTypeId && x.bookable && x.quoteToken);
          if (o && (want[optKey(o)] ?? 0) < o.roomsLeft) want[optKey(o)] = (want[optKey(o)] ?? 0) + 1;
        }
        setPicks(want);
      }
    }
  };
  // changing a discount re-prices the options a moment later, so what is shown is always what the server will sign
  const [repricing, setRepricing] = useState(false);
  useEffect(() => {
    if (step !== 'options') return;
    setRepricing(true);
    const h = setTimeout(() => { api<{ options: Option[] }>('POST', `${base}/quotes`, quoteBody()).then((r) => setOptions(r.options)).catch(() => setDiscApproval((a) => (a?.status === 'APPROVED' ? null : a))).finally(() => setRepricing(false)); }, 450);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [neg.kind, neg.scope, neg.value, nightPct, discApproval?.status === 'APPROVED' ? discApproval.id : '']);
  const stayDates = useMemo(() => Array.from({ length: nights }, (_, k) => addDays(arrival, k)), [arrival, nights]);
  useEffect(() => {
    if (step !== 'guest' || q.trim().length < 2) { setHits([]); return; }
    const h = setTimeout(() => { api<{ items: GuestHit[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(q.trim())}`).then((r) => setHits(r.items)).catch(() => setHits([])); }, 250);
    return () => clearTimeout(h);
  }, [q, step]);

  /** While the guest is being filled in, the picked rooms are held for a few minutes so another desk cannot sell them; going back or closing gives them up (A7). */
  const releaseHolds = () => { const ids = holds.map((h) => h.id); setHolds([]); for (const id of ids) void api('DELETE', `${base}/holds/${id}`).catch(() => undefined); };
  const holdRooms = async () => {
    if (groupId) return true;                                                     // a group's rooms are already held by its block
    const byType = new Map<string, number>(); for (const r of rooms) byType.set(r.o.roomType.id, (byType.get(r.o.roomType.id) ?? 0) + r.n);
    const made: Array<{ id: string; expiresAt: string }> = [];
    const ok = await run(async () => {
      try { for (const [roomTypeId, n] of byType) made.push(await api<{ id: string; expiresAt: string }>('POST', `${base}/holds`, { roomTypeId, arrival, departure, rooms: n })); return true; }
      catch (e) { for (const h of made) void api('DELETE', `${base}/holds/${h.id}`).catch(() => undefined); throw e; }
    });
    if (ok) setHolds(made);
    return !!ok;
  };
  const renewHolds = async () => { const r = await run(() => Promise.all(holds.map((h) => api<{ id: string; expiresAt: string }>('POST', `${base}/holds/${h.id}/renew`)))); if (r) setHolds(r); };
  const heldNote = holds.length > 0 && (
    <p className="okbox small" role="status">{t('hd.held', { time: new Date(holds.reduce((m, h) => (h.expiresAt < m ? h.expiresAt : m), holds[0]!.expiresAt)).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit' }) })} <button className="link small" onClick={renewHolds}>{t('hd.renew')}</button></p>);
  const book = async (g: { guestId?: string; guest?: Record<string, unknown> }, approval?: string) => {
    lastBook[1]({ g });
    const body = { ...g, source, lines: rooms.flatMap(({ o, n }) => Array.from({ length: n }, () => ({ quoteToken: o.quoteToken! }))), ...(holds.length ? { holdIds: holds.map((h) => h.id) } : {}), ...(hold ? { hold: holdKind === 'half' ? { minutes: holdHalf * 30 } : holdKind === 'days' ? { days: holdDays } : { untilDate: holdUntil } } : {}), ...(notes.trim() ? { notesInternal: notes.trim() } : {}), ...(ext.trim() ? { externalRef: ext.trim() } : {}), ...(segment ? { marketSegment: segment } : {}), ...(agentId && !isOta ? { agentId } : {}), ...(eta ? { expectedArrival: eta } : {}), ...(approval ? { complianceApproval: { reason: approval } } : {}), ...(discountOn ? { discountReason: whyBody(why) } : {}), ...(copyOf ? { copiedFrom: copyOf.id } : {}) };
    const call = () => api<NonNullable<typeof result>>('POST', groupId ? `${base}/groups/${groupId}/reservations` : `${base}/reservations`, body, { 'idempotency-key': key });
    const r = await run(() => (approval ? withStepUp(call) : call()));
    if (r) { setResult(r); setStep('done'); setHolds([]); }
  };
  const name = guest?.fullName ?? nf.fullName;
  /** The guest picked works for a company whose prices were not asked for: offered, never done unasked. */
  const theirs = guest?.companyId && guest.companyId !== companyId && !groupId && !isOta ? names?.find((c) => c.id === guest.companyId) ?? null : null;
  const showTheirs = async () => { releaseHolds(); setCompanyId(theirs!.id); setDiscApproval(null); setMeant(guest); setStep('options'); setOptions([]); await search(theirs!.id); };
  return (
    <Sheet title={copyOf ? t('copy.title', { no: copyOf.confirmationNo }) : t('bk.new')} onClose={() => { releaseHolds(); onClose(); }} sticky>
      {step === 'search' && (<>
        {copyOf && <p className="muted small">{t('copy.intro')}</p>}
        <div className="grid2"><label>{t('bk.arrival')}<input type="date" value={arrival} min={businessDate} onChange={(e) => setArrival(e.target.value)} dir="ltr" /></label><label>{t('bk.departure')}<input type="date" value={departure} min={addDays(arrival, 1)} onChange={(e) => { if (e.target.value) setNights(Math.min(60, Math.max(1, nightsBetween(arrival, e.target.value)))); }} dir="ltr" /></label></div>
        <div className="grid2"><label>{t('bk.nights')}<input type="number" min={1} max={60} value={nights} onChange={(e) => setNights(Math.max(1, Number(e.target.value) || 1))} dir="ltr" /></label></div>
        <p className="muted small">{shortDate(arrival, locale)} → {shortDate(departure, locale)}</p>
        {arrival < today && <p className="warnbox small" role="status">{t('bk.lastNight', { date: shortDate(arrival, locale), today: shortDate(today, locale) })}</p>}
        <fieldset className="card inner stack"><legend>{t('bk.group')}</legend>
          <label>{t('bk.groupRooms')}<input type="number" min={1} max={MAX_ROOMS} value={roomsWanted} onChange={(e) => setRoomsWanted(Math.max(1, Math.min(MAX_ROOMS, Number(e.target.value) || 1)))} dir="ltr" /></label>
          <p className="muted small">{t('bk.groupHelp', { max: MAX_ROOMS })}</p></fieldset>
        <div className="grid2"><label>{t('d.adults')}<input type="number" min={1} max={10} value={adults} onChange={(e) => setAdults(Math.max(1, Number(e.target.value) || 1))} dir="ltr" /></label><label>{t('d.children')}<input type="number" min={0} max={10} value={children} onChange={(e) => setChildren(Math.max(0, Number(e.target.value) || 0))} dir="ltr" /></label></div>
        <label>{t('bk.source')}<select value={source} onChange={(e) => setSource(e.target.value as typeof source)}>{SOURCES.map((s) => <option key={s} value={s}>{t(`src.${s}` as Key)}</option>)}</select></label>
        <CompanyField names={names} value={companyId} onChange={setCompanyId} />
        {!isOta && <AgentField value={agentId} onChange={setAgentId} />}
        {segments.data && segments.data.items.length > 0 && <label>{t('seg.label')}<select value={segment} onChange={(e) => setSegment(e.target.value)}>
          <option value="">{autoSeg ? t('seg.auto', { name: segName(autoSeg, locale) }) : t('seg.notRecorded')}</option>
          {segments.data.items.map((s) => <option key={s.code} value={s.code}>{segName(s, locale)}</option>)}</select>
          <span className="muted small">{t('seg.autoHelp')}</span></label>}
        <label className="check"><input type="checkbox" checked={foreign} onChange={(e) => setForeign(e.target.checked)} /> {t('bk.foreign')}</label>
        {fxList.data && fxList.data.items.some((c) => c.status === 'ACTIVE') && <label>{t('fx.showIn')}<select value={showIn} onChange={(e) => setShowIn(e.target.value)}>
          <option value="">{fxList.data.base}</option>
          {fxList.data.items.filter((c) => c.status === 'ACTIVE').map((c) => <option key={c.currency} value={c.currency} disabled={!c.today}>{c.today ? c.currency : t('fx.noRate', { cur: c.currency })}</option>)}</select>
          {showIn && <span className="muted small">{t('fx.billNote', { base: fxList.data.base, cur: showIn })}</span>}</label>}
        {!groupId && <label>{t('promo.enter')} ({t('common.optional')})<input value={promo} maxLength={24} dir="ltr" onChange={(e) => setPromo(e.target.value.toUpperCase())} /></label>}
        {!groupId && loyalty.data?.programme?.active && <label>{t('nb.memberNo')} ({t('common.optional')})<input value={memberNo} maxLength={11} dir="ltr" aria-describedby="nb-member-help" onChange={(e) => setMemberNo(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))} />
          <span className="muted small" id="nb-member-help">{t('nb.memberHelp')}</span></label>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy} onClick={() => void search()}>{t('bk.search')}</button></div>
      </>)}

      {step === 'options' && (<>
        <p className="muted small">{shortDate(arrival, locale)} → {shortDate(departure, locale)} · {t('d.nights', { n: nights })} · {adults} {t('d.adults')} · {t('bk.exTaxNote')}</p>
        {member && <p className="okbox small" role="status" data-quoted-member={member.memberNo}>{t('nb.memberFor', { name: member.name, no: member.memberNo, tier: locale === 'ur' && member.tier.nameUr ? member.tier.nameUr : member.tier.name })}</p>}
        <fieldset className="guestcard"><legend>{t('bk.discounts')}</legend>
          <p className="muted small">{t('bk.discountsHint')}</p>
          <NegotiateBox value={neg} onChange={(n) => { setNeg(n); }} />
          <h4>{t('bk.nightsOnly')}</h4><p className="muted small">{negActive ? t('bk.nightsIgnored') : t('bk.nightsHint')}</p>
          <div className="nightpct">{stayDates.map((d) => (
            <label key={d}>{shortDate(d, locale)}<input type="number" min={0} max={100} step={0.5} inputMode="decimal" dir="ltr" aria-label={`${t('bk.discOn')} ${shortDate(d, locale)} (%)`} value={nightPct[d] ?? ''} placeholder="0" disabled={negActive} onChange={(e) => setNightPct({ ...nightPct, [d]: e.target.value })} /></label>))}
          </div>
          {repricing && <p className="muted small" aria-live="polite">{t('bk.repricing')}</p>}
          {(negActive || Object.values(nightPct).some((v) => v !== '')) && <DiscountReasonField value={why} onChange={setWhy} />}
        </fieldset>
        {companyName && options.length > 0 && !options.some((o) => o.plan.companyRate) && <p className="muted small" role="status">{t('nb.noCompanyRate', { company: companyName })}</p>}
        {options.length === 0 && <p className="warnbox">{t('bk.noRooms')}</p>}
        {options.length === 0 && !groupId && (waitDone ? <p className="okbox" role="status">{t('wl.added')}</p> : waiting
          ? <WaitlistForm initial={{ arrival, nights, adults, children, foreign, roomTypeId: initial.roomTypeId }} onDone={() => { setWaiting(false); setWaitDone(true); }} onCancel={() => setWaiting(false)} />
          : <div className="actions"><button onClick={() => setWaiting(true)}>{t('wl.putOn')}</button></div>)}
        {roomsWanted > 1 && options.length > 0 && <p className={roomCount === roomsWanted ? 'okbox' : 'warnbox'} role="status">{t('bk.groupPick', { want: roomsWanted, have: roomCount })}</p>}
        {options.map((o) => (
          <div key={`${o.roomType.id}-${o.plan.id}`} className="card inner stack">
            <div className="row between"><strong>{o.roomType.name}</strong><span className="muted small">{o.plan.name}{o.promo ? <> · <Badge tone="neutral">{t('promo.applied', { code: o.promo.code })}</Badge></> : null}{o.plan.companyRate && <> · <Badge tone="neutral">{t('nb.companyRate', { company: companyName })}</Badge></>}</span></div>
            <div className="row between"><span className="big">{money(o.pricesIncludeTax && o.totalIncTax ? o.totalIncTax : o.totalExTax)}</span><Badge tone="neutral">{t('bk.left', { n: o.roomsLeft })}</Badge></div>
            {o.inCurrency && <p className="small fxline"><span dir="ltr">{t('fx.about', { amount: money({ amount: o.pricesIncludeTax ? o.inCurrency.totalIncTax : o.inCurrency.totalExTax, currency: o.inCurrency.currency }) })}</span> <span className="muted">{t('fx.at', { rate: o.inCurrency.rate, base: o.inCurrency.base, cur: o.inCurrency.currency, date: shortDate(o.inCurrency.date, locale) })}</span></p>}
            {o.pricesIncludeTax && <p className="small muted">{t('tx.inclQuote')}</p>}
            {o.plan.includes?.length ? <p className="small">{t('pk.includes')}: {o.plan.includes.join(', ')}{o.plan.excludes?.length ? <span className="muted"> · {t('pk.excludes')}: {o.plan.excludes.join(', ')}</span> : null}</p> : null}
            <table className="nighttable small"><thead><tr><th scope="col">{t('bk.night')}</th><th scope="col">{t('bk.rate')}</th><th scope="col">{t('bk.discount')}</th><th scope="col">{t('bk.youCharge')}</th></tr></thead>
              <tbody>{o.nights.map((n) => <tr key={n.date}><th scope="row">{shortDate(n.date, locale)}</th><td><span dir="ltr">{money({ amount: n.total, currency: o.totalExTax.currency })}</span>{n.rules?.map((r) => {      // pricing rules (D6): what moved this night's price
                const change = `${r.change.startsWith('-') ? '−' : '+'}${money({ amount: r.change.replace('-', ''), currency: o.totalExTax.currency })}`;
                return <div key={r.name} className="muted">{r.occupancyPct !== undefined ? t('prl.nightOcc', { name: r.name, change, pct: String(r.occupancyPct) }) : t('prl.night', { name: r.name, change })}</div>; })}</td><td dir="ltr">{n.discountPct > 0 ? `−${n.discountPct}%` : '—'}</td><td dir="ltr"><strong>{money({ amount: n.payable, currency: o.totalExTax.currency })}</strong></td></tr>)}</tbody></table>
            {!o.bookable && Number((o.discount as { amount?: string } | null)?.amount ?? 0) > 0 ? <ApprovalAsk quote={quoteCore()} roomTypeId={o.roomType.id} planId={o.plan.id} rooms={Math.max(1, picks[optKey(o)] ?? 1)} why={why} approval={discApproval} onChange={setDiscApproval} /> : !o.bookable && <p className="warnbox small">{t('bk.needsApproval')}</p>}
            {o.taxes && o.taxes.length > 0 && o.taxTotal && o.totalIncTax && <div className="small">{o.taxes.map((x) => <div key={x.code + x.ratePercent} className="row between muted"><span>{x.code} {x.ratePercent}%</span><span dir="ltr">{money(x.tax)}</span></div>)}<div className="row between"><strong>{t('bk.totalIncTax')}</strong><strong>{money(o.totalIncTax)}</strong></div></div>}
            {o.depositDue.amount !== '0.00' && <p className="small">{t('bk.deposit')}: {money(o.depositDue)}</p>}
            <ul className="small muted">{policyLines(t, o.policy).map((l) => <li key={l}>{l}</li>)}</ul>
            <div className="row stepper" role="group" aria-label={`${o.roomType.name}: ${t('bk.roomsOf')}`}>
              <button type="button" aria-label={t('bk.fewer')} disabled={!o.bookable || (picks[optKey(o)] ?? 0) === 0} onClick={() => bump(o, -1)}>−</button>
              <strong dir="ltr" aria-live="polite">{picks[optKey(o)] ?? 0}</strong>
              <button type="button" aria-label={t('bk.more')} disabled={!o.bookable || repricing || (picks[optKey(o)] ?? 0) >= o.roomsLeft || roomCount >= MAX_ROOMS} onClick={() => bump(o, 1)}>+</button>
            </div>
          </div>
        ))}
        {roomCount > 0 && <div className="card inner row between"><span><strong>{roomsLabel}</strong><br /><span className="muted small">{money(totalMoney)} {t('d.exTax')}</span></span><button className="primary" disabled={repricing || (discountOn && !why.code)} onClick={async () => { clear(); if (await holdRooms()) setStep('guest'); }}>{t('bk.continueN', { n: roomCount })}</button></div>}
        {options.length > 0 && <ErrorLine code={problem?.code} detail={problem?.detail} />}
        {options.length > 0 && <p className="muted small">{t('bk.groupHint', { max: MAX_ROOMS })}</p>}
        <div className="actions"><button onClick={() => setStep('search')}>{t('common.back')}</button></div>
      </>)}

      {step === 'guest' && roomCount > 0 && (<>
        <p className="muted small">{roomsLabel} · {money(totalMoney)}</p>
        {heldNote}
        {member && <div className="actions"><button className="primary" disabled={(member.residency === 'NON_RESIDENT') !== foreign} title={(member.residency === 'NON_RESIDENT') !== foreign ? t('bk.residencyMismatch') : undefined}
          onClick={() => { setGuest({ id: member.guestId, fullName: member.name, phone: null, email: null, nationality: null, residency: member.residency, vip: false }); setStep('confirm'); clear(); }}>{t('nb.bookMember', { name: member.name, no: member.memberNo })}</button></div>}
        {copyOf && (copyOf.guest.residency === 'NON_RESIDENT') === foreign && <div className="actions"><button className="primary" onClick={() => { setGuest(copyOf.guest); setStep('confirm'); clear(); }}>{t('copy.sameGuest', { name: copyOf.guest.fullName })}</button></div>}
        {copyOf && <h3>{t('copy.otherGuest')}</h3>}
        {meant && <><div className="actions"><button className="primary" disabled={(meant.residency === 'NON_RESIDENT') !== foreign} title={(meant.residency === 'NON_RESIDENT') !== foreign ? t('bk.residencyMismatch') : undefined} onClick={() => { setGuest(meant); setStep('confirm'); clear(); }}>{t('nwg.bookFor', { name: meant.fullName })}</button></div><h3>{t('nwg.otherGuest')}</h3></>}
        <label>{t('bk.findGuest')}<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('bk.findGuestHint')} autoFocus={!copyOf && !meant} /></label>
        {hits.length > 0 && <ul className="plain">{hits.map((h) => <li key={h.id}><button className="wide pick" disabled={(h.residency === 'NON_RESIDENT') !== foreign} title={(h.residency === 'NON_RESIDENT') !== foreign ? t('bk.residencyMismatch') : undefined} onClick={() => { setGuest(h); setStep('confirm'); clear(); }}><strong>{h.fullName}{h.vip ? ' ★' : ''}</strong> <span className="muted small">{h.phone ?? ''} {h.nationality ?? ''}</span>{h.matchedById && <> <Badge tone="neutral">{t('wi.byId')}</Badge></>}{!!h.stays && <span className="muted small"> · {t('wi.stays', { n: h.stays })}</span>}</button></li>)}</ul>}
        <h3>{t('bk.newGuest')}</h3>
        <label>{t('ci.name')}<input value={nf.fullName} onChange={(e) => setNf({ ...nf, fullName: e.target.value })} /></label>
        <div className="grid2"><label>{t('bk.phone')}<input value={nf.phone} onChange={(e) => setNf({ ...nf, phone: e.target.value })} dir="ltr" inputMode="tel" /></label><label>{t('ci.nationality')}<input value={nf.nationality} maxLength={2} onChange={(e) => setNf({ ...nf, nationality: e.target.value.toUpperCase() })} dir="ltr" /></label></div>
        {(nf.nationality.trim().toUpperCase() !== homeCountry() && nf.nationality.trim() !== '') !== foreign && <p className="warnbox small">{t('bk.residencyMismatch')}</p>}
        <div className="actions"><button className="primary" disabled={nf.fullName.trim().length < 2 || (nf.nationality.trim().toUpperCase() !== homeCountry() && nf.nationality.trim() !== '') !== foreign} onClick={() => { setGuest(null); setStep('confirm'); clear(); }}>{t('bk.useNew')}</button><button onClick={() => { releaseHolds(); setStep('options'); }}>{t('common.back')}</button></div>
      </>)}

      {step === 'confirm' && roomCount > 0 && (<>
        {heldNote}
        <div className="card inner"><strong>{guest ? guest.fullName : nf.fullName}</strong><p className="muted small">{roomsLabel} · {shortDate(arrival, locale)} → {shortDate(departure, locale)} · <strong>{money(totalMoney)}</strong> {t('d.exTax')}</p></div>
        {theirs && <Banner level="INFO" title={t('nb.worksFor', { name: guest!.fullName, company: theirs.name })} action={<button onClick={() => void showTheirs()}>{t('nb.showCompany', { company: theirs.name })}</button>}>{t('nb.worksForText')}</Banner>}
        <label className="check"><input type="checkbox" checked={hold} onChange={(e) => setHold(e.target.checked)} /> {t('bk.hold')}</label>
        {hold && (
          <div className="grid2">
            <label>{t('bk.holdFor')}<select value={holdKind} onChange={(e) => setHoldKind(e.target.value as typeof holdKind)}><option value="half">{t('bk.holdHalf')}</option><option value="days">{t('bk.holdDays')}</option><option value="date">{t('bk.holdDate')}</option></select></label>
            {holdKind === 'half' && <label>{t('bk.holdHalfCount')}<select value={holdHalf} onChange={(e) => setHoldHalf(Number(e.target.value))}>{[1, 2, 3, 4, 6, 8, 12, 16, 24, 36, 48].map((n) => <option key={n} value={n}>{n % 2 ? `${Math.floor(n / 2)}½` : n / 2} {t('bk.hours')}</option>)}</select></label>}
            {holdKind === 'days' && <label>{t('bk.holdDaysCount')}<input type="number" min={1} max={30} value={holdDays} onChange={(e) => setHoldDays(Math.min(30, Math.max(1, Math.floor(Number(e.target.value)) || 1)))} dir="ltr" /></label>}
            {holdKind === 'date' && <label>{t('bk.holdUntil')}<input type="date" min={businessDate} max={holdLast} value={holdUntil} onChange={(e) => setHoldDate(e.target.value)} dir="ltr" /></label>}
          </div>
        )}
        {hold && <p className="muted small">{t('bk.holdNote')}</p>}
        <label>{t('eta.label')} ({t('common.optional')})<input type="time" value={eta} onChange={(e) => setEta(e.target.value)} dir="ltr" /></label>
        <label>{t('bk.extRef')} ({t('common.optional')})<input value={ext} onChange={(e) => setExt(e.target.value)} dir="ltr" /></label>
        <label>{t('common.note')} ({t('common.optional')})<input value={notes} onChange={(e) => setNotes(e.target.value)} /></label>
        <ReferenceProblem problem={problem?.code === 'DUPLICATE_GUEST' ? null : problem} onOpen={onOpenReservation} />
        <ApprovalBox problem={problem} busy={busy} onApprove={(reason) => lastBook[0] && void book(lastBook[0].g, reason)} />
        {problem?.code === 'DUPLICATE_GUEST' && <DuplicateChoice onUse={(g) => { setGuest(g); clear(); void book({ guestId: g.id }); }} onForce={() => void book({ guest: { fullName: nf.fullName.trim(), phone: nf.phone.trim() || undefined, nationality: nf.nationality.toUpperCase() || 'PK', allowDuplicate: true } })} base={base} phone={nf.phone} name={nf.fullName} />}
        <div className="actions"><button className="primary" disabled={busy} onClick={() => (guest ? book({ guestId: guest.id }) : book({ guest: { fullName: nf.fullName.trim(), ...(nf.phone.trim() ? { phone: nf.phone.trim() } : {}), nationality: nf.nationality.toUpperCase() || 'PK' } }))}>{hold ? t('bk.holdBtn') : t('bk.confirmBtn')}</button><button onClick={() => setStep('guest')}>{t('common.back')}</button></div>
      </>)}

      {step === 'done' && result && (<>
        <p className="ok big" role="status">✓ {result.confirmationNo}</p>
        <p>{name} · {money(result.totalExTax)} {t('d.exTax')}</p>
        <ComplianceNotes hits={result.compliance ?? []} />
        {result.guarantee.atRisk && <p className="warnbox">⚠ {t('rs.atRisk')} · {t('rs.depositNeeded')}: {money(result.guarantee.depositRequired)}</p>}
        <details open className="block"><summary>{t('wa.title')}</summary><GuestMessage reservationId={result.id} event="RESERVATION_CONFIRMED" /></details>
        <div className="actions">
          <button className="primary" onClick={() => onOpenReservation(result.id)}>{t('bk.open')}</button>
          <button onClick={onClose}>{t('common.close')}</button>
        </div>
      </>)}
      {busy && step !== 'search' && <Spinner />}
    </Sheet>
  );
}

/** The server found someone with the same phone or email. Use that person, or confirm it really is a different guest. */
function DuplicateChoice({ onUse, onForce, base, phone, name }: { onUse: (g: GuestHit) => void; onForce: () => void; base: string; phone: string; name: string }) {
  const { t } = useT();
  const [cands, setCands] = useState<GuestHit[]>([]);
  useEffect(() => { api<{ items: GuestHit[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(phone || name)}`).then((r) => setCands(r.items)).catch(() => undefined); }, [phone, name, base]);
  return (
    <div className="warnbox stack"><strong>{t('bk.dupTitle')}</strong>
      <ul className="plain">{cands.map((c) => <li key={c.id}><button className="wide pick" onClick={() => onUse(c)}>{c.fullName} <span className="muted small">{c.phone}</span></button></li>)}</ul>
      <button onClick={onForce}>{t('bk.dupForce')}</button></div>
  );
}
