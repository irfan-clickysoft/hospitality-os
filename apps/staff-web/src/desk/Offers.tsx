import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import type { ReservationDetail } from './types.js';

/**
 * Phase 2, work package D3, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): offers. The branch's list of offers under Rates (an upgrade, a late
 * check-out, an extra at an offer price) with how they did; the offers that fit a booking, on its overview and at check-in, for the desk to add.
 */
type Kind = 'UPGRADE' | 'LATE_CHECKOUT' | 'EXTRA';
interface Amount { amount: string; currency: string }
interface Offer {
  id: string; kind: Kind; name: string; description: string | null; addonId: string | null; addon: string | null; toRoomTypeId: string | null; toRoomType: string | null; fromRoomTypeIds: string[]; fromRoomTypes: string[];
  untilTime: string | null; price: string; validFrom: string | null; validTo: string | null; daysBefore: number; dailyLimit: number | null; status: 'ACTIVE' | 'INACTIVE'; version: number;
}
interface List { items: Offer[]; roomTypes: Array<{ id: string; name: string }>; addons: Array<{ id: string; name: string; price: string; status: string }> }
interface Fit { id: string; lineId: string; kind: Kind; name: string; description: string | null; price: Amount; per: 'NIGHT' | 'STAY'; nights: number; total: Amount; withTax: boolean; day: string; untilTime: string | null;
  roomType: { name: string } | null; taken: boolean; open: boolean; why: string | null }
interface Report { from: string; to: string; items: Array<{ offerId: string; name: string; kind: Kind; status: string; shown: number; taken: number; kept: number; takeRate: number | null; revenue: Amount }>;
  totals: { shown: number; taken: number; kept: number; takeRate: number | null; revenue: Amount } }
const MONEY = /^\d{1,9}(\.\d{1,2})?$/;
const KINDS: Kind[] = ['UPGRADE', 'LATE_CHECKOUT', 'EXTRA'];

/** The branch's offers, under Rates. */
export function Offers({ base }: { base: string }) {
  const { t, locale } = useT(); const { can } = useAuth(); const edit = can('rate.manage');
  const list = useLive<List>(`${base}/offers`, 120_000);
  const [open, setOpen] = useState<Offer | 'new' | null>(null); const [showOff, setShowOff] = useState(false);
  const items = list.data?.items ?? []; const off = items.filter((o) => o.status === 'INACTIVE');
  const shown = showOff ? items : items.filter((o) => o.status === 'ACTIVE');
  const dates = (o: Offer) => (o.validFrom || o.validTo ? t('of.dates', { from: o.validFrom ? shortDate(o.validFrom, locale) : '…', to: o.validTo ? shortDate(o.validTo, locale) : '…' }) : null);
  return (
    <section className="card stack" aria-labelledby="h-offers">
      <h3 id="h-offers">{t('of.listTitle')}</h3>
      <p className="muted small">{t('of.listHelp')}</p>
      {shown.length > 0 ? (
        <ul className="rows stack" aria-label={t('of.listTitle')}>{shown.map((o) => (
          <li key={o.id} className="linecard" aria-label={o.name}>
            <div className="row between"><span><strong>{o.name}</strong> <span className="muted small">{t(`of.kind.${o.kind}` as Key)}</span></span>{o.status === 'INACTIVE' ? <StatusBadge tone="neutral" icon="clock">{t('ex.off')}</StatusBadge> : null}</div>
            <p className="small">
              <span dir="ltr">{o.price}</span>{o.kind === 'UPGRADE' ? ` ${t('of.aNight')}` : ''}
              {o.kind === 'UPGRADE' ? ` · ${t('of.upgradeLine', { from: o.fromRoomTypes.join(', '), to: o.toRoomType ?? '' })}` : ` · ${o.addon ?? ''}`}
              {o.kind === 'LATE_CHECKOUT' && o.untilTime ? ` · ${t('of.until', { time: o.untilTime })}` : ''}
            </p>
            <p className="small muted">{[t('of.daysBeforeShort', { n: o.daysBefore }), o.dailyLimit ? t('of.limitShort', { n: o.dailyLimit }) : null, dates(o)].filter(Boolean).join(' · ')}</p>
            {o.description ? <p className="small muted">{o.description}</p> : null}
            {edit && <div className="actions"><button className="small" onClick={() => setOpen(o)}>{t('ex.change')}</button></div>}
          </li>))}</ul>
      ) : list.data && !off.length ? <p className="muted small">{t('of.none')}</p> : null}
      {off.length > 0 && <div><button className="small" aria-expanded={showOff} onClick={() => setShowOff(!showOff)}>{showOff ? t('ex.hideOff') : t('ex.showOff', { n: off.length })}</button></div>}
      {edit && open === null && <div className="actions"><button onClick={() => setOpen('new')}>{t('of.add')}</button></div>}
      {edit && open !== null && list.data && <OfferForm key={open === 'new' ? 'new' : open.id} base={base} offer={open === 'new' ? null : open} list={list.data}
        onDone={() => { setOpen(null); list.reload(); }} onCancel={() => setOpen(null)} />}
      {can('report.view') && items.length > 0 && <OffersReport base={base} />}
    </section>
  );
}

