import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useRoute, useSetQuery } from '../shell/router.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { PrintButton, Printable } from '../ui/Printable.js';

// Phase 3 G4 (docs/opera-gap-analysis/04-phase-3-plan.md): purchase orders, goods received, and the supplier's bill set beside both (31.11).
type Status = 'PENDING' | 'REJECTED' | 'APPROVED' | 'SENT' | 'RECEIVED' | 'CLOSED' | 'CANCELLED';
type Tone = 'neutral' | 'warn' | 'clean' | 'urgent';
const TONE: Record<Status, Tone> = { PENDING: 'warn', REJECTED: 'urgent', APPROVED: 'clean', SENT: 'neutral', RECEIVED: 'clean', CLOSED: 'neutral', CANCELLED: 'neutral' };
interface Row { id: string; number: string; supplier: string; status: Status; partly: boolean; total: string; currency: string; orderedOn: string; expectedOn: string | null; late: boolean; raisedBy: string | null; what: string; bill: 'DIFFERENT' | 'AWAITED' | 'IN' | null }
interface Line { id: string; stockItemId: string | null; description: string; qty: number; unit: string; price: string; total: string; received: number; billed: number | null; account: string | null }
interface Diff { kind: 'QTY' | 'PRICE' | 'EXTRA'; what: string; billed: string; agreed: string | null; unit: string | null }
interface Bill { id: string; billNo: string; billDate: string; total: string; paid: string; voucherStatus: string; state: 'MATCHED' | 'DIFFERENT' | 'ACCEPTED' | null; differences: Diff[]; recordedBy: string | null; mine: boolean; acceptedBy: string | null; acceptNote: string | null }
interface Receipt { id: string; number: string; on: string; note: string | null; by: string | null; voided: boolean; voidReason: string | null; voidedBy: string | null; lines: Array<{ lineId: string; description: string; unit: string; qty: number }> }
interface Order { id: string; number: string; version: number; status: Status; currency: string; total: string; orderedOn: string; expectedOn: string | null; note: string | null; supplier: { id: string; name: string; phone: string | null; email: string | null; contact: string | null };
  raisedBy: string | null; mine: boolean; decidedBy: string | null; decisionNote: string | null; withinLimit: boolean; sentBy: string | null; sentAt: string | null; sentHow: 'EMAIL' | 'PRINT' | 'PHONE' | null; sentTo: string | null; endedBy: string | null; endReason: string | null; lines: Line[]; receipts: Receipt[]; hasBill: boolean; bills: Bill[] }
interface StockOpt { id: string; name: string; unit: 'g' | 'ml' | 'pcs'; orderUnit: string; onHand: number; reorderLevel: number | null; low: boolean; price: string }
interface Options { today: string; currency: string; limit: string; suppliers: Array<{ id: string; name: string; email: string | null }>; stock: StockOpt[] }
const BUY: Record<StockOpt['unit'], string[]> = { g: ['kg', 'g'], ml: ['l', 'ml'], pcs: ['pcs'] };
const amountOk = (v: string) => /^\d{1,11}(\.\d{1,2})?$/.test(v.trim());
const qtyOk = (v: string) => /^\d{1,7}(\.\d{1,3})?$/.test(v.trim()) && Number(v) > 0;
const clean = (v: string) => v.replace(/[^\d.]/g, '');
const round3 = (v: number) => Math.round(v * 1000) / 1000;
/** Kept left to right as one piece, so a quantity and its unit stay together in Urdu. */
const q = (v: number | string, unit: string) => `\u2066${Number(v).toLocaleString('en-US', { maximumFractionDigits: 3 })} ${unit}\u2069`;

