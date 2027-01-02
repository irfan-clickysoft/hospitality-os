import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Banner, Field } from '../ui/ds.js';
import { hkNotReady } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { AccountPicker } from './AccountPicker.js';
import { Pad } from './RegExtras.js';
import type { Amount } from './types.js';

/* The parts of the one-screen walk-in (US review, step 3): rooms as tiles, a booking they may have already, the price, the payment and the signature. */

export interface DeskRoom { id: string; number: string; floor: string | null; hk: string; reason: 'OCCUPIED' | 'OUT_OF_ORDER' | 'OUT_OF_SERVICE' | 'BOOKED' | 'DIRTY' | 'CLEANING' | 'PICKUP' | null; date: string | null; fits: Array<{ name: string; nameUr: string | null }> }

/** The rooms of a type as tiles: one that can be given now is chosen by a click or the arrow keys; the others say why not. A room still to be cleaned is open to those who may override it. */
export function RoomTiles({ roomTypeId, arrival, nights, guestId, value, onChange }: { roomTypeId: string; arrival: string; nights: number; guestId: string | null; value: DeskRoom | null; onChange: (r: DeskRoom | null) => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth();
  const live = useLive<{ items: DeskRoom[] }>(`/v1/properties/${property!.id}/front-desk/walk-in/rooms?roomTypeId=${roomTypeId}&arrival=${arrival}&nights=${nights}${guestId ? `&guestId=${guestId}` : ''}`, 20_000);
  const [gone, setGone] = useState<string | null>(null);
  const items = live.data?.items ?? null;
  const open = (r: DeskRoom) => r.reason === null || (hkNotReady(r.reason) && can('frontdesk.override_room'));
  useEffect(() => {                                                                       // the board moves while the guest is typed in: a room someone else took is let go, one that was cleaned is ready
    if (!value || !items) return;
    const now = items.find((x) => x.id === value.id);
    if (!now || !open(now)) { setGone(value.number); onChange(null); } else if (now.reason !== value.reason) onChange(now);
  }, [items]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!items) return <Waiting on={[live]} />;
  const why = (r: DeskRoom) => (r.reason === null ? t('wk.ready') : hkNotReady(r.reason) ? t(`hk.${r.reason}` as Key) : r.date ? t(`wk.r.${r.reason}` as Key, { date: shortDate(r.date, locale) }) : t('wk.r.BOOKED0'));
  const pick = (r: DeskRoom | null) => { setGone(null); onChange(r); };
  return (<>
    {gone && <p className="warnbox small" role="alert">{t('wk.roomGone', { room: gone })}</p>}
    {!items.some((r) => r.reason === null) && <p className="warnbox small" role="status">{t('wk.noneReady')}</p>}
    <div className="wk-tiles" role="radiogroup" aria-label={t('wi.room')}>
      <label className={`wk-tile any${value ? '' : ' on'}`}><input type="radio" name="wk-room" checked={!value} onChange={() => pick(null)} /><strong>{t('wk.anyRoom')}</strong></label>
      {items.map((r) => (
        <label key={r.id} className={`wk-tile${value?.id === r.id ? ' on' : ''}${open(r) ? '' : ' off'}${r.reason === null ? ' ready' : ''}`}>
          <input type="radio" name="wk-room" checked={value?.id === r.id} disabled={!open(r)} onChange={() => pick(r)} />
          <strong className="wk-no">{r.number}</strong>{r.floor && <span className="muted small">{r.floor}</span>}
          <span className="small wk-why">{why(r)}</span>
          {r.fits.length > 0 && open(r) && <span className="small ok-text">{t('rp.fits', { what: r.fits.map((f) => (locale === 'ur' && f.nameUr ? f.nameUr : f.name)).join(', ') })}</span>}
        </label>))}
    </div>
  </>);
}

interface TodayBooking { id: string; confirmationNo: string; guest: string; inHouse: boolean; arrival: string; room: string | null; roomType: string; match: 'GUEST' | 'CONTACT' | 'NAME' }
/** A booking for today, or a stay under way, that looks like this guest's: it is shown before a second one is made. */
export function BookedToday({ guestId, name, phone, email, onOpen }: { guestId: string | null; name: string; phone: string; email: string; onOpen: (id: string) => void }) {
  const { t, locale } = useT(); const { property } = useAuth(); const [items, setItems] = useState<TodayBooking[]>([]);
  const q = new URLSearchParams({ ...(guestId ? { guestId } : {}), ...(name.trim().length >= 3 ? { name: name.trim() } : {}), ...(!guestId && phone.trim().length >= 6 ? { phone: phone.trim() } : {}), ...(!guestId && email.includes('@') ? { email: email.trim() } : {}) }).toString();
  useEffect(() => {
    setItems([]); if (!q) return;
    let dead = false;
    const h = setTimeout(() => { api<{ items: TodayBooking[] }>('GET', `/v1/properties/${property!.id}/front-desk/walk-in/today?${q}`).then((r) => { if (!dead) setItems(r.items); }).catch(() => undefined); }, guestId ? 0 : 500);
    return () => { dead = true; clearTimeout(h); };
  }, [q, guestId, property]);
  if (!items.length) return null;
  return (
    <Banner level="ACTION" title={t('wk.today')}><div className="stack">
      <p>{t('wk.todayText')}</p>
      <ul className="plain">{items.map((b) => (
        <li key={b.id} className="row between wrap"><span><strong>{b.guest}</strong> <span className="small">{[b.inHouse ? (b.room ? t('wk.inHouseRoom', { room: b.room }) : t('wk.inHouse')) : t('wk.dueToday', { date: shortDate(b.arrival, locale) }), b.roomType, b.match === 'NAME' ? t('wk.sameName') : b.match === 'CONTACT' ? t('wk.sameContact') : null].filter(Boolean).join(' · ')}</span></span>
          <button type="button" onClick={() => onOpen(b.id)}>{t('wk.openBooking', { no: b.confirmationNo })}</button></li>))}</ul>
    </div></Banner>);
}

export interface Priced { totalExTax: Amount; nights: Array<{ date: string; payable: string }>; taxes: Array<{ code: string; ratePercent: number; tax: Amount }>; totalIncTax: Amount }
/** What each night costs, the tax and what the stay comes to. Nights at one price are one line. */
export function PriceLines({ o }: { o: Priced }) {
  const { t, locale } = useT(); const cur = o.totalExTax.currency;
  const runs: Array<{ date: string; n: number; price: string }> = [];
  for (const x of o.nights) { const last = runs[runs.length - 1]; if (last && last.price === x.payable) last.n++; else runs.push({ date: x.date, n: 1, price: x.payable }); }
  return (
    <div className="stack wk-price">
      {runs.map((r) => <div key={r.date} className="row between small"><span>{t('wk.nightsRun', { n: r.n, date: shortDate(r.date, locale) })}</span><span dir="ltr">{r.n > 1 ? `${r.n} × ` : ''}{money({ amount: r.price, currency: cur })}</span></div>)}
      <div className="row between small"><span>{t('wk.beforeTax')}</span><span>{money(o.totalExTax)}</span></div>
      {o.taxes.map((x) => <div key={`${x.code}${x.ratePercent}`} className="row between small muted"><span>{x.code} {x.ratePercent}%</span><span>{money(x.tax)}</span></div>)}
      {o.taxes.length === 0 && <p className="muted small">{t('wk.noTax')}</p>}
      <div className="row between wk-total"><strong>{t('wk.total')}</strong><strong>{money(o.totalIncTax)}</strong></div>
    </div>);
}

const METHODS = ['CASH', 'CARD_SLIP', 'WALLET', 'BANK_TRANSFER'] as const;
export interface Pay { method: '' | (typeof METHODS)[number]; /** null: the whole stay, as long as the desk has not typed an amount */ amount: string | null; reference: string; approval: string; last4: string; bank: string; account: string }
export const noPay: Pay = { method: '', amount: null, reference: '', approval: '', last4: '', bank: '', account: '' };
export const payErrors = (p: Pay, total: string): Partial<Record<'amount' | 'reference' | 'approval' | 'last4' | 'bank', Key>> => {
  if (!p.method) return {};
  const amount = (p.amount ?? total).trim();
  return {
    ...(/^\d{1,9}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0 ? {} : { amount: 'wk.e.amount' as Key }),
    ...(p.method !== 'CASH' && p.reference.trim().length < 3 ? { reference: 'wk.e.needed' as Key } : {}),
    ...(p.method === 'CARD_SLIP' && !p.approval.trim() ? { approval: 'wk.e.needed' as Key } : {}),
    ...(p.method === 'CARD_SLIP' && p.last4.trim() && !/^\d{4}$/.test(p.last4.trim()) ? { last4: 'wk.e.last4' as Key } : {}),
    ...(p.method === 'BANK_TRANSFER' && !p.bank.trim() ? { bank: 'wk.e.needed' as Key } : {}),
  };
};
export const payBody = (p: Pay, total: string) => (p.method ? { payment: { kind: 'PAYMENT', method: p.method, amount: (p.amount ?? total).trim(), ...(p.method !== 'CASH' ? { reference: p.reference.trim(), ...(p.account ? { paymentAccountId: p.account } : {}) } : {}),
  ...(p.method === 'CARD_SLIP' ? { approvalCode: p.approval.trim(), ...(p.last4.trim() ? { cardLast4: p.last4.trim() } : {}) } : {}), ...(p.method === 'BANK_TRANSFER' ? { counterparty: p.bank.trim() } : {}) } } : {});

/** What the guest pays now: recorded with the check-in, in one step. */
export function PayNow({ value, total, company, attempted, onChange }: { value: Pay; /** what the amount starts as; empty when a company may pay */ total: string; company: string | null; attempted: boolean; onChange: (p: Pay) => void }) {
  const { t } = useT(); const set = (x: Partial<Pay>) => onChange({ ...value, ...x }); const e = payErrors(value, total);
  const err = (k: keyof typeof e) => (attempted && e[k] ? t(e[k]!) : undefined);
  return (
    <div className="stack" role="group" aria-label={t('wk.payNow')}>
      <strong>{t('wk.payNow')}</strong>
      <div className="chips wk-chips" role="group" aria-label={t('wk.payNow')}>{(['', ...METHODS] as const).map((m) => <button key={m} type="button" className={`chip${m === value.method ? ' on' : ''}`} aria-pressed={m === value.method} onClick={() => set({ method: m, account: '' })}>{m ? t(`pay.m.${m}` as Key) : t('wk.payLater')}</button>)}</div>
      {value.method === '' ? null : (<>
        {company && <p className="warnbox small">{t('wk.companyPays', { company })}</p>}
        <Field label={t('pay.amount')} required error={err('amount')}>{(p) => <input {...p} inputMode="decimal" dir="ltr" value={value.amount ?? total} onChange={(x) => set({ amount: x.target.value })} />}</Field>
        {value.method !== 'CASH' && <>
          <AccountPicker method={value.method} value={value.account} onChange={(id) => set({ account: id })} />
          <Field label={t(value.method === 'CARD_SLIP' ? 'pay.rrn' : value.method === 'WALLET' ? 'pay.walletRef' : 'pay.bankRef')} required error={err('reference')}>{(p) => <input {...p} dir="ltr" maxLength={80} value={value.reference} onChange={(x) => set({ reference: x.target.value })} />}</Field></>}
        {value.method === 'CARD_SLIP' && <div className="grid2">
          <Field label={t('pay.approval')} required error={err('approval')}>{(p) => <input {...p} dir="ltr" maxLength={40} value={value.approval} onChange={(x) => set({ approval: x.target.value })} />}</Field>
          <Field label={t('pay.last4')} error={err('last4')}>{(p) => <input {...p} dir="ltr" inputMode="numeric" maxLength={4} value={value.last4} onChange={(x) => set({ last4: x.target.value })} />}</Field></div>}
        {value.method === 'BANK_TRANSFER' && <><Field label={t('pay.bank')} required error={err('bank')}>{(p) => <input {...p} maxLength={80} value={value.bank} onChange={(x) => set({ bank: x.target.value })} />}</Field><p className="muted small">{t('pay.bankNote')}</p></>}
        {value.method === 'CASH' && <p className="muted small">{t('wk.morePay')}</p>}
      </>)}
    </div>);
}

export interface Signing { open: boolean; accepted: boolean; png: string | null }
export const noSigning: Signing = { open: false, accepted: false, png: null };
/** The registration card signed on the screen before check-in. What was signed for is fixed: when the name, the stay or the price changes, it is signed again. */
export function SignCard({ value, signedFor, attempted, onChange }: { value: Signing; signedFor: string; attempted: boolean; onChange: (s: Signing) => void }) {
  const { t } = useT(); const { property } = useAuth(); const [rules, setRules] = useState(''); const [again, setAgain] = useState(false);
  useEffect(() => { if (value.open && !rules) api<{ rules: string }>('GET', `/v1/properties/${property!.id}/registration-rules`).then((r) => setRules(r.rules)).catch(() => undefined); }, [value.open, rules, property]);
  useEffect(() => { if (value.png) { setAgain(true); onChange({ ...value, png: null }); } }, [signedFor]);   // eslint-disable-line react-hooks/exhaustive-deps
  const missing = attempted && value.open && (!value.accepted || !value.png);
  return (
    <div className="stack" role="group" aria-label={t('wk.card')}>
      <div className="row between"><strong>{t('wk.card')}</strong><button type="button" className={value.open ? 'link' : ''} aria-expanded={value.open} onClick={() => { setAgain(false); onChange(value.open ? noSigning : { ...noSigning, open: true }); }}>{t(value.open ? 'wk.dontSign' : 'rc.sign')}</button></div>
      {!value.open ? <p className="muted small">{t('wk.signPaper')}</p> : (<>
        {again && !value.png && <p className="warnbox small" role="alert">{t('wk.signAgain')}</p>}
        <div className="rulesbox" tabIndex={0} aria-label={t('rc.rules')}>{rules || t('common.loading')}</div>
        <label className="check"><input type="checkbox" checked={value.accepted} disabled={!rules} aria-invalid={missing && !value.accepted ? true : undefined} onChange={(e) => onChange({ ...value, accepted: e.target.checked })} /> {t('rc.accept')}</label>
        <Pad key={signedFor} onChange={(png) => onChange({ ...value, png })} />
        {missing && <p className="error" role="alert">{t('wk.e.sign')}</p>}
      </>)}
    </div>);
}
