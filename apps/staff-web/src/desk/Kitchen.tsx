import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money, newKey, houseCurrency } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Chip, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import type { Amount } from './types.js';
import { ItemCard, type Card, type Tree } from './Menus.js';
import { RecipeCard } from './Recipes.js';
import { DocButtons } from './Documents.js';
import { Waiting } from '../ui/Waiting.js';
import { kitchenOnly } from '../shell/sections.js';
import { Welcome } from '../pages/Help.js';
import { PackageUseDay } from './PackageUse.js';

interface OrderLine { id: string; menuItemId: string | null; name: string; variant: string | null; modifiers: Array<{ name: string }>; removed: string[]; quantity: number; unitPrice: Amount; total: Amount; note: string | null }
interface Order { id: string; number: string; source?: 'STAFF' | 'GUEST'; payDigitally: boolean; status: string; room: string; movedFrom?: string | null; guest: string; note: string | null; total: Amount; createdAt: string; cancelReason: string | null; alreadyGiven: boolean; lines: OrderLine[];
  approval: { state: 'WAITING' | 'APPROVED' | 'REFUSED' | 'WITHDRAWN'; askedBy: string | null; decidedBy: string | null } | null }
interface Stay { reservationRoomId: string; room: string; guest: string }
const tone = (s: string) => (s === 'READY' ? 'clean' : s === 'PREPARING' ? 'cleaning' : s === 'DELIVERED' ? 'inspected' : s === 'CANCELLED' ? 'neutral' : 'warn') as 'clean' | 'cleaning' | 'inspected' | 'neutral' | 'warn';
const age = (iso: string) => Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));

const STEPS = ['NEW', 'PREPARING', 'READY'] as const;
const PAGE = 40, MOST = 200;

/** The first screen of someone who works in the kitchen. */
export function KitchenHome() { return <><Welcome /><Kitchen /></>; }

/** Room service: what waits for someone to approve it, the orders by the step they are at (accept, cook, ready), every order before them, taking an order for a guest in the house, and charging for something that is not on the menu.
 *  Each order offers the one thing to do next. The bill is charged when the food is handed over.
 *  Something that is not on the menu, from a cook, is not cooked or billed until someone who sets the menu's prices (menu.manage) has approved it. */