/** The branch's purchase orders: what still needs someone first, each opening its own sheet. */
export function Purchases() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction(); const route = useRoute(); const setQuery = useSetQuery();
  const base = `/v1/properties/${property!.id}/purchase-orders`; const open = route.query.get('order');
  const [show, setShow] = useState<'open' | 'all'>('open'); const [rows, setRows] = useState<Row[] | null>(null); const [form, setForm] = useState<Order | 'new' | null>(null); const [done, setDone] = useState('');
  const load = async () => { const r = await run(() => api<{ items: Row[] }>('GET', `${base}?show=${show}`)); if (r) setRows(r.items); };
  useEffect(() => { setRows(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [base, show]);
  return (
    <section className="stack">
      <div className="row between wrap"><h2>{t('pur.title')}</h2>{can('purchase.raise') && <button className="primary" onClick={() => { setDone(''); setForm('new'); }}>{t('pur.new')}</button>}</div>
      <p className="muted">{t(can('purchase.approve') || can('finance.view') ? 'pur.help' : 'pur.helpKitchen')}</p>
      {done && <p className="okbox" role="status">{done}</p>}
      <label>{t('pur.show')}<select value={show} onChange={(e) => setShow(e.target.value as 'open' | 'all')}><option value="open">{t('pur.showOpen')}</option><option value="all">{t('pur.showAll')}</option></select></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!rows ? !problem && <Spinner /> : rows.length === 0 ? <p className="muted">{t(show === 'open' ? 'pur.noneOpen' : 'pur.none')}</p> : (
        <ul className="plain stack" aria-label={t('pur.title')}>{rows.map((r) => (
          <li key={r.id} className="card stack">
            <div className="row between wrap"><span className="row wrap"><button type="button" className="link" onClick={() => { setDone(''); setQuery({ order: r.id }); }}><strong dir="ltr">{r.number}</strong></button><bdi>{r.supplier}</bdi></span><strong>{money(r.total, r.currency)}</strong></div>
            <div className="row wrap"><Badge tone={r.partly ? 'warn' : TONE[r.status]}>{t(r.partly ? 'pur.st.PARTLY' : `pur.st.${r.status}` as Key)}</Badge>
              {r.late && <Badge tone="urgent">{t('pur.late')}</Badge>}{r.bill && <Badge tone={r.bill === 'DIFFERENT' ? 'urgent' : r.bill === 'AWAITED' ? 'warn' : 'clean'}>{t(`pur.bill.${r.bill}` as Key)}</Badge>}</div>
            <p className="muted small"><bdi>{r.what}</bdi><br />{t('pur.orderedOn', { d: shortDate(r.orderedOn, locale), who: r.raisedBy ?? '—' })}{r.expectedOn && ` · ${t('pur.neededBy', { d: shortDate(r.expectedOn, locale) })}`}</p>
          </li>))}</ul>)}
      {form && <OrderForm base={base} order={form === 'new' ? null : form} onClose={() => setForm(null)} onSaved={(id, text) => { setForm(null); setDone(text); setQuery({ order: id }); void load(); }} />}
      {open && !form && <OrderSheet key={open} base={base} id={open} onEdit={setForm} onChanged={() => void load()} onClose={() => setQuery({ order: null })} />}
    </section>
  );
}

