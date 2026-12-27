import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { money } from '../lib/format.js';
import { useFacts, useTags } from '../desk/Menus.js';
import { Chip, Sheet } from '../ui/kit.js';
import { Own, Section, useOwn } from './guest/kit.js';

interface Amt { amount: string; currency: string }
export interface GuestOrder {
  id: string; number: string; status: 'NEW' | 'PREPARING' | 'READY' | 'DELIVERED' | 'CANCELLED'; room: string; total: Amt; createdAt: string; readyAt: string | null; deliveredAt: string | null; note: string | null;
  placedByYou: boolean; canCancel: boolean; lines: Array<{ id: string; name: string; variant: string | null; modifiers: string[]; removed: string[]; quantity: number; total: Amt; note: string | null }>;
}
export interface RoomServiceState { offered: boolean; canOrder: boolean; orders: GuestOrder[] }
interface Dish {
  id: string; name: string; nameUr: string | null; shortDescription: string | null; price: Amt; discountedPrice: Amt | null; serves: number | null; servingSize: string | null;
  prepMinMinutes: number | null; prepMaxMinutes: number | null; dietary: string[]; spiceLevel: number | null; allergensContain: string[]; orderable: boolean; unavailableReason: string | null;
  image: string | null; variants: number; hasModifiers: boolean;
}
interface Group { id: string; name: string; minSelect: number; maxSelect: number; options: Array<{ id: string; name: string; priceDelta: Amt }> }
interface Full extends Dish {
  description: string | null; allergensMay: string[]; removableIngredients: string[]; minQuantity: number; maxQuantity: number; specialInstructions: boolean;
  variantList: Array<{ id: string; name: string; price: Amt; serves: number | null }>; modifierGroups: Group[]; media: Array<{ kind: 'IMAGE' | 'VIDEO'; url: string; altText: string | null }>;
}
interface MenuData {
  currency: string; rooms: Array<{ id: string; roomNumber: string }>;
  outlets: Array<{ id: string; name: string; description: string | null; openingNote: string | null;
    menus: Array<{ id: string; name: string; availableFrom: string | null; availableTo: string | null; categories: Array<{ id: string; name: string; nameUr: string | null; items: Dish[] }> }> }>;
}
interface Line { key: number; dish: Dish; variantId: string | null; variantName: string | null; unit: number; optionIds: string[]; optionNames: string[]; removed: string[]; note: string; qty: number }

const ON_THE_WAY = ['NEW', 'PREPARING', 'READY'];
let lineKey = 0;
/** The guest's own words for what went wrong: ours where we have them, else the hotel's message (it names the dish), else a general one. */
const errText = (t: (k: Key, v?: Record<string, string | number>) => string, e: unknown) => {
  if (!(e instanceof ApiError)) return t('err.generic');
  const k = `rs.err.${e.code}` as Key; const own = t(k);
  return own !== k ? own : (e.message || t('err.generic'));
};
/** A dish or a part of the menu in the guest's language: its own Urdu name, else the hotel's Urdu for those words, else as typed. */
const useDishName = () => { const { locale } = useT(); const own = useOwn(); return (d: { name: string; nameUr: string | null }) => (locale === 'ur' && d.nameUr ? d.nameUr : own(d.name)); };

/**
 * Room service on the guest's booking page: while they are checked in they open the menu, pick dishes (size, extras, what to leave out), and send the order to the kitchen.
 * Their orders stay listed with where each one is; one they placed can be taken back until the kitchen starts on it.
 */
