import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { addDays, money, newKey, nightsBetween, shortDate } from '../lib/format.js';
import { checkOccupant, hasErrors } from '../lib/occupants.js';
import { useAuth, useLive } from '../state.js';
import { Banner, Field } from '../ui/ds.js';
import { ErrorLine, Sheet, hkNotReady } from '../ui/kit.js';
import { useStepUp } from '../lib/stepup.js';
import { ApprovalBox } from './ComplianceBits.js';
import { AgentField } from './AgentPicker.js';
import { CompanyField, useCompanyNames } from './CompanyPicker.js';
import { PurposeField, RegSign } from './RegExtras.js';
import { ApprovalAsk, DiscountReasonField, noWhy, whyBody, type Approval, type DiscountWhy } from './DiscountApproval.js';
import { NegotiateBox, negotiationParams, noNegotiation, type Negotiation } from './Negotiate.js';
import { AddressFields, addressBody, addressForm, type Address, type AddressForm } from './AddressFields.js';
import { AttachSlip, DocButtons } from './Documents.js';
import { fromSearch } from './NewGuest.js';
import { PaymentSheet } from './PaymentSheet.js';
import { BookedToday, PayNow, PriceLines, RoomTiles, SignCard, noPay, noSigning, payBody, payErrors, type DeskRoom, type Pay, type Priced, type Signing } from './WalkInParts.js';
import { blankOccupant, OccupantsForm, occupantBody, type Occupant } from './CheckInSheet.js';
import type { Matrix } from '../lib/occupants.js';
import type { Amount, RackData } from './types.js';
import { homeCountry, usualId } from '../lib/home.js';

interface PlanOption extends Priced { roomType: { id: string }; plan: { id: string; name: string; mealPlan: string; companyRate?: boolean }; subtotal: Amount; bookable: boolean; quoteToken: string | null; discount: { pct: number; amount: string } | null }
interface Known { id: string; fullName: string; phone: string | null; nationality: string | null; residency: 'RESIDENT' | 'NON_RESIDENT'; vip: boolean; doNotRent: boolean; stays?: number; lastStay: string | null; matchedById: boolean; companyId?: string | null }
interface Done { id: string; confirmationNo: string; signed: boolean; guest: { fullName: string }; lines: Array<{ id: string }>; checkIn: { room: { number: string } }; payment: { id: string; status: string; receiptNo: string | null; amount: Amount } | null }

/**
 * A guest at the desk with no booking, on one screen (US review, step 3): who they are, the stay and the room, then the price, the payment and the signature.
 * One button books, checks in, records the payment and keeps the signed card: all of it, or nothing when one part cannot be done.
 */
