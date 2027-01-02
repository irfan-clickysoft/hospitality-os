import { useEffect, useMemo, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, money, newKey, nightsBetween, shortDate } from '../lib/format.js';
import { checkOccupant, hasErrors } from '../lib/occupants.js';
import { useAuth, useLive } from '../state.js';
import { Banner } from '../ui/ds.js';
import { ErrorLine, Sheet, hkNotReady } from '../ui/kit.js';
import { useStepUp } from '../lib/stepup.js';
import { ApprovalBox } from './ComplianceBits.js';
import { AgentField } from './AgentPicker.js';
import { CompanyField, useCompanyNames } from './CompanyPicker.js';
import { PurposeField } from './RegExtras.js';
import { ApprovalAsk, DiscountReasonField, noWhy, whyBody, type Approval, type DiscountWhy } from './DiscountApproval.js';
import { NegotiateBox, negotiationParams, noNegotiation, type Negotiation } from './Negotiate.js';
import { RoomPicker } from './RoomPicker.js';
import { blankOccupant, OccupantsForm, occupantBody, type Occupant } from './CheckInSheet.js';
import type { Matrix } from '../lib/occupants.js';
import type { Amount, RackData } from './types.js';
import { homeCountry, usualId } from '../lib/home.js';

interface PlanOption { roomType: { id: string }; plan: { id: string; name: string; mealPlan: string; companyRate?: boolean }; totalExTax: Amount; subtotal: Amount; bookable: boolean; quoteToken: string | null; discount: { pct: number; amount: string } | null }
interface Known { id: string; fullName: string; phone: string | null; nationality: string | null; residency: 'RESIDENT' | 'NON_RESIDENT'; vip: boolean; doNotRent: boolean; stays?: number; lastStay: string | null; matchedById: boolean; companyId?: string | null }