function OfferForm({ base, offer, list, onDone, onCancel }: { base: string; offer: Offer | null; list: List; onDone: () => void; onCancel: () => void }) {
  const { t } = useT(); const a = useAction();
  const addons = list.addons.filter((x) => x.status === 'ACTIVE' || x.id === offer?.addonId);
  const [f, setF] = useState({
    kind: offer?.kind ?? ('UPGRADE' as Kind), name: offer?.name ?? '', description: offer?.description ?? '', addonId: offer?.addonId ?? addons[0]?.id ?? '', toRoomTypeId: offer?.toRoomTypeId ?? '',
    from: offer?.fromRoomTypeIds ?? [] as string[], untilTime: offer?.untilTime ?? '14:00', price: offer?.price ?? '', validFrom: offer?.validFrom ?? '', validTo: offer?.validTo ?? '',
    daysBefore: String(offer?.daysBefore ?? 14), dailyLimit: offer?.dailyLimit ? String(offer.dailyLimit) : '', active: offer ? offer.status === 'ACTIVE' : true,
  });
  const up = f.kind === 'UPGRADE';
  const ready = f.name.trim().length >= 2 && MONEY.test(f.price) && Number(f.price) > 0 && /^\d{1,2}$/.test(f.daysBefore) && (f.dailyLimit === '' || /^\d{1,3}$/.test(f.dailyLimit))
    && (up ? !!f.toRoomTypeId && f.from.length > 0 && !f.from.includes(f.toRoomTypeId) : !!f.addonId) && (f.kind !== 'LATE_CHECKOUT' || /^\d\d:\d\d$/.test(f.untilTime));
  const body = { name: f.name.trim(), description: f.description.trim() || null, price: f.price, validFrom: f.validFrom || null, validTo: f.validTo || null, daysBefore: Number(f.daysBefore), dailyLimit: f.dailyLimit ? Number(f.dailyLimit) : null,
    ...(up ? { toRoomTypeId: f.toRoomTypeId, fromRoomTypeIds: f.from } : { addonId: f.addonId }), ...(f.kind === 'LATE_CHECKOUT' ? { untilTime: f.untilTime } : {}) };
  const save = async () => {
    const x = await a.run(() => (offer ? api('PATCH', `${base}/offers/${offer.id}`, { ...body, status: f.active ? 'ACTIVE' : 'INACTIVE', version: offer.version }) : api('POST', `${base}/offers`, { kind: f.kind, ...body })));
    if (x) onDone();
  };
  const toggle = (id: string) => setF({ ...f, from: f.from.includes(id) ? f.from.filter((x) => x !== id) : [...f.from, id] });
  return (
    <fieldset className="stack"><legend>{offer ? t('ex.changeOf', { name: offer.name }) : t('of.add')}</legend>
      {!offer && <label>{t('of.kind')}<select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value as Kind })}>{KINDS.map((k) => <option key={k} value={k}>{t(`of.kind.${k}` as Key)}</option>)}</select></label>}
      <p className="muted small">{t(`of.kindHelp.${f.kind}` as Key)}</p>
      <div className="grid4">
        <label>{t('of.name')}<input value={f.name} maxLength={80} placeholder={t(`of.namePh.${f.kind}` as Key)} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <label>{t(up ? 'of.priceNight' : 'of.price')}<input inputMode="decimal" dir="ltr" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value.trim() })} /></label>
        {up ? <label>{t('of.to')}<select value={f.toRoomTypeId} onChange={(e) => setF({ ...f, toRoomTypeId: e.target.value, from: f.from.filter((x) => x !== e.target.value) })}>
          <option value="">{t('of.choose')}</option>{list.roomTypes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></label>
          : <label>{t('of.postsAs')}<select value={f.addonId} onChange={(e) => setF({ ...f, addonId: e.target.value })}>{addons.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>}
        {f.kind === 'LATE_CHECKOUT' && <label>{t('of.untilTime')}<input type="time" dir="ltr" value={f.untilTime} onChange={(e) => setF({ ...f, untilTime: e.target.value })} /></label>}
      </div>
      {!up && addons.length === 0 && <p className="small warn">{t('of.noAddons')}</p>}
      {up && <fieldset className="stack"><legend className="small">{t('of.from')}</legend><div className="chips">
        {list.roomTypes.filter((r) => r.id !== f.toRoomTypeId).map((r) => <label key={r.id} className="check"><input type="checkbox" checked={f.from.includes(r.id)} onChange={() => toggle(r.id)} /> {r.name}</label>)}</div></fieldset>}
      <div className="grid4">
        <label>{t('of.validFrom')}<input type="date" dir="ltr" value={f.validFrom} onChange={(e) => setF({ ...f, validFrom: e.target.value })} /></label>
        <label>{t('of.validTo')}<input type="date" dir="ltr" value={f.validTo} min={f.validFrom || undefined} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></label>
        <label>{t('of.daysBefore')}<input inputMode="numeric" dir="ltr" value={f.daysBefore} onChange={(e) => setF({ ...f, daysBefore: e.target.value.trim() })} /></label>
        <label>{t('of.dailyLimit')}<input inputMode="numeric" dir="ltr" value={f.dailyLimit} placeholder={t('of.noLimit')} onChange={(e) => setF({ ...f, dailyLimit: e.target.value.trim() })} /></label>
      </div>
      <p className="muted small">{t(`of.datesHelp.${f.kind}` as Key)}</p>
      <label>{t('of.description')}<input value={f.description} maxLength={300} placeholder={t('of.descriptionPh')} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
      {offer && <label className="check"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} /> {t('of.active')}</label>}
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={save}>{t('of.save')}</button><button onClick={onCancel}>{t('pk.cancel')}</button></div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </fieldset>
  );
}