export function RoomServiceBlock({ token, rs, upcoming, onChange }: { token: string; rs: RoomServiceState; upcoming: boolean; onChange: (x: RoomServiceState) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false); const [done, setDone] = useState<string | null>(null);
  const base = `/v1/guest/booking/${token}/room-service`;
  const live = rs.orders.some((o) => ON_THE_WAY.includes(o.status));
  useEffect(() => {                                                                 // while food is on the way, check on it now and then
    if (!live) return undefined;
    const id = setInterval(() => { api<{ items: GuestOrder[] }>('GET', `${base}/orders`).then((r) => onChange({ ...rs, orders: r.items })).catch(() => undefined); }, 20_000);
    return () => clearInterval(id);
  }, [live, base, rs, onChange]);
  if (!rs.offered && !rs.orders.length) return null;
  const hint = !rs.canOrder && rs.offered && upcoming && !rs.orders.length;
  if (!rs.canOrder && !rs.orders.length && !hint) return null;
  return (
    <Section id="bk-food" icon="meal" title={t('rs.title')} noprint>
      {done && <p className="okbox" role="status">{t('rs.placed', { n: done })}</p>}
      {rs.canOrder && (open
        ? <OrderForm base={base} onClose={() => setOpen(false)} onPlaced={(o) => { setOpen(false); setDone(o.number); onChange({ ...rs, orders: [o, ...rs.orders] }); }} />
        : <div className="stack"><p className="muted">{t('rs.bill')}</p><div className="actions"><button className="primary" onClick={() => { setDone(null); setOpen(true); }}>{t('rs.order')}</button></div></div>)}
      {hint && <p className="muted">{t('rs.afterCheckIn')}</p>}
      {rs.orders.length > 0 && <Orders base={base} orders={rs.orders} onChange={(o) => onChange({ ...rs, orders: rs.orders.map((x) => (x.id === o.id ? o : x)) })} />}
    </Section>
  );
}

function Orders({ base, orders, onChange }: { base: string; orders: GuestOrder[]; onChange: (o: GuestOrder) => void }) {
  const { t, locale } = useT();
  const [busy, setBusy] = useState(''); const [err, setErr] = useState<string | null>(null);
  const time = (iso: string) => new Intl.DateTimeFormat(locale === 'ur' ? 'ur-PK' : 'en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const cancel = async (o: GuestOrder) => {
    if (!window.confirm(t('rs.cancelSure', { n: o.number }))) return;
    setBusy(o.id); setErr(null);
    try { onChange(await api<GuestOrder>('POST', `${base}/orders/${o.id}/cancel`)); } catch (e) { setErr(errText(t, e)); } finally { setBusy(''); }
  };
  return (
    <div className="stack" aria-labelledby="gb-rs-mine"><h3 id="gb-rs-mine">{t('rs.yourOrders')}</h3>
      {err && <p className="warnbox" role="alert">{err}</p>}
      {orders.map((o) => (
        <div key={o.id} className="card inner stack small" data-order={o.number}>
          <div className="row between"><strong dir="ltr">{o.number}</strong><span className={o.status === 'CANCELLED' ? 'muted' : o.status === 'DELIVERED' ? 'ok' : 'badge warn'} role="status">{t(`rs.s.${o.status}` as Key)}</span></div>
          <span className="muted">{time(o.createdAt)} · {t('rs.roomN', { n: o.room })}{o.placedByYou ? '' : ` · ${t('rs.byStaff')}`}</span>
          <ul className="plain">{o.lines.map((l) => <li key={l.id}>{l.quantity} × {l.name}{l.variant ? ` (${l.variant})` : ''}{l.modifiers.length ? ` + ${l.modifiers.join(', ')}` : ''}{l.removed.length ? ` — ${t('kt.no')} ${l.removed.join(', ')}` : ''}{l.note ? <span className="muted"> — {l.note}</span> : null}</li>)}</ul>
          <div className="row between"><strong>{t('rs.total')}</strong><strong>{money(o.total)}</strong></div>
          {o.canCancel && <div className="actions"><button disabled={busy === o.id} onClick={() => cancel(o)}>{t('rs.cancel')}</button></div>}
        </div>))}
    </div>
  );
}