/** A guest at the desk with no booking: find them if they have stayed before, price it, book it and check them in as one step. */
export function WalkIn({ businessDate, arrivalDate, onClose, onOpenReservation, forGuest }: { /** the guest it was started for, from Guests */ forGuest?: Omit<Known, 'stays' | 'lastStay' | 'matchedById' | 'doNotRent'> & { doNotRent?: boolean }; businessDate: string; /** the day a guest who arrives now is booked from: today, also while last night's night audit has not been run */ arrivalDate: string; onClose: () => void; onOpenReservation: (id: string) => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  // while last night's audit is late the guest is booked from today; the desk may still say they came in last night, when the entry is made in the morning
  const [came, setCame] = useState<string | null>(null);
  // last night at the earliest: a guest who came on an earlier day is a booking, not a walk-in, even while several audits are still to be run
  const earliest = addDays(arrivalDate, -1) > businessDate ? addDays(arrivalDate, -1) : businessDate;
  const arrival = came && came >= earliest && came <= arrivalDate ? came : arrivalDate;
  const rack = useLive<RackData>(`${base}/rack?days=1&from=${arrival}`, 30_000);
  const matrix = useLive<Matrix>(`${base}/registration/requirements`, 600_000).data;
  const key = useMemo(newKey, []);
  const [typeId, setTypeId] = useState(''); const [nights, setNights] = useState(1); const [adults, setAdults] = useState(2); const [children, setChildren] = useState(0); const [extraBeds, setExtraBeds] = useState(0); const [foreign, setForeign] = useState(false);
  const [planId, setPlanId] = useState(''); const [neg, setNeg] = useState<Negotiation>(noNegotiation); const [why, setWhy] = useState<DiscountWhy>(noWhy); const [approval, setApproval] = useState<Approval | null>(null);
  const names = useCompanyNames(); const [companyId, setCompanyId] = useState('');
  const company = names?.find((c) => c.id === companyId) ?? null;      // one archived since, or no right to choose one: none
  /** Another company has other rates: its own is taken first, and an approval given for the old price no longer counts. */
  const forCompany = (id: string) => { setCompanyId(id); setPlanId(''); setApproval(null); };
  const [purpose, setPurpose] = useState(''); const [agentId, setAgentId] = useState('');
  const [room, setRoom] = useState<{ id: string; hk: string } | null>(null); const [override, setOverride] = useState(false);   // no choice: the first clean, free room of the type
  const [name, setName] = useState(''); const [phone, setPhone] = useState(''); const [occ, setOcc] = useState<Occupant[]>([blankOccupant('', false)]);
  const [options, setOptions] = useState<PlanOption[]>([]); const [done, setDone] = useState<{ id: string; confirmationNo: string } | null>(null);
  const [known, setKnown] = useState<Known | null>(null); const [q, setQ] = useState(''); const [hits, setHits] = useState<Known[]>([]); const [searched, setSearched] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const { busy, problem, run } = useAction();
  const withStepUp = useStepUp();
  const types = rack.data?.roomTypes ?? [];
  const free = (id: string) => (types.find((x) => x.id === id)?.availability[0]?.available ?? 0);
  useEffect(() => { if (!typeId && types[0]) setTypeId((types.find((x) => free(x.id) > 0) ?? types[0]).id); }, [types]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setRoom(null); setOverride(false); }, [typeId, nights, arrival]);
  useEffect(() => { setOcc((o) => o.map((x, i) => (i === 0 ? { ...x, fullName: name } : x))); }, [name]);
  useEffect(() => { setOcc((o) => o.map((x, i) => (i === 0 ? { ...x, idType: usualId(foreign), nationality: foreign ? '' : homeCountry() } : x))); }, [foreign]);

  // returning guests: any part of the name, a phone number, a CNIC or a passport
  useEffect(() => {
    const text = q.trim();
    if (known || text.length < 3) { setHits([]); setSearched(false); return; }
    let dead = false;
    const h = setTimeout(() => { api<{ items: Known[] }>('GET', `/v1/guests/search?q=${encodeURIComponent(text)}`).then((r) => { if (!dead) { setHits(r.items); setSearched(true); } }).catch(() => { if (!dead) { setHits([]); setSearched(true); } }); }, 300);
    return () => { dead = true; clearTimeout(h); };
  }, [q, known]);
  const pick = (g: Known) => { setKnown(g); setName(g.fullName); setPhone(g.phone ?? ''); setForeign(g.residency === 'NON_RESIDENT'); setQ(''); setHits([]); forCompany(g.companyId ?? ''); if (g.nationality) setOcc((o) => o.map((x, i) => (i === 0 ? { ...x, nationality: g.nationality! } : x))); };
  useEffect(() => { if (forGuest) pick({ ...forGuest, doNotRent: forGuest.doNotRent ?? false, lastStay: null, matchedById: false }); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const clearKnown = () => { if (known?.companyId && known.companyId === companyId) forCompany(''); setKnown(null); };

  const negQ = JSON.stringify(negotiationParams(neg, arrival));
  const quoteCore = () => ({ arrival, departure: addDays(arrival, nights), adults, children, extraBeds, channel: 'WALKIN', residency: foreign ? 'NON_RESIDENT' : 'RESIDENT', roomTypeId: typeId, ...(company ? { companyId: company.id } : {}), ...(JSON.parse(negQ) as object) });
  useEffect(() => { setPlanId(''); }, [company?.id]);      // the names can arrive after the first price: the company's own rate is then taken first
  const quoteBody = () => ({ ...quoteCore(), ...(approval?.status === 'APPROVED' ? { approvalId: approval.id } : {}) });
  useEffect(() => {
    if (!typeId) return;
    let dead = false;
    const h = setTimeout(() => {
      api<{ options: PlanOption[] }>('POST', `${base}/quotes`, quoteBody())
        .then((r) => { if (dead) return; setOptions(r.options); setPlanId((cur) => (r.options.some((x) => x.plan.id === cur) ? cur : r.options.find((x) => x.bookable && x.plan.companyRate)?.plan.id ?? r.options.find((x) => x.bookable)?.plan.id ?? r.options[0]?.plan.id ?? '')); }).catch(() => { if (!dead) { setOptions([]); setApproval((a) => (a?.status === 'APPROVED' ? null : a)); } });
    }, neg.kind === 'none' ? 0 : 400);
    return () => { dead = true; clearTimeout(h); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typeId, nights, adults, children, extraBeds, foreign, base, arrival, negQ, company?.id, approval?.status === 'APPROVED' ? approval.id : '']);
  const chosen = options.find((x) => x.plan.id === planId) ?? null;
  const discountOn = !!chosen && Number(chosen.discount?.amount ?? 0) > 0;

  const roomRow = room ? rack.data?.rooms.find((x) => x.id === room.id) : undefined;
  const notReady = !!room && hkNotReady(room.hk);
  const errors = occ.map((o, i) => checkOccupant(o, i, foreign, arrival));
  const submit = async (approval?: string) => {
    if (!approval) {
      setAttempted(true);
      if (name.trim().length < 2 || hasErrors(errors)) { window.setTimeout(() => (document.querySelector('.sheet [aria-invalid="true"]') as HTMLElement | null)?.focus(), 30); return; }
    }
    const body = { ...(known ? { guestId: known.id } : { guest: { fullName: name.trim(), ...(phone.trim() ? { phone: phone.trim() } : {}), nationality: foreign ? (occ[0]?.nationality || 'XX') : homeCountry() } }),
      roomTypeId: typeId, nights, ...(arrival < arrivalDate ? { arrival } : {}), adults, children, extraBeds, ...(planId ? { ratePlanId: planId } : {}), ...(room ? { roomId: room.id, allowNotReady: notReady && override } : {}), occupants: occ.map((o, i) => occupantBody(o, i === 0)), ...(company ? { companyId: company.id } : {}), ...(agentId ? { agentId } : {}), ...(purpose.trim() ? { purposeOfVisit: purpose.trim() } : {}), ...(approval ? { complianceApproval: { reason: approval } } : {}) };
    // a negotiated price: price it again now (the signed quote lasts only a few minutes) and book at exactly that
    const call = async () => {
      let quoteToken: string | undefined;
      if (negQ !== '{}') { const fresh = await api<{ options: PlanOption[] }>('POST', `${base}/quotes`, quoteBody()); const o = fresh.options.find((x) => x.plan.id === planId) ?? fresh.options[0]; if (!o?.quoteToken) throw new ApiError(403, 'APPROVAL_REQUIRED', t('ng.needsApproval')); quoteToken = o.quoteToken; }
      return api<{ id: string; confirmationNo: string }>('POST', `${base}/front-desk/walk-ins`, { ...body, ...(quoteToken ? { quoteToken } : {}), ...(discountOn ? { discountReason: whyBody(why) } : {}) }, { 'idempotency-key': key });
    };
    const r = await run(() => (approval || (notReady && override) ? withStepUp(call) : call()));
    if (r) setDone(r);
  };
  const stepper = (label: string, value: number, set: (n: number) => void, min: number, max: number) => <label>{label}<input type="number" min={min} max={max} value={value} onChange={(e) => set(Math.min(max, Math.max(min, Math.floor(Number(e.target.value)) || min)))} dir="ltr" /></label>;
  return (
    <Sheet title={t('wi.title')} onClose={onClose} sticky>
      {done ? (<><p className="ok big" role="status">✓ {done.confirmationNo}</p><div className="actions"><button className="primary" onClick={() => onOpenReservation(done.id)}>{t('bk.open')}</button><button onClick={onClose}>{t('common.close')}</button></div></>) : (<>
        {known ? (
          <div className="card inner stack" role="status">
            <div className="row between"><strong>{known.fullName}{known.vip ? ' ★' : ''}</strong><button className="link" onClick={clearKnown}>{t('wi.notThem')}</button></div>
            <p className="muted small">{known.stays === undefined ? t('wi.onFile') : <>{t('wi.returning')} · {known.stays > 0 ? t('wi.stays', { n: known.stays }) : t('wi.noStays')}</>}{known.lastStay ? ` · ${t('wi.last')} ${shortDate(known.lastStay, locale)}` : ''}{known.phone ? ` · ${known.phone}` : ''}</p>
            {known.doNotRent && <Banner level="BLOCKER" title={t('bl.GUEST_FLAGGED')}>{t('bl.d.GUEST_FLAGGED')}</Banner>}
          </div>
        ) : (
          <div className="stack">
            <label>{t('wi.find')}<input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('wi.findHint')} autoComplete="off" /></label>
            {hits.length > 0 && <ul className="plain" aria-label={t('wi.results')}>{hits.map((g) => <li key={g.id}><button className="wide pick" onClick={() => pick(g)}><strong>{g.fullName}</strong> <span className="muted small">{[g.phone, g.nationality, (g.stays ?? 0) > 0 ? t('wi.stays', { n: g.stays ?? 0 }) : null, g.matchedById ? t('wi.byId') : null].filter(Boolean).join(' · ')}</span></button></li>)}</ul>}
            {searched && hits.length === 0 && <p className="muted small">{t('wi.noMatch')}</p>}
          </div>
        )}
        <label>{t('wi.type')}<select value={typeId} onChange={(e) => setTypeId(e.target.value)}>{types.map((x) => <option key={x.id} value={x.id} disabled={free(x.id) <= 0}>{x.name} ({t('bk.left', { n: free(x.id) })})</option>)}</select></label>
        <div className="grid2"><label>{t('bk.arrival')}{businessDate < arrivalDate ? <input type="date" value={arrival} min={earliest} max={arrivalDate} onChange={(e) => { setCame(e.target.value || null); setApproval(null); }} dir="ltr" /> : <input type="date" value={arrival} readOnly disabled dir="ltr" />}</label><label>{t('bk.departure')}<input type="date" value={addDays(arrival, nights)} min={addDays(arrival, 1)} max={addDays(arrival, 30)} onChange={(e) => { if (e.target.value) setNights(Math.min(30, Math.max(1, nightsBetween(arrival, e.target.value)))); }} dir="ltr" /></label></div>
        {businessDate < arrivalDate && <p className={arrival < arrivalDate ? 'warnbox small' : 'hint'} role="status">{t(arrival < arrivalDate ? 'wi.cameEarlier' : 'wi.lateRun', { date: shortDate(arrival < arrivalDate ? arrival : businessDate, locale), today: shortDate(arrivalDate, locale), night: shortDate(earliest, locale) })}</p>}
        <div className="grid2">{stepper(t('bk.nights'), nights, setNights, 1, 30)}{stepper(t('d.adults'), adults, setAdults, 1, 6)}{stepper(t('d.children'), children, setChildren, 0, 6)}{stepper(t('wi.mattress'), extraBeds, setExtraBeds, 0, 3)}</div>
        <p className="muted small">{t('wi.mattressHint')}</p>
        <div className="stack" role="group" aria-label={t('wi.room')}>
          <div className="row between"><strong>{t('wi.room')}</strong>{room && <button className="link" onClick={() => { setRoom(null); setOverride(false); }}>{t('wi.roomAny')}</button>}</div>
          <p className="muted small">{room ? t('wi.roomChosen', { room: roomRow ? `${roomRow.number}${roomRow.floor ? ` · ${roomRow.floor}` : ''}` : '' }) : t('wi.roomAuto')}</p>
          {typeId && <RoomPicker key={`${typeId}:${arrival}:${nights}`} roomTypeId={typeId} arrival={arrival} departure={addDays(arrival, nights)} value={room?.id ?? null} onChange={(id, hk) => { setRoom({ id, hk }); setOverride(false); }} />}
          {notReady && <Banner level={can('frontdesk.override_room') ? 'ACTION' : 'BLOCKER'} title={t('wi.roomNotReady', { room: roomRow?.number ?? '' })}>
            <p>{room!.hk === 'CLEANING' ? t('ci.cleaning') : t('ci.dirty')}</p>
            {can('frontdesk.override_room') ? <label className="check"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> {t('ci.notReady')}</label> : <p className="small muted">{t('ci.overrideManager')}</p>}
          </Banner>}
        </div>
        <label className="check"><input type="checkbox" checked={foreign} onChange={(e) => setForeign(e.target.checked)} /> {t('bk.foreign')}</label>
        <CompanyField names={names} value={company?.id ?? ''} onChange={forCompany} />
        {company && options.length > 0 && !options.some((x) => x.plan.companyRate) && <p className="muted small" role="status">{t('nb.noCompanyRate', { company: company.name })}</p>}
        {options.length > 1 && <label>{t('wi.plan')}<select value={planId} onChange={(e) => setPlanId(e.target.value)}>{options.map((x) => <option key={x.plan.id} value={x.plan.id}>{x.plan.name} — {money(x.totalExTax)}</option>)}</select></label>}
        <NegotiateBox value={neg} onChange={setNeg} />
        <div className="card inner stack"><div className="row between"><span>{t('wi.price')}{chosen ? ` · ${chosen.plan.name}` : ''}{chosen?.plan.companyRate && company ? ` (${t('nb.companyRate', { company: company.name })})` : ''}</span><strong className="big">{chosen ? money(chosen.totalExTax) : '—'}</strong></div>
          {chosen && chosen.discount && Number(chosen.discount.amount) > 0 && <p className="small">{t('ng.was')}: <s dir="ltr">{money(chosen.subtotal)}</s> · {t('ng.saves', { amt: money({ amount: chosen.discount.amount, currency: chosen.totalExTax.currency }) })}</p>}
          {chosen && !chosen.bookable && discountOn && <ApprovalAsk quote={quoteCore()} roomTypeId={typeId} planId={chosen.plan.id} rooms={1} why={why} approval={approval} onChange={setApproval} />}</div>
        {discountOn && <DiscountReasonField value={why} onChange={setWhy} />}
        <p className="muted small">{t('bk.exTaxNote')}</p>
        {!known && <>
          <label>{t('ci.name')}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-invalid={attempted && name.trim().length < 2 ? true : undefined} /></label>
          <label>{t('bk.phone')}<input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" inputMode="tel" /></label>
        </>}
        <h3>{t('ci.guests')}</h3>
        <p className="muted small">{t('wi.idNote')}</p>
        <OccupantsForm guestId={known?.id ?? null} occupants={occ} onChange={setOcc} foreign={foreign} businessDate={arrival} attempted={attempted} matrix={matrix} />
        <PurposeField value={purpose} onChange={setPurpose} />
        <AgentField value={agentId} onChange={setAgentId} />
        {attempted && hasErrors(errors) && <Banner level="ACTION" title={t('ci.e.fix')} />}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <ApprovalBox problem={problem} busy={busy} onApprove={(r) => void submit(r)} />
        <div className="actions"><button className="primary" disabled={busy || !chosen || !chosen.bookable || (discountOn && !why.code) || known?.doNotRent || (notReady && !override)} onClick={() => void submit()}>{t('wi.go')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </>)}
    </Sheet>
  );
}