/** Offers made, taken and what they brought in, over some business dates. */
function OffersReport({ base }: { base: string }) {
  const { t, locale } = useT();
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const q = range ? `?from=${range.from}&to=${range.to}` : '';
  const rep = useLive<Report>(`${base}/offers-report${q}`, 300_000);
  const d = rep.data; const pct = (x: number | null) => (x === null ? '—' : `${x.toLocaleString(locale === 'ur' ? 'ur-PK' : 'en-GB')}%`);
  return (
    <section className="stack" aria-labelledby="h-offrep">
      <h4 id="h-offrep">{t('of.reportTitle')}</h4>
      {d && <div className="row">
        <label className="small">{t('of.validFrom')}<input type="date" dir="ltr" value={d.from} max={d.to} onChange={(e) => e.target.value && setRange({ from: e.target.value, to: d.to })} /></label>
        <label className="small">{t('of.validTo')}<input type="date" dir="ltr" value={d.to} min={d.from} onChange={(e) => e.target.value && setRange({ from: d.from, to: e.target.value })} /></label>
      </div>}
      {d && (d.items.length ? (
        <div className="tablewrap"><table className="nighttable small">
          <thead><tr><th scope="col">{t('of.name')}</th><th scope="col" className="num">{t('of.shown')}</th><th scope="col" className="num">{t('of.taken')}</th><th scope="col" className="num">{t('of.rate')}</th><th scope="col" className="num">{t('of.revenue')}</th></tr></thead>
          <tbody>{d.items.map((x) => <tr key={x.offerId}><th scope="row">{x.name}</th><td className="num">{x.shown}</td><td className="num">{x.taken}{x.kept < x.taken ? <span className="muted"> ({t('of.keptOf', { n: x.kept })})</span> : null}</td><td className="num">{pct(x.takeRate)}</td><td className="num" dir="ltr">{money(x.revenue)}</td></tr>)}</tbody>
          <tfoot><tr><th scope="row">{t('of.total')}</th><td className="num">{d.totals.shown}</td><td className="num">{d.totals.taken}</td><td className="num">{pct(d.totals.takeRate)}</td><td className="num" dir="ltr">{money(d.totals.revenue)}</td></tr></tfoot>
        </table></div>) : <p className="muted small">{t('of.reportNone', { from: shortDate(d.from, locale), to: shortDate(d.to, locale) })}</p>)}
      <p className="muted small">{t('of.reportHelp')}</p>
    </section>
  );
}