function OrderForm({ base, onPlaced, onClose }: { base: string; onPlaced: (o: GuestOrder) => void; onClose: () => void }) {
  const { t } = useT(); const own = useOwn(); const dishName = useDishName();
  const [menu, setMenu] = useState<MenuData | null>(null); const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  const [outletId, setOutletId] = useState(''); const [lines, setLines] = useState<Line[]>([]); const [note, setNote] = useState(''); const [room, setRoom] = useState('');
  const [choosing, setChoosing] = useState<Dish | null>(null);
  useEffect(() => {
    api<MenuData>('GET', `${base}/menu`).then((m) => { setMenu(m); setOutletId(m.outlets[0]?.id ?? ''); setRoom(m.rooms.length === 1 ? m.rooms[0]!.id : ''); }).catch((e) => setErr(errText(t, e)));
  }, [base]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!menu) return err ? <p className="warnbox" role="alert">{err}</p> : <p className="muted">{t('common.loading')}</p>;
  const outlet = menu.outlets.find((o) => o.id === outletId);
  const total = lines.reduce((a, l) => a + l.unit * l.qty, 0);
  const pick = (id: string) => {                                                   // an order comes from one kitchen: moving to another menu starts the order again
    if (id === outletId) return;
    if (lines.length && !window.confirm(t('rs.switch', { name: outlet?.name ?? '' }))) return;
    setLines([]); setOutletId(id);
  };
  const place = async () => {
    setBusy(true); setErr(null);
    try {
      const o = await api<GuestOrder>('POST', `${base}/orders`, { ...(room ? { reservationRoomId: room } : {}), ...(note.trim() ? { note: note.trim() } : {}),
        lines: lines.map((l) => ({ menuItemId: l.dish.id, quantity: l.qty, ...(l.variantId ? { variantId: l.variantId } : {}), modifierOptionIds: l.optionIds, removed: l.removed, ...(l.note.trim() ? { note: l.note.trim() } : {}) })) });
      onPlaced(o);
    } catch (e) { setErr(errText(t, e)); } finally { setBusy(false); }
  };
  return (
    <div className="stack">
      <div className="row between"><strong>{t('rs.order')}</strong><button className="link" onClick={onClose}>{t('rs.close')}</button></div>
      {menu.outlets.length === 0 && <p className="muted">{t('rs.closed')}</p>}
      {menu.outlets.length > 1 && <div className="chips" role="group" aria-label={t('rs.title')}>{menu.outlets.map((o) => <Chip key={o.id} active={o.id === outletId} onClick={() => pick(o.id)}>{own(o.name)}</Chip>)}</div>}
      {outlet && (<>
        {outlet.description && <Own text={outlet.description} className="muted" />}
        {outlet.openingNote && <Own text={outlet.openingNote} className="muted small" />}
        {outlet.menus.map((m) => (
          <div key={m.id} className="stack">
            <h3><bdi>{own(m.name)}</bdi>{m.availableFrom && m.availableTo ? <span className="muted small" dir="ltr"> · {t('rs.hours', { from: m.availableFrom, to: m.availableTo })}</span> : null}</h3>
            {m.categories.map((c) => (
              <div key={c.id} className="stack"><h4>{dishName(c)}</h4>
                {c.items.map((d) => <DishCard key={d.id} d={d} onAdd={() => setChoosing(d)} />)}
              </div>))}
          </div>))}
      </>)}
      <div className="card inner stack" aria-labelledby="gb-rs-cart"><h3 id="gb-rs-cart">{t('rs.cart')}</h3>
        {lines.length === 0 ? <p className="muted">{t('rs.cartEmpty')}</p> : lines.map((l) => (
          <div key={l.key} className="row between small"><span>{l.qty} × {dishName(l.dish)}{l.variantName ? ` (${own(l.variantName)})` : ''}{l.optionNames.length ? ` + ${l.optionNames.map(own).join(', ')}` : ''}{l.removed.length ? ` — ${t('kt.no')} ${l.removed.map(own).join(', ')}` : ''}{l.note ? ` — ${l.note}` : ''}</span>
            <span className="row">{money({ amount: (l.unit * l.qty).toFixed(2), currency: menu.currency })}<button className="link" onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>{t('rs.remove')}</button></span></div>))}
        {menu.rooms.length > 1 && <label>{t('rs.room')}<select value={room} onChange={(e) => setRoom(e.target.value)}><option value="">—</option>{menu.rooms.map((r) => <option key={r.id} value={r.id}>{t('rs.roomN', { n: r.roomNumber })}</option>)}</select></label>}
        <label>{t('rs.note')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="row between"><strong>{t('rs.total')}</strong><strong>{money({ amount: total.toFixed(2), currency: menu.currency })}</strong></div>
        <p className="muted small">{t('rs.tax')} {t('rs.bill')}</p>
        {err && <p className="warnbox" role="alert">{err}</p>}
        <div className="actions"><button className="primary" disabled={busy || !lines.length || (menu.rooms.length > 1 && !room)} onClick={place}>{t('rs.place')}</button></div>
      </div>
      {choosing && <Choose base={base} dish={choosing} currency={menu.currency} onClose={() => setChoosing(null)} onAdd={(l) => { setLines((x) => [...x, { ...l, key: ++lineKey }]); setChoosing(null); }} />}
    </div>
  );
}

/** The menu card a guest sees: name, a line about it, price · serves · time, dietary · spice, a picture, and Add (or why it cannot be ordered now). */
function DishCard({ d, onAdd }: { d: Dish; onAdd: () => void }) {
  const { t } = useT(); const facts = useFacts(); const tags = useTags(); const dishName = useDishName();
  const name = dishName(d);
  return (
    <div className="card inner row between small" data-dish={d.name}>
      <div className="stack" style={{ gap: 2 }}>
        <strong>{name}</strong>
        {d.shortDescription && <Own text={d.shortDescription} className="muted" />}
        <span>{d.discountedPrice && <s className="muted">{money(d.price)} </s>}{facts(d as never)}</span>
        {tags(d as never) && <span className="muted">{tags(d as never)}</span>}
        {d.orderable ? <span><button onClick={onAdd} aria-label={`${t('rs.add')}: ${name}`}>{t('rs.add')}</button></span>
          : d.unavailableReason && <span className="muted">{t(`mn.why.${d.unavailableReason}` as Key)}</span>}
      </div>
      {d.image && <img src={d.image} alt="" style={{ width: 72, height: 72, objectFit: 'cover', borderRadius: 10 }} />}
    </div>
  );
}

/** One dish: its picture and description, what it contains, then the size, the extras, anything to leave out, a note and how many. */
function Choose({ base, dish, currency, onAdd, onClose }: { base: string; dish: Dish; currency: string; onAdd: (l: Omit<Line, 'key'>) => void; onClose: () => void }) {
  const { t } = useT(); const own = useOwn(); const dishName = useDishName();
  const [x, setX] = useState<Full | null>(null); const [err, setErr] = useState<string | null>(null);
  const [size, setSize] = useState(''); const [picked, setPicked] = useState<string[]>([]); const [removed, setRemoved] = useState<string[]>([]); const [qty, setQty] = useState(1); const [note, setNote] = useState('');
  useEffect(() => {
    api<Full>('GET', `${base}/items/${dish.id}`).then((d) => { setX(d); setQty(d.minQuantity); if (d.variantList.length === 1) setSize(d.variantList[0]!.id); }).catch((e) => setErr(errText(t, e)));
  }, [base, dish.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const title = dishName(dish);
  if (!x) return <Sheet title={title} onClose={onClose}>{err ? <p className="warnbox" role="alert">{err}</p> : <p className="muted">{t('common.loading')}</p>}</Sheet>;
  const chosen = x.variantList.find((v) => v.id === size);
  const opts = x.modifierGroups.flatMap((g) => g.options);
  const unit = Number(chosen ? chosen.price.amount : (x.discountedPrice ?? x.price).amount) + picked.reduce((a, id) => a + Number(opts.find((o) => o.id === id)?.priceDelta.amount ?? 0), 0);
  const okGroups = x.modifierGroups.every((g) => { const n = picked.filter((id) => g.options.some((o) => o.id === id)).length; return n >= g.minSelect && n <= g.maxSelect; });
  const flip = (g: Group, id: string) => setPicked((p) => (p.includes(id) ? p.filter((y) => y !== id) : g.maxSelect === 1 ? [...p.filter((y) => !g.options.some((o) => o.id === y)), id] : [...p, id]));
  const photo = x.media.find((m) => m.kind === 'IMAGE');
  return (
    <Sheet title={title} onClose={onClose}>
      {photo && <img src={photo.url} alt={photo.altText ?? ''} style={{ width: '100%', maxHeight: 220, objectFit: 'cover', borderRadius: 12 }} />}
      {(x.description || x.shortDescription) && <Own text={(x.description || x.shortDescription)!} />}
      {x.allergensContain.length > 0 && <p className="small"><strong>{t('mn.contains')}:</strong> {x.allergensContain.map((a) => t(`mn.al.${a}` as Key)).join(', ')}</p>}
      {x.allergensMay.length > 0 && <p className="small muted">{t('mn.mayContain')}: {x.allergensMay.map((a) => t(`mn.al.${a}` as Key)).join(', ')}</p>}
      {x.variantList.length > 0 && <fieldset className="stack"><legend>{t('mn.size')} · {t('mn.required')}</legend>{x.variantList.map((v) => <label key={v.id} className="row"><input type="radio" name="rs-size" checked={size === v.id} onChange={() => setSize(v.id)} /> {own(v.name)} · {money(v.price)}</label>)}</fieldset>}
      {x.modifierGroups.map((g) => (
        <fieldset key={g.id} className="stack"><legend>{own(g.name)}{g.minSelect > 0 ? ` · ${t('mn.required')}` : ''}{g.maxSelect > 1 ? ` · ${t('mn.chooseAtMost')} ${g.maxSelect}` : ''}</legend>
          {g.options.map((o) => <label key={o.id} className="row"><input type={g.maxSelect === 1 ? 'radio' : 'checkbox'} name={`rs-${g.id}`} checked={picked.includes(o.id)} onChange={() => flip(g, o.id)} /> {own(o.name)}{Number(o.priceDelta.amount) ? ` · +${money(o.priceDelta)}` : ''}</label>)}</fieldset>))}
      {x.removableIngredients.length > 0 && <fieldset className="stack"><legend>{t('mn.leaveOut')}</legend>{x.removableIngredients.map((r) => <label key={r} className="row"><input type="checkbox" checked={removed.includes(r)} onChange={() => setRemoved((p) => (p.includes(r) ? p.filter((y) => y !== r) : [...p, r]))} /> {t('kt.no')} {own(r)}</label>)}</fieldset>}
      {x.specialInstructions && <label>{t('mn.instructions')}<input value={note} maxLength={160} onChange={(e) => setNote(e.target.value)} /></label>}
      <div className="row"><button aria-label="−" onClick={() => setQty(Math.max(x.minQuantity, qty - 1))}>−</button><strong style={{ minWidth: 24, textAlign: 'center' }} aria-live="polite">{qty}</strong><button aria-label="+" onClick={() => setQty(Math.min(x.maxQuantity, qty + 1))}>+</button></div>
      <div className="actions">
        <button className="primary" disabled={!x.orderable || (x.variantList.length > 0 && !chosen) || !okGroups}
          onClick={() => onAdd({ dish, variantId: chosen?.id ?? null, variantName: chosen?.name ?? null, unit, optionIds: picked, optionNames: picked.map((id) => opts.find((o) => o.id === id)?.name ?? ''), removed, note, qty })}>
          {t('rs.add')} · {money({ amount: (unit * qty).toFixed(2), currency })}</button>
        <button onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </Sheet>
  );
}