interface FormLine { stockItemId: string; description: string; qty: string; unit: string; price: string }
const emptyLine = (): FormLine => ({ stockItemId: '', description: '', qty: '', unit: '', price: '' });
function OrderForm({ base, order, onClose, onSaved }: { base: string; order: Order | null; onClose: () => void; onSaved: (id: string, text: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [o, setO] = useState<Options | null>(null);
  const [f, setF] = useState({ supplierId: order?.supplier.id ?? '', expectedOn: order?.expectedOn ?? '', note: order?.note ?? '' });
  const [lines, setLines] = useState<FormLine[]>(order ? order.lines.map((l) => ({ stockItemId: l.stockItemId ?? '', description: l.description, qty: String(l.qty), unit: l.unit, price: l.price })) : [emptyLine()]);
  useEffect(() => { void run(() => api<Options>('GET', `${base}/options`)).then((r) => r && setO(r)); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  const set = (i: number, x: Partial<FormLine>) => setLines((ls) => ls.map((l, k) => (k === i ? { ...l, ...x } : l)));
  const pick = (i: number, id: string) => { const s = o!.stock.find((x) => x.id === id); set(i, s ? { stockItemId: id, description: s.name, unit: s.orderUnit, price: Number(s.price) > 0 ? s.price : '' } : { stockItemId: '', description: '', unit: '', price: '' }); };
  const lineOk = (l: FormLine) => (l.stockItemId !== '' || l.description.trim().length > 0) && qtyOk(l.qty) && l.unit.trim().length > 0 && amountOk(l.price);
  const total = lines.reduce((s, l) => s + (lineOk(l) ? Math.round(Number(l.qty) * Number(l.price) * 100) / 100 : 0), 0);
  const low = (o?.stock ?? []).filter((s) => s.low && !lines.some((l) => l.stockItemId === s.id));
  // what is running low, enough to bring each back to twice its reorder level
  const addLow = () => setLines((ls) => [...ls.filter((l) => l.stockItemId || l.description || l.qty), ...low.map((s) => ({ stockItemId: s.id, description: s.name, qty: String(round3(Math.max((s.reorderLevel ?? 0) * 2 - s.onHand, s.reorderLevel ?? 1)) || 1), unit: s.orderUnit, price: Number(s.price) > 0 ? s.price : '' }))]);
  const save = async () => {
    const body = { ...(order ? { version: order.version } : {}), supplierId: f.supplierId, expectedOn: f.expectedOn || null, note: f.note.trim() || null, lines: lines.map((l) => ({ ...(l.stockItemId ? { stockItemId: l.stockItemId } : { description: l.description.trim() }), qty: Number(l.qty), unit: l.unit.trim(), price: l.price.trim() })) };
    const r = await run(() => api<{ id: string; status: Status }>(order ? 'PUT' : 'POST', order ? `${base}/${order.id}` : base, body)); if (r) onSaved(r.id, t(r.status === 'APPROVED' ? 'pur.done.READY' : 'pur.done.WAITS'));
  };
  return (
    <Sheet sticky wide title={order ? t('pur.edit', { n: order.number }) : t('pur.new')} onClose={onClose}>
      {!o ? problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner /> : (
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {o.suppliers.length === 0 && <p className="warnbox">{t('pur.noSuppliers')}</p>}
          <div className="grid2"><label>{t('pur.supplier')}<select value={f.supplierId} required onChange={(e) => setF({ ...f, supplierId: e.target.value })}><option value="">—</option>{o.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
            <label>{t('pur.needed')} ({t('common.optional')})<input type="date" min={o.today} value={f.expectedOn} dir="ltr" onChange={(e) => setF({ ...f, expectedOn: e.target.value })} /></label></div>
          {low.length > 0 && <div className="row wrap"><button type="button" onClick={addLow}>{t('pur.addLow', { n: low.length })}</button><span className="muted small"><bdi>{low.slice(0, 5).map((s) => s.name).join(', ')}</bdi></span></div>}
          {lines.map((l, i) => { const s = o.stock.find((x) => x.id === l.stockItemId); return (
            <fieldset key={i} className="card inner stack"><legend>{t('pur.lineN', { n: i + 1 })}</legend>
              <div className="grid2"><label>{t('pur.item')}<select value={l.stockItemId} onChange={(e) => pick(i, e.target.value)}><option value="">{t('pur.notStock')}</option>{o.stock.filter((x) => x.id === l.stockItemId || !lines.some((y) => y.stockItemId === x.id)).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></label>
                {s ? <p className="muted small">{t('pur.onHand', { v: q(round3(s.onHand), s.orderUnit) })}</p> : <label>{t('pur.what')}<input value={l.description} maxLength={200} onChange={(e) => set(i, { description: e.target.value })} /></label>}</div>
              <div className="grid3"><label>{t('pur.qty')}<input inputMode="decimal" value={l.qty} dir="ltr" onChange={(e) => set(i, { qty: clean(e.target.value) })} /></label>
                <label>{t('pur.unit')}{s ? <select value={l.unit} onChange={(e) => set(i, { unit: e.target.value })}>{BUY[s.unit].map((x) => <option key={x} value={x}>{x}</option>)}</select> : <input value={l.unit} maxLength={20} placeholder={t('pur.unitHint')} onChange={(e) => set(i, { unit: e.target.value })} />}</label>
                <label>{t('pur.price')}<input inputMode="decimal" value={l.price} dir="ltr" onChange={(e) => set(i, { price: clean(e.target.value) })} /></label></div>
              <div className="row between wrap"><span>{lineOk(l) ? money((Number(l.qty) * Number(l.price)).toFixed(2), o.currency) : ''}</span>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, k) => k !== i))}>{t('pur.removeLine')}</button>}</div>
            </fieldset>); })}
          <div className="row between wrap"><button type="button" disabled={lines.length >= 50} onClick={() => setLines([...lines, emptyLine()])}>{t('pur.addLine')}</button><strong>{t('pur.total')}: {money(total.toFixed(2), o.currency)}</strong></div>
          <label>{t('pur.note')} ({t('common.optional')})<textarea rows={2} value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
          <p className="muted small">{total > 0 && total <= Number(o.limit) ? t('pur.withinLimit', { v: money(o.limit, o.currency) }) : t('pur.willWait')}</p>
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !f.supplierId || !lines.every(lineOk) || total <= 0}>{t(order ? 'pur.saveChange' : 'pur.raise')}</button></div>
        </form>)}
    </Sheet>
  );
}