/** The offers that fit one room of a booking, for the desk to add. At check-in, showing them counts as offering them to the guest. */
export function RoomOffers({ r, lineId, atCheckIn = false, onTaken }: { r: ReservationDetail; lineId: string; atCheckIn?: boolean; onTaken: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const a = useAction();
  const may = can('frontdesk.check_in');
  const line = r.lines.find((l) => l.id === lineId);
  const live = !!line && (line.status === 'CONFIRMED' || line.status === 'CHECKED_IN');
  const path = may && live ? `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${lineId}/offers${atCheckIn ? '?at=check-in' : ''}` : null;
  const d = useLive<{ items: Fit[] }>(path, 120_000);
  const [done, setDone] = useState<string | null>(null);
  const items = d.data?.items ?? [];
  if (!path || !items.length) return null;
  const take = async (o: Fit) => {
    const x = await a.run(() => api<{ taken: { name: string } }>('POST', `/v1/properties/${property!.id}/reservations/${r.id}/rooms/${lineId}/offers/${o.id}`));
    if (x) { setDone(o.kind === 'UPGRADE' ? t('of.upgraded', { room: o.roomType?.name ?? '' }) : t('of.added', { name: o.name })); d.reload(); onTaken(); }
  };
  const many = r.lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'CHECKED_IN').length > 1;
  const h = `h-roff-${lineId}`;
  return (
    <section className={atCheckIn ? 'step' : 'block'} aria-labelledby={h}>
      {atCheckIn ? <h3 id={h}>{t('of.forGuest')}</h3> : <h2 id={h}>{many ? t('of.forRoom', { n: line!.lineNo }) : t('of.forStay')}</h2>}
      <ul className="rows stack">{items.map((o) => (
        <li key={o.id} className="linecard row between" aria-label={o.name}>
          <span className="stack" style={{ gap: 2 }}>
            <strong>{o.name}</strong>
            <span className="small">{o.kind === 'UPGRADE' ? t('of.upgradeFit', { room: o.roomType?.name ?? '', nights: o.nights }) : o.kind === 'LATE_CHECKOUT' ? t('of.lateFit', { time: o.untilTime ?? '', date: shortDate(o.day, locale) }) : t('of.extraFit', { date: shortDate(o.day, locale) })}</span>
            <span className="small"><span dir="ltr">{money(o.price)}</span>{o.per === 'NIGHT' ? ` ${t('of.aNight')}` : ''}{o.per === 'NIGHT' || o.withTax ? ` · ${t(o.withTax ? 'of.withTax' : 'of.totalIs', { amount: money(o.total) })}` : ''}</span>
          </span>
          {o.taken ? <StatusBadge tone="ok" icon="check">{t('of.onBooking')}</StatusBadge>
            : !o.open ? <StatusBadge tone="neutral" icon="clock">{t('of.soldOut')}</StatusBadge>
            : <button className={atCheckIn ? '' : 'small'} disabled={a.busy} onClick={() => void take(o)}>{t(o.kind === 'UPGRADE' ? 'of.doUpgrade' : 'of.doAdd')}</button>}
        </li>))}</ul>
      {done && <p role="status" className="small"><StatusBadge tone="ok" icon="check">{done}</StatusBadge></p>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </section>
  );
}

/** On a booking's overview: the offers that fit each of its rooms. */
export function StayOffers({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  return <>{r.lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'CHECKED_IN').map((l) => <RoomOffers key={l.id} r={r} lineId={l.id} onTaken={onChanged} />)}</>;
}