export function WalkIn(p: WalkInProps) {
  const [n, setN] = useState(0);      // the next guest starts with an empty form
  return <WalkInForm key={n} {...p} forGuest={n ? undefined : p.forGuest} onAgain={() => setN(n + 1)} />;
}
interface WalkInProps { /** the guest it was started for, from Guests */ forGuest?: Omit<Known, 'stays' | 'lastStay' | 'matchedById' | 'doNotRent'> & { doNotRent?: boolean }; businessDate: string; /** the day a guest who arrives now is booked from: today, also while last night's night audit has not been run */ arrivalDate: string; onClose: () => void; onOpenReservation: (id: string) => void }
function WalkInForm({ businessDate, arrivalDate, onClose, onOpenReservation, forGuest, onAgain }: WalkInProps & { onAgain: () => void }) {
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
  const [key] = useState(newKey);      // one per guest checked in: pressing twice never makes two bookings
  const [typeId, setTypeId] = useState(''); const [nights, setNights] = useState(1); const [adults, setAdults] = useState(2); const [children, setChildren] = useState(0); const [extraBeds, setExtraBeds] = useState(0); const [foreign, setForeign] = useState(false);
  const [planId, setPlanId] = useState(''); const [neg, setNeg] = useState<Negotiation>(noNegotiation); const [why, setWhy] = useState<DiscountWhy>(noWhy); const [approval, setApproval] = useState<Approval | null>(null);
  const names = useCompanyNames(); const [companyId, setCompanyId] = useState('');
  const company = names?.find((c) => c.id === companyId) ?? null;      // one archived since, or no right to choose one: none
  /** Another company has other rates: its own is taken first, and an approval given for the old price no longer counts. */
  const forCompany = (id: string) => { if (id === companyId) return; setCompanyId(id); setPlanId(''); setApproval(null); };
  const [purpose, setPurpose] = useState(''); const [agentId, setAgentId] = useState('');
  const [room, setRoom] = useState<DeskRoom | null>(null); const [override, setOverride] = useState(false);   // no choice: the first clean, free room of the type
  const [name, setName] = useState(''); const [phone, setPhone] = useState(''); const [email, setEmail] = useState(''); const [address, setAddress] = useState<AddressForm>(addressForm(null));
  const [onFile, setOnFile] = useState<AddressForm | null>(null);      // the address the profile of a known guest has: null until it is here, and it is then sent only when it was changed
  const [pay, setPay] = useState<Pay>(noPay); const [sign, setSign] = useState<Signing>(noSigning); const [alike, setAlike] = useState<Known[] | null>(null); const [sameAgreed, setSameAgreed] = useState(false); const [taking, setTaking] = useState(false);
  const box = useRef<HTMLDivElement>(null); const [occ, setOcc] = useState<Occupant[]>([blankOccupant('', false)]);
  const [options, setOptions] = useState<PlanOption[]>([]); const [done, setDone] = useState<Done | null>(null);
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
  useEffect(() => {
    setOnFile(null); if (!known) return;
    let dead = false; setAddress(addressForm(null));
    api<{ address?: Address | null }>('GET', `/v1/guests/${known.id}`).then((g) => { if (!dead) { const a = addressForm(g.address); setAddress(a); setOnFile(a); } }).catch(() => undefined);
    return () => { dead = true; };
  }, [known?.id]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setAlike(null); setSameAgreed(false); }, [name, phone, email, known]);
  const clearKnown = () => { if (known?.companyId && known.companyId === companyId) forCompany(''); setKnown(null); setName(''); setPhone(''); setAddress(addressForm(null)); };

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
  const total = chosen && !company ? chosen.totalIncTax.amount : '';      // a company may pay for the room: the desk then says what the guest pays
  const signedFor = [name.trim(), typeId, arrival, nights, chosen?.plan.id, chosen?.totalIncTax.amount].join('|');
  const signBad = sign.open && (!sign.accepted || !sign.png);
  const discountOn = !!chosen && Number(chosen.discount?.amount ?? 0) > 0;

  const notReady = !!room && hkNotReady(room.hk);
  const errors = occ.map((o, i) => checkOccupant(o, i, foreign, arrival));
  const emailBad = !known && email.trim() !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
  const incomplete = name.trim().length < 2 || emailBad || hasErrors(errors) || Object.keys(payErrors(pay, total)).length > 0 || signBad;
  const sameAsFile = !!onFile && JSON.stringify(addressBody(address)) === JSON.stringify(addressBody(onFile));
  const cannot = !chosen || !chosen.bookable || (discountOn && !why.code) || !!known?.doNotRent || (notReady && !override);
  const submit = async (approval?: string, different = sameAgreed) => {
    if (busy || cannot) return;
    setAttempted(true); setAlike(null); if (different) setSameAgreed(true);
    if (incomplete) { window.setTimeout(() => (box.current?.querySelector('[aria-invalid="true"]') as HTMLElement | null)?.focus(), 30); return; }
    const body = { ...(known ? { guestId: known.id } : { guest: { fullName: name.trim(), ...(phone.trim() ? { phone: phone.trim() } : {}), ...(email.trim() ? { email: email.trim() } : {}), ...(addressBody(address) ? { address: addressBody(address) } : {}), ...(different ? { allowDuplicate: true } : {}), nationality: foreign ? (occ[0]?.nationality || 'XX') : homeCountry() } }), ...(known && onFile && !sameAsFile && addressBody(address) ? { guestAddress: addressBody(address) } : {}), ...payBody(pay, total), ...(sign.open && sign.png ? { signature: { name: name.trim(), accepted: true, signature: sign.png } } : {}),
      roomTypeId: typeId, nights, ...(arrival < arrivalDate ? { arrival } : {}), adults, children, extraBeds, ...(planId ? { ratePlanId: planId } : {}), ...(room ? { roomId: room.id, allowNotReady: notReady && override } : {}), occupants: occ.map((o, i) => occupantBody(o, i === 0)), ...(company ? { companyId: company.id } : {}), ...(agentId ? { agentId } : {}), ...(purpose.trim() ? { purposeOfVisit: purpose.trim() } : {}), ...(approval ? { complianceApproval: { reason: approval } } : {}) };
    // a negotiated price: price it again now (the signed quote lasts only a few minutes) and book at exactly that
    const call = async () => {
      let quoteToken: string | undefined;
      if (negQ !== '{}') { const fresh = await api<{ options: PlanOption[] }>('POST', `${base}/quotes`, quoteBody()); const o = fresh.options.find((x) => x.plan.id === planId) ?? fresh.options[0]; if (!o?.quoteToken) throw new ApiError(403, 'APPROVAL_REQUIRED', t('ng.needsApproval')); quoteToken = o.quoteToken; }
      return api<Done>('POST', `${base}/front-desk/walk-ins`, { ...body, ...(quoteToken ? { quoteToken } : {}), ...(discountOn ? { discountReason: whyBody(why) } : {}) }, { 'idempotency-key': key });
    };
    let others: Known[] | null = null;
    const r = await run(async () => {
      try { return await (approval || (notReady && override) ? withStepUp(call) : call()); }
      catch (e) { if (e instanceof ApiError && e.code === 'DUPLICATE_GUEST') { others = ((e.body.candidates as Known[] | undefined) ?? []); return undefined; } throw e; }
    });
    if (others) { setAlike(others); return; }
    if (r) { setDone(r); window.setTimeout(() => (box.current?.querySelector('button.primary') as HTMLElement | null)?.focus(), 30); }
  };
  const stepper = (label: string, value: number, set: (n: number) => void, min: number, max: number) => <label>{label}<input type="number" min={min} max={max} value={value} onChange={(e) => set(Math.min(max, Math.max(min, Math.floor(Number(e.target.value)) || min)))} dir="ltr" /></label>;
  // by keyboard: down from the search into the matches and between them, Ctrl + Enter for the button at the end
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !done) { e.preventDefault(); void submit(); return; }
    const el = e.target as HTMLElement; if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || !el.closest('.wk-find')) return;
    const list = [...(box.current?.querySelectorAll<HTMLElement>('.wk-find input, .wk-find li button') ?? [])]; const to = list[list.indexOf(el) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (to) { e.preventDefault(); to.focus(); }
  };
  /** Nobody on file: what was searched for is this guest's name, phone or email, so it is not typed twice. */
  const keepSearch = () => { if (!searched || hits.length || name.trim() || phone.trim() || email.trim() || /^[\d-]{13,15}$/.test(q.trim())) return; const f = fromSearch(q); setName(f.fullName); setPhone(f.phone); setEmail(f.email); };
  const person = (g: Known) => <li key={g.id}><button type="button" className="wide pick" onClick={() => pick(g)}><strong>{g.fullName}</strong> <span className="muted small">{[g.phone, g.nationality, (g.stays ?? 0) > 0 ? t('wi.stays', { n: g.stays ?? 0 }) : null, g.matchedById ? t('wi.byId') : null].filter(Boolean).join(' · ')}</span></button></li>;
  if (done) return (
    <Sheet title={t('wi.title')} onClose={onClose} sticky><div className="stack wk-done" ref={box}>
      <p className="ok big" role="status">✓ {done.confirmationNo}</p>
      <p><strong>{t('wk.done', { name: done.guest.fullName, room: done.checkIn.room.number })}</strong></p>
      {done.payment && (done.payment.status === 'PENDING_VERIFICATION' ? <><p>{t('pay.pendingNote')}</p><AttachSlip paymentId={done.payment.id} /></> : <p>{t('wk.paid', { amount: money(done.payment.amount) })}{done.payment.receiptNo ? ` · ${done.payment.receiptNo}` : ''}</p>)}
      {done.payment && <DocButtons kind="payment" refId={done.payment.id} />}
      {done.signed ? <p>{t('wk.signed')}</p> : <div className="row wrap"><RegSign reservationId={done.id} lineId={done.lines[0]!.id} guestName={done.guest.fullName} /></div>}
      <div className="row wrap"><a className="button" href={`${base}/reservations/${done.id}/rooms/${done.lines[0]!.id}/registration-card`} target="_blank" rel="noreferrer">{t('rc.openCard')}</a>
        {can('payment.take') && <button onClick={() => setTaking(true)}>{t('wk.takePay')}</button>}<button onClick={onAgain}>{t('wk.another')}</button></div>
      <div className="actions"><button className="primary" onClick={() => onOpenReservation(done.id)}>{t('bk.open')}</button><button onClick={onClose}>{t('common.close')}</button></div>
      {taking && <PaymentSheet reservationId={done.id} balance={null} onDone={() => undefined} onClose={() => setTaking(false)} />}
    </div></Sheet>);
  return (
    <Sheet title={t('wi.title')} onClose={onClose} sticky wide><div ref={box} onKeyDown={onKey}>
      <div className="wk-cols">
        <section className="stack" aria-labelledby="wk-guest"><h3 id="wk-guest">{t('wk.guest')}</h3>
          {known ? (
            <div className="card inner stack" role="status">
              <div className="row between"><strong>{known.fullName}{known.vip ? ' ★' : ''}</strong><button type="button" className="link" onClick={clearKnown}>{t('wi.notThem')}</button></div>
              <p className="muted small">{known.stays === undefined ? t('wi.onFile') : <>{t('wi.returning')} · {known.stays > 0 ? t('wi.stays', { n: known.stays }) : t('wi.noStays')}</>}{known.lastStay ? ` · ${t('wi.last')} ${shortDate(known.lastStay, locale)}` : ''}{known.phone ? ` · ${known.phone}` : ''}</p>
              {known.doNotRent && <Banner level="BLOCKER" title={t('bl.GUEST_FLAGGED')}>{t('bl.d.GUEST_FLAGGED')}</Banner>}
            </div>
          ) : (<>
            <div className="stack wk-find">
              <label>{t('wi.find')}<input type="search" value={q} autoFocus onChange={(e) => setQ(e.target.value)} onBlur={keepSearch} placeholder={t('wi.findHint')} autoComplete="off" /></label>
              {hits.length > 0 && <ul className="plain" aria-label={t('wi.results')}>{hits.map(person)}</ul>}
              {searched && hits.length === 0 && <p className="muted small" role="status">{t('wi.noMatch')}</p>}
            </div>
            <Field label={t('ci.name')} required error={attempted && name.trim().length < 2 ? t('ci.e.name') : undefined}>{(p) => <input {...p} value={name} maxLength={160} autoComplete="off" onChange={(e) => setName(e.target.value)} />}</Field>
            <div className="grid2"><label>{t('bk.phone')}<input value={phone} onChange={(e) => setPhone(e.target.value)} dir="ltr" inputMode="tel" autoComplete="off" /></label>
              <label>{t('gp.email')}<input type="email" value={email} maxLength={254} onChange={(e) => setEmail(e.target.value)} dir="ltr" autoComplete="off" aria-invalid={attempted && emailBad ? true : undefined} /></label></div>
          </>)}
          <BookedToday guestId={known?.id ?? null} name={name} phone={phone} email={email} onOpen={onOpenReservation} />
          <label className="check"><input type="checkbox" checked={foreign} onChange={(e) => setForeign(e.target.checked)} /> {t('bk.foreign')}</label>
          <CompanyField names={names} value={company?.id ?? ''} onChange={forCompany} />
          <AddressFields value={address} disabled={!!known && (!onFile || !can('guest.manage'))} onChange={(a) => setAddress((x) => ({ ...x, ...a }))} />
          <h4>{t('ci.guests')}</h4>
          <p className="muted small">{t('wi.idNote')}</p>
          <OccupantsForm guestId={known?.id ?? null} occupants={occ} onChange={setOcc} foreign={foreign} businessDate={arrival} attempted={attempted} matrix={matrix} />
        </section>
        <section className="stack" aria-labelledby="wk-stay"><h3 id="wk-stay">{t('wk.stay')}</h3>
          <label>{t('wi.type')}<select value={typeId} onChange={(e) => setTypeId(e.target.value)}>{types.map((x) => <option key={x.id} value={x.id} disabled={free(x.id) <= 0}>{x.name} ({t('bk.left', { n: free(x.id) })})</option>)}</select></label>
          <div className="grid2"><label>{t('bk.arrival')}{businessDate < arrivalDate ? <input type="date" value={arrival} min={earliest} max={arrivalDate} onChange={(e) => { setCame(e.target.value || null); setApproval(null); }} dir="ltr" /> : <input type="date" value={arrival} readOnly disabled dir="ltr" />}</label><label>{t('bk.departure')}<input type="date" value={addDays(arrival, nights)} min={addDays(arrival, 1)} max={addDays(arrival, 30)} onChange={(e) => { if (e.target.value) setNights(Math.min(30, Math.max(1, nightsBetween(arrival, e.target.value)))); }} dir="ltr" /></label></div>
          {businessDate < arrivalDate && <p className={arrival < arrivalDate ? 'warnbox small' : 'hint'} role="status">{t(arrival < arrivalDate ? 'wi.cameEarlier' : 'wi.lateRun', { date: shortDate(arrival < arrivalDate ? arrival : businessDate, locale), today: shortDate(arrivalDate, locale), night: shortDate(earliest, locale) })}</p>}
          <div className="grid2">{stepper(t('bk.nights'), nights, setNights, 1, 30)}{stepper(t('d.adults'), adults, setAdults, 1, 6)}{stepper(t('d.children'), children, setChildren, 0, 6)}{stepper(t('wi.mattress'), extraBeds, setExtraBeds, 0, 3)}</div>
          <p className="muted small">{t('wi.mattressHint')}</p>
          <strong>{t('wi.room')}</strong>
          {typeId && <RoomTiles key={`${typeId}:${arrival}:${nights}`} roomTypeId={typeId} arrival={arrival} nights={nights} guestId={known?.id ?? null} value={room} onChange={(r) => { setRoom(r); setOverride(false); }} />}
          {notReady && <Banner level="ACTION" title={t('wi.roomNotReady', { room: room!.number })}>
            <p>{room!.hk === 'CLEANING' ? t('ci.cleaning') : t('ci.dirty')}</p>
            <label className="check"><input type="checkbox" checked={override} onChange={(e) => setOverride(e.target.checked)} /> {t('ci.notReady')}</label>
          </Banner>}
          <PurposeField value={purpose} onChange={setPurpose} />
          <AgentField value={agentId} onChange={setAgentId} />
        </section>
        <section className="stack" aria-labelledby="wk-pay"><h3 id="wk-pay">{t('wk.pay')}</h3>
          {company && options.length > 0 && !options.some((x) => x.plan.companyRate) && <p className="muted small" role="status">{t('nb.noCompanyRate', { company: company.name })}</p>}
          {options.length > 1 && <label>{t('wi.plan')}<select value={planId} onChange={(e) => setPlanId(e.target.value)}>{options.map((x) => <option key={x.plan.id} value={x.plan.id}>{x.plan.name} — {money(x.totalExTax)}</option>)}</select></label>}
          <NegotiateBox value={neg} onChange={setNeg} />
          <div className="card inner stack"><div className="row between"><span>{t('wi.price')}{chosen ? ` · ${chosen.plan.name}` : ''}{chosen?.plan.companyRate && company ? ` (${t('nb.companyRate', { company: company.name })})` : ''}</span><strong className="big">{chosen ? money(chosen.totalExTax) : '—'}</strong></div>
            {chosen && chosen.discount && Number(chosen.discount.amount) > 0 && <p className="small">{t('ng.was')}: <s dir="ltr">{money(chosen.subtotal)}</s> · {t('ng.saves', { amt: money({ amount: chosen.discount.amount, currency: chosen.totalExTax.currency }) })}</p>}
            {chosen && <PriceLines o={chosen} />}
            {chosen && !chosen.bookable && discountOn && <ApprovalAsk quote={quoteCore()} roomTypeId={typeId} planId={chosen.plan.id} rooms={1} why={why} approval={approval} onChange={setApproval} />}</div>
          {discountOn && <DiscountReasonField value={why} onChange={setWhy} />}
          {can('payment.take') && <PayNow value={pay} total={total} company={company?.name ?? null} attempted={attempted} onChange={setPay} />}
          <SignCard value={sign} signedFor={signedFor} attempted={attempted} onChange={setSign} />
          <p className="muted small">{t('wk.notConnected')}</p>
        </section>
      </div>
      <div className="wk-foot stack">
        {attempted && incomplete && <Banner level="ACTION" title={t('ci.e.fix')} />}
        {alike && <Banner level="ACTION" title={t('nwg.sharedTitle')}><div className="stack"><p>{t('wk.same')}</p><ul className="plain">{alike.map(person)}</ul><button type="button" disabled={busy} onClick={() => void submit(undefined, true)}>{t('wk.different')}</button></div></Banner>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <ApprovalBox problem={problem} busy={busy} onApprove={(r) => void submit(r)} />
        <div className="actions"><button className="primary" disabled={busy || cannot} title={t('wk.keys')} onClick={() => void submit()}>{t('wi.go')}{chosen ? ` · ${money(chosen.totalIncTax)}` : ''}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </div>
    </div></Sheet>
  );
}