export function Kitchen() {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}/fnb`;
  const [view, setView] = useState<'queue' | 'done'>('queue'); const [limit, setLimit] = useState(PAGE);
  const [sheet, setSheet] = useState<'order' | 'charge' | 'repair' | null>(null); const [notice, setNotice] = useState('');
  const queue = useLive<{ items: Order[]; refused?: Order[] }>(`${base}/orders`, 10_000);
  const all = useLive<{ items: Order[] }>(view === 'done' ? `${base}/orders?status=ALL&limit=${limit}` : null, 10_000);
  const { busy, problem, run } = useAction();
  const [card, setCard] = useState<{ itemId: string; name: string } | null>(null);
  const reload = () => { queue.reload(); all.reload(); };
  const go = async (o: Order, tail: string, body: unknown = {}) => { setNotice(''); if (!(await run(() => api('POST', `${base}/orders/${o.id}/${tail}`, body)))) return; if (tail === 'approve' && o.alreadyGiven) setNotice(t('kt.charged', { amount: money(o.total), room: o.room })); reload(); };
  const done = (text: string) => { setSheet(null); setNotice(text); reload(); };
  const manage = can('fnb.manage'); const approves = can('menu.manage'); const mine = kitchenOnly(can);
  const ticket = (o: Order) => <Ticket key={o.id} o={o} busy={busy} manage={manage} approves={approves} onStep={(tail, body) => void go(o, tail, body)} onRecipe={(itemId, name) => setCard({ itemId, name })} />;
  const open = queue.data?.items ?? []; const waits = open.filter((o) => o.status === 'TO_APPROVE'); const refused = approves ? [] : queue.data?.refused ?? [];
  return (
    <section className="stack">
      {!mine && <h2>{t('nav.kitchen')}</h2>}
      <PackageUseDay />
      <div className="actions">
        <button className="primary" onClick={() => { setNotice(''); setSheet('order'); }}>{t('kt.newOrder')}</button>
        {manage && <button onClick={() => { setNotice(''); setSheet('charge'); }}>{t('kt.addCharge')}</button>}
        {mine && can('maintenance.request') && <button className="link" onClick={() => { setNotice(''); setSheet('repair'); }}>{t('kt.repair')}</button>}
      </div>
      {notice && <p className="okbox" role="status">✓ {notice}</p>}
      <div className="chips">{(['queue', 'done'] as const).map((v) => <Chip key={v} active={view === v} onClick={() => setView(v)}>{t(`kt.v.${v}` as Key)}{v === 'queue' && open.length ? ` (${open.length})` : ''}</Chip>)}</div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {view === 'queue' && (!queue.data ? <Waiting on={queue} /> : open.length === 0 && refused.length === 0 ? <Empty text={t('kt.nothing')} /> : (<>
        {([['TO_APPROVE', waits], ['REFUSED', refused]] as const).map(([k, l]) => l.length > 0 && <section key={k} className="kt-col" aria-label={t(`kt.g.${k}` as Key)}><h3>{t(`kt.g.${k}` as Key)} <span className="muted">{l.length}</span></h3><ul className="plain">{l.map(ticket)}</ul></section>)}
        <div className="kt-board">{STEPS.map((step) => { const at = open.filter((o) => o.status === step); return (
          <section key={step} className={`kt-col${at.length ? '' : ' none'}`} aria-label={t(`kt.g.${step}` as Key)}>
            <h3>{t(`kt.g.${step}` as Key)} <span className="muted">{at.length}</span></h3>
            {at.length === 0 ? <p className="muted small">{t('common.none')}</p> : <ul className="plain">{at.map(ticket)}</ul>}
          </section>); })}</div></>))}
      {view === 'done' && (!all.data ? <Waiting on={all} /> : all.data.items.length === 0 ? <Empty text={t('common.none')} /> : (<>
        <ul className="plain">{all.data.items.map(ticket)}</ul>
        {all.data.items.length >= limit && limit < MOST && <div className="actions"><button onClick={() => setLimit((n) => Math.min(MOST, n + PAGE))}>{t('kt.more')}</button></div>}
      </>))}
      {card && <RecipeCard base={`/v1/properties/${property!.id}`} itemId={card.itemId} name={card.name} onClose={() => setCard(null)} />}
      {sheet === 'order' && <TakeOrder base={base} locale={locale} offMenu={manage} asks={!approves} onDone={(asked) => done(asked ? t('kt.sentApproval') : '')} onClose={() => setSheet(null)} />}
      {sheet === 'charge' && <AddCharge base={base} asks={!approves} onDone={(o) => done(o.status === 'TO_APPROVE' ? t('kt.sentApproval') : t('kt.charged', { amount: money(o.total), room: o.room }))} onClose={() => setSheet(null)} />}
      {sheet === 'repair' && <AskRepair base={`/v1/properties/${property!.id}`} onDone={() => done(t('kt.repairSent'))} onClose={() => setSheet(null)} />}
    </section>
  );
}

function Ticket({ o, busy, manage, approves, onStep, onRecipe }: { o: Order; busy: boolean; manage: boolean; approves: boolean; onStep: (tail: string, body?: unknown) => void; onRecipe: (itemId: string, name: string) => void }) {
  const { t, locale } = useT(); const { property } = useAuth();
  const asked = o.status === 'TO_APPROVE'; const refused = o.approval?.state === 'REFUSED'; const waiting = asked || (STEPS as readonly string[]).includes(o.status); const by = o.approval?.decidedBy;
  const why = (ask: Key, tail: string) => { const r = window.prompt(t(ask)); if (r && r.trim().length >= 3) onStep(tail, { reason: r.trim() }); };
  return (
    <li className="card stack small">
      <div className="row between"><strong>{t('d.room')} {o.room} · {o.guest}</strong><span className="row">{o.source === 'GUEST' && <Badge tone="neutral">{t('kt.fromGuest')}</Badge>}<Badge tone={refused ? 'dirty' : tone(o.status)}>{t(refused ? 'kt.s.REFUSED' : `kt.s.${o.status}` as Key)}</Badge></span></div>
      <span className="muted">{o.number} · {waiting ? t('kt.minutes', { n: age(o.createdAt) }) : dateTime(o.createdAt, locale, property!.timezone)} · {money(o.total)}{o.payDigitally ? ` · ${t('kt.digital')}` : ''}</span>
      <ul className="plain">{o.lines.map((l) => <li key={l.id}><strong>{l.quantity} ×</strong> {l.name}{l.variant ? ` (${l.variant})` : ''}{l.modifiers.length ? ` + ${l.modifiers.map((m) => m.name).join(', ')}` : ''}{l.removed.length ? ` — ${t('kt.no')} ${l.removed.join(', ')}` : ''}{l.note ? <span className="muted"> — {l.note}</span> : null} {l.menuItemId ? <button className="link" onClick={() => onRecipe(l.menuItemId!, l.name)}>{t('rc.howTo')}</button> : <span className="muted">{t('kt.offMenuTag')} · {t('kt.each', { price: money(l.unitPrice) })}</span>}</li>)}</ul>
      {waiting && o.movedFrom && <span className="warnbox">{t('kt.movedFrom', { from: o.movedFrom, room: o.room })}</span>}
      {o.note && <span className="warnbox">{o.note}</span>}{o.cancelReason && !refused && <span className="muted">{o.cancelReason}</span>}
      {refused && <span className="warnbox">{by ? t('kt.refusedBy', { name: by, why: o.cancelReason ?? '' }) : o.cancelReason}</span>}
      {o.approval?.state === 'APPROVED' && by && <span className="muted">{t('kt.approvedBy', { name: by })}</span>}
      {asked && <span className="muted">{o.approval?.askedBy ? `${t('kt.askedBy', { name: o.approval.askedBy })} ` : ''}{t(o.alreadyGiven ? 'kt.waitsCharge' : 'kt.waitsOrder')}</span>}
      {o.status === 'NEW' && !manage && <span className="muted">{t('kt.waitsForKitchen')}</span>}
      <div className="row wrap">
        {asked && approves && <><button className="primary" disabled={busy} onClick={() => onStep('approve')}>{t(o.alreadyGiven ? 'kt.approveCharge' : 'kt.approve')}</button><button disabled={busy} onClick={() => why('kt.refuseWhy', 'refuse')}>{t('kt.refuse')}</button></>}
        {manage && o.status === 'NEW' && <button className="primary" disabled={busy} onClick={() => onStep('prepare')}>{t('kt.prepare')}</button>}
        {manage && o.status === 'PREPARING' && <button className="primary" disabled={busy} onClick={() => onStep('ready')}>{t('kt.ready')}</button>}
        {o.status === 'READY' && <button className="primary" disabled={busy} onClick={() => onStep('deliver')}>{t('kt.deliver')}</button>}
        {!asked && !refused && <DocButtons kind="order" refId={o.id} labels={{ open: 'doc.printSlip' }} />}
        {waiting && !(asked && approves) && <button className="link" disabled={busy} onClick={() => why('kt.cancelWhy', 'cancel')}>{t('kt.cancel')}</button>}
      </div>
    </li>
  );
}

const priceOk = (s: string) => /^\d{1,9}(\.\d{1,2})?$/.test(s.trim()) && Number(s) > 0;

/** Something the guest had that is not on the menu: it goes on the bill of their room at once, taxed like other food; from someone who has to ask (`asks`), once it is approved. */
function AddCharge({ base, asks, onDone, onClose }: { base: string; asks: boolean; onDone: (o: Order) => void; onClose: () => void }) {
  const { t } = useT(); const key = useState(newKey)[0];   // pressing again after a lost answer must not bill the guest twice
  const stays = useLive<{ items: Stay[] }>(`${base}/in-house`, 120_000);
  const [stay, setStay] = useState(''); const [name, setName] = useState(''); const [price, setPrice] = useState(''); const [qty, setQty] = useState('1'); const [digital, setDigital] = useState(false);
  const { busy, problem, run } = useAction();
  const n = Number(qty); const ready = !!stay && name.trim().length >= 2 && priceOk(price) && Number.isInteger(n) && n >= 1 && n <= 99;
  const room = stays.data?.items.find((s) => s.reservationRoomId === stay)?.room;
  const go = async () => { const o = await run(() => api<Order>('POST', `${base}/charges`, { reservationRoomId: stay, name: name.trim(), price: price.trim(), quantity: n, payDigitally: digital }, { 'idempotency-key': key })); if (o) onDone(o); };
  return (
    <Sheet title={t('kt.addCharge')} onClose={onClose}>
      <p className="muted small">{t(asks ? 'kt.chargeHintAsk' : 'kt.chargeHint')}</p>
      {!stays.data ? <Waiting on={stays} /> : (<>
        <label>{t('d.room')}<select value={stay} onChange={(e) => setStay(e.target.value)}><option value="">—</option>{stays.data.items.map((s) => <option key={s.reservationRoomId} value={s.reservationRoomId}>{s.room} · {s.guest}</option>)}</select></label>
        <label>{t('kt.chargeFor')}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder={t('kt.chargeEx')} /></label>
        <div className="grid2"><label>{t('kt.priceEach')}<input inputMode="decimal" dir="ltr" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
          <label>{t('kt.howMany')}<input inputMode="numeric" dir="ltr" value={qty} onChange={(e) => setQty(e.target.value)} /></label></div>
        <label className="row"><input type="checkbox" checked={digital} onChange={(e) => setDigital(e.target.checked)} /> {t('kt.payDigital')}</label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || !ready} onClick={go}>{ready && room ? t(asks ? 'kt.chargeAsk' : 'kt.chargeGo', { amount: money({ amount: (Number(price) * n).toFixed(2), currency: houseCurrency() }), room }) : t('kt.addCharge')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </>)}
    </Sheet>
  );
}

const FAULTS = ['APPLIANCE', 'ELECTRICAL', 'PLUMBING', 'SAFETY', 'FUMIGATION', 'OTHER'] as const;
/** Something in the kitchen is broken: tell maintenance, without opening the hotel's whole list of repairs. */
function AskRepair({ base, onDone, onClose }: { base: string; onDone: () => void; onClose: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [title, setTitle] = useState(''); const [kind, setKind] = useState<string>('APPLIANCE'); const [more, setMore] = useState(''); const [urgent, setUrgent] = useState(false);
  const go = async () => { if (await run(() => api('POST', `${base}/work-orders`, { title: title.trim(), category: kind, priority: urgent ? 1 : 3, area: 'Kitchen', ...(more.trim() ? { description: more.trim() } : {}) }))) onDone(); };
  return (
    <Sheet title={t('kt.repair')} onClose={onClose}>
      <p className="muted small">{t('mw.requestNote')}</p>
      <label>{t('mt.title')}<input value={title} maxLength={160} onChange={(e) => setTitle(e.target.value)} placeholder={t('kt.repairEx')} /></label>
      <label>{t('mt.category')}<select value={kind} onChange={(e) => setKind(e.target.value)}>{FAULTS.map((c) => <option key={c} value={c}>{t(`mt.c.${c}` as Key)}</option>)}</select></label>
      <label>{t('mw.details')}<textarea rows={3} maxLength={2000} value={more} onChange={(e) => setMore(e.target.value)} /></label>
      <label className="row"><input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} /> {t('mt.p.1')}</label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || title.trim().length < 3} onClick={go}>{t('mw.send')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

interface Opt { id: string; name: string; priceDelta: Amount; active: boolean }
interface Grp { id: string; name: string; minSelect: number; maxSelect: number; options: Opt[] }
interface Full extends Card { variantList: Array<{ id: string; name: string; price: Amount; active: boolean }>; modifierGroups: Grp[]; removableIngredients: string[]; minQuantity: number; maxQuantity: number; specialInstructions: boolean }
interface Line { key: number; item: Card | null; offName?: string; variantId: string | null; variantName: string | null; unit: number; optionIds: string[]; optionNames: string[]; removed: string[]; note: string; qty: number }
let lineKey = 0;

function TakeOrder({ base, locale, offMenu, asks, onDone, onClose }: { base: string; locale: string; offMenu: boolean; asks: boolean; onDone: (asked: boolean) => void; onClose: () => void }) {
  const { t } = useT();
  const root = base.replace(/\/fnb$/, '');
  const stays = useLive<{ items: Stay[] }>(`${base}/in-house`, 120_000);
  const outlets = useLive<{ items: Array<{ id: string; name: string; status: string }> }>(`${root}/outlets`, 120_000);
  const [outlet, setOutlet] = useState('');
  const cur = outlet || outlets.data?.items.find((o) => o.status === 'ACTIVE')?.id || '';
  const tree = useLive<Tree>(cur ? `${root}/outlets/${cur}/menu` : null, 60_000);
  const [stay, setStay] = useState(''); const [lines, setLines] = useState<Line[]>([]); const [note, setNote] = useState(''); const [digital, setDigital] = useState(false);
  const [choosing, setChoosing] = useState<Card | null>(null);
  const { busy, problem, run } = useAction();
  const total = lines.reduce((a, l) => a + l.unit * l.qty, 0); const ask = asks && lines.some((l) => !l.item);
  const go = async () => { if (await run(() => api('POST', `${base}/orders`, { reservationRoomId: stay, payDigitally: digital, ...(note.trim() ? { note: note.trim() } : {}), lines: lines.map((l) => (!l.item ? { name: l.offName, price: l.unit.toFixed(2), quantity: l.qty } : { menuItemId: l.item.id, quantity: l.qty, ...(l.variantId ? { variantId: l.variantId } : {}), modifierOptionIds: l.optionIds, removed: l.removed, ...(l.note.trim() ? { note: l.note.trim() } : {}) })) }))) onDone(ask); };
  const cards = (tree.data?.menus ?? []).filter((m) => m.status === 'ACTIVE');
  return (
    <Sheet title={t('kt.newOrder')} onClose={onClose}>
      {!stays.data || !outlets.data ? <Waiting on={[stays, outlets]} /> : (<>
        <label>{t('d.room')}<select value={stay} onChange={(e) => setStay(e.target.value)}><option value="">—</option>{stays.data.items.map((s) => <option key={s.reservationRoomId} value={s.reservationRoomId}>{s.room} · {s.guest}</option>)}</select></label>
        {outlets.data.items.length > 1 && <label>{t('mn.outlet')}<select value={cur} onChange={(e) => setOutlet(e.target.value)}>{outlets.data.items.filter((o) => o.status === 'ACTIVE').map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
        {tree.data && cards.every((m) => m.categories.every((c) => c.items.length === 0)) && <p className="muted">{t('kt.noMenu')}</p>}
        {cards.map((m) => m.categories.filter((c) => c.items.length).map((c) => (<div key={c.id} className="stack"><h3>{locale === 'ur' && c.nameUr ? c.nameUr : c.name}</h3>
          {c.items.map((i) => <ItemCard key={i.id} c={i} locale={locale} action={<div className="row"><button disabled={!i.orderable} onClick={() => setChoosing(i)}>{t('mn.addToOrder')}</button></div>} />)}</div>)))}
        {offMenu && <OffMenu onAdd={(offName, unit, qty) => setLines((x) => [...x, { key: ++lineKey, item: null, offName, unit, qty, variantId: null, variantName: null, optionIds: [], optionNames: [], removed: [], note: '' }])} />}
        {lines.length > 0 && <div className="stack"><h3>{t('kt.yourOrder')}</h3>{lines.map((l) => (
          <div key={l.key} className="row between small"><span>{l.qty} × {l.item?.name ?? l.offName}{l.variantName ? ` (${l.variantName})` : ''}{l.optionNames.length ? ` + ${l.optionNames.join(', ')}` : ''}{l.removed.length ? ` — ${t('kt.no')} ${l.removed.join(', ')}` : ''}{l.note ? ` — ${l.note}` : ''}</span>
            <button className="link" onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>{t('mn.remove')}</button></div>))}</div>}
        <label>{t('common.note')}<input value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <label className="row"><input type="checkbox" checked={digital} onChange={(e) => setDigital(e.target.checked)} /> {t('kt.payDigital')}</label>
        <div className="row between"><strong>{t('tax.total')}</strong><strong>{money({ amount: total.toFixed(2), currency: houseCurrency() })}</strong></div>
        {ask && <p className="warnbox small" role="note">{t('kt.askFirst')}</p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button className="primary" disabled={busy || !stay || lines.length === 0} onClick={go}>{t(ask ? 'kt.sendApproval' : 'kt.send')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
      </>)}
      {choosing && <Choose base={root} card={choosing} onAdd={(l) => { setLines((x) => [...x, { ...l, key: ++lineKey }]); setChoosing(null); }} onClose={() => setChoosing(null)} />}
    </Sheet>
  );
}

/** A dish the kitchen makes for this guest that is not on the menu: what it is and what it costs. */
function OffMenu({ onAdd }: { onAdd: (name: string, unit: number, qty: number) => void }) {
  const { t } = useT(); const [name, setName] = useState(''); const [price, setPrice] = useState(''); const [qty, setQty] = useState('1');
  const n = Number(qty); const ok = name.trim().length >= 2 && priceOk(price) && Number.isInteger(n) && n >= 1 && n <= 99;
  return (
    <details className="card inner"><summary>{t('kt.offMenu')}</summary>
      <div className="stack">
        <label>{t('kt.offMenuName')}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>
        <div className="grid2"><label>{t('kt.priceEach')}<input inputMode="decimal" dir="ltr" value={price} onChange={(e) => setPrice(e.target.value)} /></label>
          <label>{t('kt.howMany')}<input inputMode="numeric" dir="ltr" value={qty} onChange={(e) => setQty(e.target.value)} /></label></div>
        <div className="row"><button disabled={!ok} onClick={() => { onAdd(name.trim(), Number(price), n); setName(''); setPrice(''); setQty('1'); }}>{t('mn.addToOrder')}</button></div>
      </div></details>
  );
}

/** What the guest wants on this dish: the size, the extras, anything to leave out, and the quantity. */
function Choose({ base, card, onAdd, onClose }: { base: string; card: Card; onAdd: (l: Omit<Line, 'key'>) => void; onClose: () => void }) {
  const { t } = useT();
  const d = useLive<Full>(`${base}/menu-items/${card.id}`, 300_000);
  const [size, setSize] = useState(''); const [picked, setPicked] = useState<string[]>([]); const [removed, setRemoved] = useState<string[]>([]); const [qty, setQty] = useState(1); const [note, setNote] = useState('');
  const x = d.data;
  if (!x) return <Sheet title={card.name} onClose={onClose}><Waiting on={d} /></Sheet>;
  const sizes = x.variantList.filter((v) => v.active);
  const chosen = sizes.find((v) => v.id === size);
  const opts = x.modifierGroups.flatMap((g) => g.options.filter((o) => o.active));
  const unit = Number(chosen ? chosen.price.amount : (x.discountedPrice ?? x.price).amount) + picked.reduce((a, id) => a + Number(opts.find((o) => o.id === id)?.priceDelta.amount ?? 0), 0);
  const okGroups = x.modifierGroups.every((g) => { const n = picked.filter((id) => g.options.some((o) => o.id === id)).length; return n >= g.minSelect && n <= g.maxSelect; });
  const flip = (g: Grp, id: string) => setPicked((p) => (p.includes(id) ? p.filter((y) => y !== id) : g.maxSelect === 1 ? [...p.filter((y) => !g.options.some((o) => o.id === y)), id] : [...p, id]));
  return (
    <Sheet title={x.name} onClose={onClose}>
      {sizes.length > 0 && <fieldset className="stack"><legend>{t('mn.size')}</legend>{sizes.map((v) => <label key={v.id} className="row"><input type="radio" name="size" checked={size === v.id} onChange={() => setSize(v.id)} /> {v.name} · {money(v.price)}</label>)}</fieldset>}
      {x.modifierGroups.map((g) => (
        <fieldset key={g.id} className="stack"><legend>{g.name}{g.minSelect > 0 ? ` · ${t('mn.required')}` : ''}</legend>
          {g.options.filter((o) => o.active).map((o) => <label key={o.id} className="row"><input type={g.maxSelect === 1 ? 'radio' : 'checkbox'} name={g.id} checked={picked.includes(o.id)} onChange={() => flip(g, o.id)} /> {o.name}{Number(o.priceDelta.amount) ? ` · +${money(o.priceDelta)}` : ''}</label>)}</fieldset>))}
      {x.removableIngredients.length > 0 && <fieldset className="stack"><legend>{t('mn.leaveOut')}</legend>{x.removableIngredients.map((r) => <label key={r} className="row"><input type="checkbox" checked={removed.includes(r)} onChange={() => setRemoved((p) => (p.includes(r) ? p.filter((y) => y !== r) : [...p, r]))} /> {t('kt.no')} {r}</label>)}</fieldset>}
      {x.specialInstructions && <label>{t('mn.instructions')}<input value={note} maxLength={160} onChange={(e) => setNote(e.target.value)} /></label>}
      <div className="row"><button aria-label="−" onClick={() => setQty(Math.max(x.minQuantity, qty - 1))}>−</button><strong style={{ minWidth: 24, textAlign: 'center' }}>{qty}</strong><button aria-label="+" onClick={() => setQty(Math.min(x.maxQuantity, qty + 1))}>+</button></div>
      <div className="actions"><button className="primary" disabled={(sizes.length > 0 && !chosen) || !okGroups} onClick={() => onAdd({ item: card, variantId: chosen?.id ?? null, variantName: chosen?.name ?? null, unit, optionIds: picked, optionNames: picked.map((id) => opts.find((o) => o.id === id)?.name ?? ''), removed, note, qty })}>{t('mn.addToOrder')} · {money({ amount: (unit * qty).toFixed(2), currency: houseCurrency() })}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}