type Panel = 'reject' | 'send' | 'receive' | 'bill' | 'cancel' | 'close' | { voids: Receipt } | { accept: Bill } | null;
function OrderSheet({ base, id, onEdit, onChanged, onClose }: { base: string; id: string; onEdit: (o: Order) => void; onChanged: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { busy, problem, run } = useAction(); const withStepUp = useStepUp();
  const [o, setO] = useState<Order | null>(null); const [panel, setPanel] = useState<Panel>(null); const [done, setDone] = useState(''); const [warn, setWarn] = useState(false);
  const url = `${base}/${id}`; const load = async () => { const r = await run(() => api<Order>('GET', url)); if (r) setO(r); };
  useEffect(() => { void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [url]);
  const finish = (text: string, w = false) => { setPanel(null); setDone(text); setWarn(w); void load(); onChanged(); };
  if (!o) return <Sheet title={t('pur.title')} onClose={onClose}>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</Sheet>;
  const cash = (v: string) => money(v, o.currency); const d = (x: string) => shortDate(x, locale); const full = (x: string) => new Date(`${x}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); const go = (p: Panel) => { setDone(''); setPanel(p); };
  const raise = can('purchase.raise'); const got = o.lines.some((l) => l.received > 0); const live = o.bills.filter((b) => b.state); const partly = o.status === 'SENT' && got;
  const billable = ['SENT', 'RECEIVED', 'CLOSED'].includes(o.status) && can('finance.prepare');
  const diffText = (x: Diff) => t(`pur.diff.${x.kind}` as Key, { what: x.what, billed: x.kind === 'QTY' ? q(x.billed, x.unit ?? '') : cash(x.billed), agreed: x.kind === 'QTY' ? q(x.agreed ?? 0, x.unit ?? '') : x.agreed ? cash(x.agreed) : '' });
  return (
    <Sheet wide title={`${t('pur.order')} \u2066${o.number}\u2069`} onClose={onClose}>
      <div className="stack">
        <div className="stack no-print">
          <div className="row wrap"><Badge tone={partly ? 'warn' : TONE[o.status]}>{t(partly ? 'pur.st.PARTLY' : `pur.st.${o.status}` as Key)}</Badge></div>
          {done && <p className={warn ? 'warnbox' : 'okbox'} role="status">{done}</p>}
          <p className="muted small">{t('pur.raisedBy', { who: o.raisedBy ?? '—' })}
            {o.status === 'REJECTED' ? <><br />{t('pur.rejectedBy', { who: o.decidedBy ?? '—', why: o.decisionNote ?? '' })}</> : o.decidedBy ? <><br />{t('pur.approvedBy', { who: o.decidedBy })}{o.decisionNote && ` · ${o.decisionNote}`}</> : o.withinLimit && <><br />{t('pur.noApproval')}</>}
            {o.sentHow && o.sentAt && <><br />{t(`pur.sent.${o.sentHow}` as Key, { who: o.sentBy ?? '—', d: new Date(o.sentAt).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', timeZone: property!.timezone }), to: o.sentTo ?? '' })}</>}
            {o.endReason && <><br />{t(o.status === 'CLOSED' ? 'pur.closedBy' : 'pur.cancelledBy', { who: o.endedBy ?? '—', why: o.endReason })}</>}</p>
          {o.status === 'PENDING' && o.mine && can('purchase.approve') && <p className="muted">{t('pur.notYourself')}</p>}
          <ErrorLine code={problem?.code} detail={problem?.detail} />
          <div className="row wrap">
            {o.status === 'PENDING' && !o.mine && can('purchase.approve') && <><button className="primary" disabled={busy} onClick={async () => { if (await run(() => api('POST', `${url}/decide`, { approve: true, version: o.version }))) finish(t('pur.done.APPROVED')); }}>{t('pur.approve')}</button><button onClick={() => go('reject')}>{t('pur.sendBack')}</button></>}
            {(o.status === 'PENDING' || o.status === 'REJECTED') && raise && <button className={o.status === 'REJECTED' ? 'primary' : undefined} onClick={() => onEdit(o)}>{t('pur.change')}</button>}
            {o.status === 'APPROVED' && raise && <button className="primary" onClick={() => go('send')}>{t('pur.send')}</button>}
            {o.status === 'SENT' && can('purchase.receive') && <button className="primary" onClick={() => go('receive')}>{t('pur.receive')}</button>}
            {billable && <button className={o.status !== 'SENT' && !live.length ? 'primary' : undefined} onClick={() => go('bill')}>{t('pur.recordBill')}</button>}
            {o.status === 'SENT' && raise && <button onClick={() => go('send')}>{t('pur.sendAgain')}</button>}
            {['APPROVED', 'SENT', 'RECEIVED', 'CLOSED'].includes(o.status) && <PrintButton />}
            {raise && o.status === 'SENT' && got && <button className="link" onClick={() => go('close')}>{t('pur.closeShort')}</button>}
            {raise && ['PENDING', 'REJECTED', 'APPROVED', 'SENT'].includes(o.status) && !got && !o.hasBill && <button className="link" onClick={() => go('cancel')}>{t('pur.cancel')}</button>}
          </div>
        </div>
        <Printable title={`${t('pur.order')} ${o.number}`}>
          <div className="stack">
            <h3>{t('pur.order')} <span dir="ltr">{o.number}</span></h3>
            <div className="grid2"><p><span className="muted small">{t('pur.supplier')}</span><br /><strong><bdi>{o.supplier.name}</bdi></strong>{o.supplier.contact && <><br /><bdi>{o.supplier.contact}</bdi></>}{o.supplier.phone && <><br /><span dir="ltr">{o.supplier.phone}</span></>}</p>
              <p><span className="muted small">{t('pur.for')}</span><br /><strong><bdi>{property!.name}</bdi></strong><br />{t('pur.date', { d: full(o.orderedOn) })}{o.expectedOn && <><br />{t('pur.neededBy', { d: full(o.expectedOn) })}</>}</p></div>
            <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('pur.item')}</th><th scope="col">{t('pur.qty')}</th><th scope="col">{t('pur.price')}</th><th scope="col">{t('pur.total')}</th>{got && <th scope="col" className="no-print">{t('pur.received')}</th>}{live.length > 0 && <th scope="col" className="no-print">{t('pur.billed')}</th>}</tr></thead>
              <tbody>{o.lines.map((l) => <tr key={l.id}><th scope="row"><bdi>{l.description}</bdi></th><td>{q(l.qty, l.unit)}</td><td>{cash(l.price)}</td><td>{cash(l.total)}</td>{got && <td className="no-print">{q(l.received, l.unit)}</td>}{live.length > 0 && <td className="no-print">{q(l.billed ?? 0, l.unit)}</td>}</tr>)}</tbody>
              <tfoot><tr><th scope="row" colSpan={3}>{t('pur.total')}</th><td><strong>{cash(o.total)}</strong></td>{got && <td className="no-print" />}{live.length > 0 && <td className="no-print" />}</tr></tfoot></table></div>
            {o.note && <p><bdi>{o.note}</bdi></p>}
          </div>
        </Printable>
        <div className="stack no-print">
          {o.receipts.length > 0 && <><h3>{t('pur.receipts')}</h3><ul className="plain stack">{o.receipts.map((g) => (
            <li key={g.id} className="card inner stack"><div className="row wrap"><strong dir="ltr">{g.number}</strong><span>{t('pur.receivedOn', { d: d(g.on), who: g.by ?? '—' })}</span>{g.voided && <Badge tone="neutral">{t('pur.voided')}</Badge>}</div>
              <p className="small">{g.lines.map((l, i) => <span key={l.lineId}>{i > 0 && ' · '}<bdi>{l.description}: {q(l.qty, l.unit)}</bdi></span>)}{g.note && <><br /><span className="muted"><bdi>{g.note}</bdi></span></>}{g.voided && <><br /><span className="muted">{t('pur.voidedBy', { who: g.voidedBy ?? '—', why: g.voidReason ?? '' })}</span></>}</p>
              {!g.voided && !o.hasBill && can('purchase.receive') && <div><button className="link" onClick={() => go({ voids: g })}>{t('pur.voidReceipt')}</button></div>}</li>))}</ul></>}
          {o.bills.length > 0 && <><h3>{t('pur.bills')}</h3><ul className="plain stack">{o.bills.map((b) => (
            <li key={b.id} className="card inner stack"><div className="row between wrap"><span className="row wrap"><strong dir="ltr">{b.billNo}</strong><span>{d(b.billDate)}</span>
              {b.state ? <Badge tone={b.state === 'DIFFERENT' ? 'urgent' : b.state === 'ACCEPTED' ? 'warn' : 'clean'}>{t(`pur.match.${b.state}` as Key)}</Badge> : <Badge tone="neutral">{t(`fin.sb.${b.voucherStatus}` as Key)}</Badge>}</span><strong>{cash(b.total)}</strong></div>
              {b.differences.length > 0 && <ul className="small">{b.differences.map((x, i) => <li key={i}>{diffText(x)}</li>)}</ul>}
              {b.state === 'DIFFERENT' && <p className="warnbox">{t('pur.heldBack')}</p>}{b.state === 'ACCEPTED' && <p className="muted small">{t('pur.acceptedBy', { who: b.acceptedBy ?? '—', why: b.acceptNote ?? '' })}</p>}
              {b.state === 'DIFFERENT' && can('finance.approve') && <div><button onClick={() => go({ accept: b })}>{t('pur.accept')}</button></div>}
            </li>))}</ul></>}
        </div>
      </div>
      {panel === 'reject' && <WhySheet title={t('pur.sendBack')} help={t('pur.sendBackHelp')} label={t('pur.why')} action={t('pur.sendBack')} onClose={() => setPanel(null)} save={(why) => api('POST', `${url}/decide`, { approve: false, version: o.version, note: why })} onDone={() => finish(t('pur.done.BACK'))} />}
      {panel === 'cancel' && <WhySheet title={t('pur.cancel')} help={t(o.status === 'SENT' ? 'pur.cancelSentHelp' : 'pur.cancelHelp')} label={t('pur.why')} action={t('pur.cancel')} onClose={() => setPanel(null)} save={(why) => api('POST', `${url}/cancel`, { reason: why })} onDone={() => finish(t('pur.done.CANCELLED'))} />}
      {panel === 'close' && <WhySheet title={t('pur.closeShort')} help={t('pur.closeHelp')} label={t('pur.why')} action={t('pur.closeShort')} onClose={() => setPanel(null)} save={(why) => api('POST', `${url}/close`, { reason: why })} onDone={() => finish(t('pur.done.CLOSED'))} />}
      {panel && typeof panel === 'object' && 'voids' in panel && <WhySheet title={`${t('pur.voidReceipt')} \u2066${panel.voids.number}\u2069`} help={t('pur.voidHelp')} label={t('pur.why')} action={t('pur.voidReceipt')} onClose={() => setPanel(null)} save={(why) => api('POST', `${url}/receipts/${panel.voids.id}/void`, { reason: why })} onDone={() => finish(t('pur.done.VOIDED'))} />}
      {panel && typeof panel === 'object' && 'accept' in panel && <WhySheet title={t('pur.accept')} help={panel.accept.differences.map(diffText).join(' ')} label={t('pur.acceptWhy')} action={t('pur.accept')} onClose={() => setPanel(null)} save={(why) => withStepUp(() => api('POST', `${url}/bills/${panel.accept.id}/accept`, { note: why }))} onDone={() => finish(t('pur.done.ACCEPTED'))} />}
      {panel === 'send' && <SendSheet url={url} o={o} onClose={() => setPanel(null)} onDone={() => finish(t('pur.done.SENT'))} />}
      {panel === 'receive' && <ReceiveSheet url={url} o={o} onClose={() => setPanel(null)} onDone={(full) => finish(t(full ? 'pur.done.RECEIVED' : 'pur.done.PARTLY'))} />}
      {panel === 'bill' && <BillSheet url={url} o={o} onClose={() => setPanel(null)} onDone={(state) => finish(t(state === 'MATCHED' ? 'pur.done.BILL' : 'pur.done.BILL_DIFFERS'), state !== 'MATCHED')} />}
    </Sheet>
  );
}

function WhySheet({ title, help, label, action, save, onClose, onDone }: { title: string; help: string; label: string; action: string; save: (why: string) => Promise<unknown>; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [why, setWhy] = useState('');
  return (
    <Sheet sticky title={title} onClose={onClose}><form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => save(why.trim()))) onDone(); }}>
      <p className="muted">{help}</p><label>{label}<textarea rows={2} value={why} required maxLength={300} autoFocus onChange={(e) => setWhy(e.target.value)} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button type="button" onClick={onClose}>{t('common.back')}</button><button className="primary" type="submit" disabled={busy || why.trim().length < 3}>{action}</button></div>
    </form></Sheet>
  );
}

function SendSheet({ url, o, onClose, onDone }: { url: string; o: Order; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [how, setHow] = useState<'EMAIL' | 'PRINT' | 'PHONE'>(o.supplier.email ? 'EMAIL' : 'PRINT'); const [to, setTo] = useState(o.supplier.email ?? '');
  return (
    <Sheet sticky title={t('pur.sendTitle', { who: o.supplier.name })} onClose={onClose}><form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await run(() => api('POST', `${url}/send`, { how, ...(how === 'EMAIL' ? { to: to.trim() } : {}) }))) onDone(); }}>
      <div role="radiogroup" aria-label={t('pur.how')} className="stack">{(['EMAIL', 'PRINT', 'PHONE'] as const).map((x) => <label key={x} className="row"><input type="radio" name="pur-how" checked={how === x} onChange={() => setHow(x)} />{t(`pur.how.${x}` as Key)}</label>)}</div>
      {how === 'EMAIL' ? <label>{t('pur.email')}<input type="email" required value={to} dir="ltr" onChange={(e) => setTo(e.target.value)} /></label> : <p className="muted small">{t('pur.howHelp')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button type="button" onClick={onClose}>{t('common.back')}</button><button className="primary" type="submit" disabled={busy || (how === 'EMAIL' && !to.trim())}>{t(how === 'EMAIL' ? 'pur.sendEmail' : 'pur.markSent')}</button></div>
    </form></Sheet>
  );
}

function ReceiveSheet({ url, o, onClose, onDone }: { url: string; o: Order; onClose: () => void; onDone: (full: boolean) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const left = (l: Line) => Math.max(0, round3(l.qty - l.received));
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(o.lines.map((l) => [l.id, left(l) ? String(left(l)) : '']))); const [on, setOn] = useState(''); const [note, setNote] = useState(''); const [more, setMore] = useState(false);
  const lines = o.lines.filter((l) => (v[l.id] ?? '').trim() !== '' && Number(v[l.id]) !== 0); const over = lines.filter((l) => Number(v[l.id]) > left(l) + 1e-6); const bad = lines.some((l) => !qtyOk(v[l.id]!));
  const save = async () => { const r = await run(() => api<{ status: string }>('POST', `${url}/receipts`, { lines: lines.map((l) => ({ lineId: l.id, qty: Number(v[l.id]) })), ...(on ? { receivedOn: on } : {}), note: note.trim() || null, ...(more ? { more: true } : {}) })); if (r) onDone(r.status === 'RECEIVED'); };
  return (
    <Sheet sticky title={t('pur.receiveTitle')} onClose={onClose}><form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <p className="muted">{t('pur.receiveHelp')}</p>
      {o.lines.map((l) => <label key={l.id}><span><bdi>{l.description}</bdi> ({l.unit}) <span className="muted small">{t('pur.leftOf', { left: q(left(l), l.unit), all: q(l.qty, l.unit) })}</span></span><input inputMode="decimal" value={v[l.id]} dir="ltr" onChange={(e) => setV({ ...v, [l.id]: clean(e.target.value) })} /></label>)}
      {over.length > 0 && <div className="warnbox stack"><p>{t('pur.overOrder', { what: over.map((l) => l.description).join(', ') })}</p><label className="row"><input type="checkbox" checked={more} onChange={(e) => setMore(e.target.checked)} />{t('pur.overYes')}</label></div>}
      <div className="grid2"><label>{t('pur.when')} ({t('pur.todayIfEmpty')})<input type="date" value={on} dir="ltr" onChange={(e) => setOn(e.target.value)} /></label><label>{t('pur.deliveryNote')} ({t('common.optional')})<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label></div>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button type="button" onClick={onClose}>{t('common.back')}</button><button className="primary" type="submit" disabled={busy || !lines.length || bad || (over.length > 0 && !more)}>{t('pur.receiveDo')}</button></div>
    </form></Sheet>
  );
}

interface Acct { code: string; name: string; type: string; isGroup: boolean; active: boolean; control: string | null }
/** The paper bill, typed in line by line beside what arrived. What differs is shown before it is saved. */
function BillSheet({ url, o, onClose, onDone }: { url: string; o: Order; onClose: () => void; onDone: (state: string) => void }) {
  const { t } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction(); const [accts, setAccts] = useState<Acct[]>([]);
  useEffect(() => { void run(() => api<{ items: Acct[] }>('GET', '/v1/finance/accounts')).then((r) => r && setAccts(r.items.filter((a) => !a.isGroup && a.active && (a.type === 'EXPENSE' || a.type === 'ASSET') && !a.control))); /* eslint-disable-line react-hooks/exhaustive-deps */ }, []);
  const [f, setF] = useState({ billNo: '', billDate: property!.businessDate, dueDate: '' });
  const due = (l: Line) => Math.max(0, round3(l.received - (l.billed ?? 0)));
  const [v, setV] = useState(o.lines.map((l) => ({ id: l.id, qty: due(l) ? String(due(l)) : '', amount: due(l) ? (Math.round(due(l) * Number(l.price) * 100) / 100).toFixed(2) : '', account: l.account ?? '' }))); const [extra, setExtra] = useState<Array<{ what: string; amount: string; account: string }>>([]);
  const set = (i: number, x: Partial<(typeof v)[number]>) => setV(v.map((y, k) => (k === i ? { ...y, ...x } : y))); const setX = (i: number, x: Partial<(typeof extra)[number]>) => setExtra(extra.map((y, k) => (k === i ? { ...y, ...x } : y)));
  const used = v.filter((x) => x.qty !== '' || x.amount !== ''); const all = [...used, ...extra]; const total = all.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const ok = f.billNo.trim() && f.billDate && all.length > 0 && used.every((x) => qtyOk(x.qty)) && extra.every((x) => x.what.trim().length >= 2) && all.every((x) => amountOk(x.amount) && Number(x.amount) > 0 && x.account);
  const differs = extra.length > 0 || used.some((x) => { const l = o.lines.find((y) => y.id === x.id)!; return Number(x.qty) > due(l) + 1e-6 || Math.abs(Number(x.amount) - Number(x.qty) * Number(l.price)) >= 0.995; });
  const Pick = (value: string, set2: (a: string) => void, name: string) => <label>{t('fin.expenseFor')}<select value={value} aria-label={`${name}: ${t('fin.expenseFor')}`} onChange={(e) => set2(e.target.value)}><option value="">—</option>{accts.map((a) => <option key={a.code} value={a.code}>{a.code} {a.name}</option>)}</select></label>;
  const save = async () => { const r = await run(() => api<{ state: string }>('POST', `${url}/bills`, { billNo: f.billNo.trim(), billDate: f.billDate, ...(f.dueDate ? { dueDate: f.dueDate } : {}), lines: [...used.map((x) => ({ lineId: x.id, qty: Number(x.qty), amount: x.amount, account: x.account })), ...extra.map((x) => ({ extra: x.what.trim(), amount: x.amount, account: x.account }))] })); if (r) onDone(r.state); };
  return (
    <Sheet sticky wide title={t('pur.recordBill')} onClose={onClose}><form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <p className="muted">{t('pur.billHelp')}</p>
      <div className="grid3"><label>{t('fin.billNo')}<input value={f.billNo} required maxLength={60} dir="ltr" autoFocus onChange={(e) => setF({ ...f, billNo: e.target.value })} /></label><label>{t('fin.billDate')}<input type="date" value={f.billDate} required dir="ltr" onChange={(e) => setF({ ...f, billDate: e.target.value })} /></label><label>{t('fin.dueDate')} ({t('common.optional')})<input type="date" value={f.dueDate} dir="ltr" onChange={(e) => setF({ ...f, dueDate: e.target.value })} /></label></div>
      {o.lines.map((l, i) => { const x = v[i]!; return <fieldset key={l.id} className="card inner stack"><legend><bdi>{l.description}</bdi></legend>
        <p className="muted small">{t('pur.toBill', { got: q(l.received, l.unit), billed: q(l.billed ?? 0, l.unit), price: money(l.price, o.currency) })}</p>
        <div className="grid3"><label>{t('pur.billQty')} ({l.unit})<input inputMode="decimal" value={x.qty} dir="ltr" onChange={(e) => set(i, { qty: clean(e.target.value) })} /></label><label>{t('fin.amount')}<input inputMode="decimal" value={x.amount} dir="ltr" onChange={(e) => set(i, { amount: clean(e.target.value) })} /></label>{Pick(x.account, (a) => set(i, { account: a }), l.description)}</div></fieldset>; })}
      {extra.map((x, i) => <fieldset key={i} className="card inner stack"><legend>{t('pur.extra')}</legend><div className="grid3"><label>{t('pur.what')}<input value={x.what} maxLength={200} onChange={(e) => setX(i, { what: e.target.value })} /></label><label>{t('fin.amount')}<input inputMode="decimal" value={x.amount} dir="ltr" onChange={(e) => setX(i, { amount: clean(e.target.value) })} /></label>{Pick(x.account, (a) => setX(i, { account: a }), t('pur.extra'))}</div>
        <div><button type="button" className="link" onClick={() => setExtra(extra.filter((_, k) => k !== i))}>{t('pur.removeLine')}</button></div></fieldset>)}
      <div className="row between wrap"><button type="button" onClick={() => setExtra([...extra, { what: '', amount: '', account: '' }])}>{t('pur.addExtra')}</button><strong>{t('pur.total')}: {money(total.toFixed(2), o.currency)}</strong></div>
      {differs && <p className="warnbox" role="status">{t('pur.willDiffer')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button type="button" onClick={onClose}>{t('common.back')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('fin.saveDraft')}</button></div>
    </form></Sheet>
  );
}
