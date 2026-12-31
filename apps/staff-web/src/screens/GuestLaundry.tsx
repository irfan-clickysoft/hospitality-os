import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Service = 'WASH' | 'PRESS' | 'DRY_CLEAN';
const SERVICES: Service[] = ['WASH', 'PRESS', 'DRY_CLEAN'];
interface Price { id: string; name: string; wash: string | null; press: string | null; dryClean: string | null; active: boolean }
interface Stay { lineId: string; room: string; guest: string; leavesOn: string }
interface Line { id: string; priceId: string; name: string; service: Service; qty: number; unit: string; amount: string; offBill: boolean }
interface Ticket { id: string; number: string; status: 'OPEN' | 'DELIVERED' | 'CANCELLED'; lineId: string; room: string; guest: string; takenOn: string; dueOn: string; late: boolean; leavesOn: string; leaving: boolean; note: string | null; by: string | null;
  lines: Line[]; pieces: number; total: string; offBill: string | null; deliveredOn: string | null; deliveredBy: string | null; cancelReason: string | null; cancelledBy: string | null }
interface Overview { today: string; currency: string; late: number; prices: Price[]; stays: Stay[]; open: Ticket[] }
interface Month { month: string; currency: string; delivered: number; cancelled: number; pieces: number; charged: string; offBill: string | null; kept: string; byService: { service: Service; pieces: number; amount: string }[]; items: Ticket[] }
const priceOf = (p: Price, s: Service) => (s === 'WASH' ? p.wash : s === 'PRESS' ? p.press : p.dryClean);
const amountOk = (v: string) => /^\d{1,9}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;

/** Guest laundry: a ticket for each bag, priced from the branch's list, and on the guest's bill when it is handed back. */
export function GuestLaundry() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction();
  const pid = property!.id; const manage = can('laundry.manage'); const setup = can('laundry.setup'); const base = `/v1/properties/${pid}/laundry`;
  const [o, setO] = useState<Overview | null>(null); const [done, setDone] = useState<string | null>(null); const [stamp, setStamp] = useState(0);
  const [ticket, setTicket] = useState<Ticket | 'new' | null>(null); const [give, setGive] = useState<Ticket | null>(null); const [drop, setDrop] = useState<Ticket | null>(null); const [edit, setEdit] = useState<Price | 'new' | null>(null);
  const load = async () => { const r = await run(() => api<Overview>('GET', base)); if (r) { setO(r); setStamp((n) => n + 1); } };
  useEffect(() => { setO(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [pid]);
  const day = (x: string) => new Date(`${x}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const finish = (m: string) => { setTicket(null); setGive(null); setDrop(null); setEdit(null); setDone(m); void load(); };
  if (!o) return <section className="stack"><h2>{t('lau.title')}</h2>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  const cash = (v: string) => money(v, o.currency); const offered = o.prices.filter((p) => p.active);
  const start = (f: () => void) => { setDone(null); f(); };
  return (
    <section className="stack">
      <h2>{t('lau.title')}</h2><p className="muted">{t('lau.help')}</p>
      {done && <p className="okbox" role="status">{done}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {offered.length === 0 ? <p className="warnbox">{t(setup ? 'lau.noPricesSetup' : 'lau.noPrices')}</p>
        : manage && (o.stays.length === 0 ? <p className="muted">{t('lau.nobodyHere')}</p> : <div className="row wrap"><button type="button" className="primary" onClick={() => start(() => setTicket('new'))}>{t('lau.take')}</button></div>)}

      <h3>{t('lau.out')}{o.late > 0 && <> <Badge tone="urgent">{t('lau.lateCount', { n: o.late })}</Badge></>}</h3>
      {o.open.length === 0 ? <p className="muted">{t('lau.noneOut')}</p> : <ul className="plain stack">{o.open.map((x) => (
        <li key={x.id} className="card stack">
          <div className="row wrap"><strong dir="ltr">{x.number}</strong><span>{t('lau.room', { room: x.room })}</span><bdi>{x.guest}</bdi>
            {x.late ? <Badge tone="urgent">{t('lau.wasDue', { d: day(x.dueOn) })}</Badge> : <span className="muted">{x.dueOn === o.today ? t('lau.dueToday') : t('lau.due', { d: day(x.dueOn) })}</span>}
            {x.leaving && <Badge tone="warn">{t('lau.leavesToday')}</Badge>}</div>
          <Lines t={x} cash={cash} />
          {x.note && <p className="muted small"><bdi>{x.note}</bdi></p>}
          <p className="small">{t('lau.totalOpen', { v: cash(x.total), n: x.pieces })}</p>
          {manage && <div className="row wrap"><button type="button" className="primary" onClick={() => start(() => setGive(x))}>{t('lau.handBack')}</button>
            <button type="button" onClick={() => start(() => setTicket(x))}>{t('lau.change')}</button><button type="button" className="link" onClick={() => start(() => setDrop(x))}>{t('lau.cancel')}</button></div>}
        </li>))}</ul>}

      <Closed base={base} today={o.today} stamp={stamp} day={day} />

      {setup && <>
        <h3>{t('lau.prices')}</h3><p className="muted small">{t('lau.pricesHelp')}</p>
        {o.prices.length > 0 && <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('lau.garment')}</th>{SERVICES.map((s) => <th key={s} scope="col" className="num">{t(`lau.service.${s}` as Key)}</th>)}<th scope="col"><span className="sr-only">{t('at.actions')}</span></th></tr></thead>
          <tbody>{o.prices.map((p) => (
            <tr key={p.id}><th scope="row"><bdi>{p.name}</bdi>{!p.active && <> <Badge tone="neutral">{t('lau.offList')}</Badge></>}</th>
              {SERVICES.map((s) => <td key={s} className="num">{priceOf(p, s) ? cash(priceOf(p, s)!) : <span className="muted">–</span>}</td>)}
              <td><button type="button" className="link" onClick={() => start(() => setEdit(p))}>{t('common.edit')}</button></td></tr>))}</tbody></table></div>}
        <div className="actions"><button type="button" onClick={() => start(() => setEdit('new'))}>{t('lau.addGarment')}</button></div>
      </>}

      {ticket && <TicketSheet base={base} o={o} ticket={ticket === 'new' ? null : ticket} day={day} onClose={() => setTicket(null)} onDone={finish} />}
      {give && <GiveSheet base={base} x={give} cash={cash} onClose={() => setGive(null)} onDone={finish} />}
      {drop && <DropSheet base={base} x={drop} onClose={() => setDrop(null)} onDone={finish} />}
      {edit && <PriceSheet base={base} price={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onDone={finish} />}
    </section>
  );
}

function Lines({ t: x, cash }: { t: Ticket; cash: (v: string) => string }) {
  const { t } = useT();
  return <ul className="small">{x.lines.map((l) => <li key={l.id}><span dir="ltr">{l.qty} ×</span> <bdi>{l.name}</bdi> · {t(`lau.service.${l.service}` as Key)} · {cash(l.amount)}{l.offBill && <> <Badge tone="neutral">{t('lau.offBill')}</Badge></>}</li>)}</ul>;
}

/** A bag is taken, or an open ticket put right: whose it is, when it is due back, and the pieces by garment and service. */
function TicketSheet({ base, o, ticket, day, onClose, onDone }: { base: string; o: Overview; ticket: Ticket | null; day: (d: string) => string; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const had = new Map((ticket?.lines ?? []).map((l) => [`${l.priceId}:${l.service}`, l]));
  // the garments on offer, and any the ticket already holds that have since left the list
  const rows = o.prices.filter((p) => p.active || SERVICES.some((s) => had.has(`${p.id}:${s}`)));
  const cols = SERVICES.filter((s) => rows.some((p) => priceOf(p, s) || had.has(`${p.id}:${s}`)));
  const [lineId, setLineId] = useState(ticket?.lineId ?? (o.stays.length === 1 ? o.stays[0]!.lineId : ''));
  const leaves = ticket?.leavesOn ?? o.stays.find((s) => s.lineId === lineId)?.leavesOn ?? o.today; const last = leaves > o.today ? leaves : o.today;
  const tomorrow = new Date(Date.parse(`${o.today}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const [dueOn, setDueOn] = useState(ticket?.dueOn ?? ''); const due = dueOn || (tomorrow <= last ? tomorrow : o.today);
  const [n, setN] = useState<Record<string, string>>(Object.fromEntries([...had].map(([k, l]) => [k, String(l.qty)]))); const [note, setNote] = useState(ticket?.note ?? '');
  const unit = (p: Price, s: Service) => had.get(`${p.id}:${s}`)?.unit ?? priceOf(p, s);          // a line that stays keeps the price it was written at
  const picked = rows.flatMap((p) => cols.filter((s) => unit(p, s) && Number(n[`${p.id}:${s}`]) > 0).map((s) => ({ priceId: p.id, service: s, qty: Number(n[`${p.id}:${s}`]), unit: Number(unit(p, s)) })));
  const whole = picked.every((l) => Number.isInteger(l.qty) && l.qty <= 99); const pieces = picked.reduce((x, l) => x + l.qty, 0); const total = picked.reduce((x, l) => x + l.qty * l.unit, 0);
  const dueOk = ticket && due === ticket.dueOn ? true : due >= o.today && due <= last;
  const ok = !!lineId && picked.length > 0 && whole && dueOk;
  const save = async () => {
    const body = { dueOn: due, lines: picked.map(({ priceId, service, qty }) => ({ priceId, service, qty })), note: note.trim() || null };
    const r = await run(() => (ticket ? api<{ number: string; room?: string }>('PUT', `${base}/tickets/${ticket.id}`, body) : api<{ number: string; room?: string }>('POST', `${base}/tickets`, { lineId, ...body })));
    if (r) onDone(ticket ? t('lau.done.CHANGE', { n: r.number }) : t('lau.done.TAKE', { n: r.number, room: r.room ?? '' }));
  };
  return (
    <Sheet sticky title={ticket ? t('lau.changeTitle', { n: ticket.number }) : t('lau.take')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {ticket ? <p>{t('lau.room', { room: ticket.room })} · <bdi>{ticket.guest}</bdi></p>
          : <label>{t('lau.whose')}<select value={lineId} required autoFocus onChange={(e) => { setLineId(e.target.value); setDueOn(''); }}>
            {o.stays.length !== 1 && <option value="">{t('lau.choose')}</option>}
            {o.stays.map((s) => <option key={s.lineId} value={s.lineId}>{t('lau.stay', { room: s.room, guest: s.guest, d: day(s.leavesOn) })}</option>)}</select></label>}
        <label>{t('lau.dueBack')}<input type="date" value={due} min={ticket && ticket.dueOn < o.today ? ticket.dueOn : o.today} max={last} required dir="ltr" onChange={(e) => setDueOn(e.target.value)} /></label>
        {!dueOk && <p className="warnbox" role="alert">{t('lau.dueBad', { d: day(last) })}</p>}
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('lau.garment')}</th>{cols.map((s) => <th key={s} scope="col" className="num">{t(`lau.service.${s}` as Key)}</th>)}</tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.id}><th scope="row"><bdi>{p.name}</bdi></th>
              {cols.map((s) => { const k = `${p.id}:${s}`; const u = unit(p, s); return (
                <td key={s} className="num">{u ? <><input type="number" inputMode="numeric" min={0} max={99} step={1} value={n[k] ?? ''} dir="ltr" style={{ width: '4.2em' }} aria-label={t('lau.howMany', { name: p.name, service: t(`lau.service.${s}` as Key) })}
                  onChange={(e) => setN({ ...n, [k]: e.target.value })} /><br /><span className="muted small">{money(u, o.currency)}</span></> : <span className="muted">–</span>}</td>); })}</tr>))}</tbody></table></div>
        <label>{t('lau.note')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <p role="status">{pieces > 0 ? t('lau.totalOpen', { v: money(total.toFixed(2), o.currency), n: pieces }) : t('lau.pickSome')}</p>
        <p className="muted small">{t('lau.notYet')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t(ticket ? 'common.save' : 'lau.takeDo')}</button></div>
      </form>
    </Sheet>
  );
}

/** The bag is handed back: this is the moment its lines go on the guest's bill. */
function GiveSheet({ base, x, cash, onClose, onDone }: { base: string; x: Ticket; cash: (v: string) => string; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const give = async () => { if (await run(() => api('POST', `${base}/tickets/${x.id}/deliver`, { total: x.total }))) onDone(t('lau.done.DELIVER', { n: x.number, v: cash(x.total), room: x.room })); };
  return (
    <Sheet sticky title={t('lau.handBackTitle', { n: x.number })} onClose={onClose}>
      <div className="stack">
        <p>{t('lau.room', { room: x.room })} · <bdi>{x.guest}</bdi></p>
        <Lines t={x} cash={cash} />
        <p><strong>{t('lau.goesOnBill', { v: cash(x.total), room: x.room })}</strong></p><p className="muted small">{t('lau.goesOnBillHelp')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="button" disabled={busy} onClick={() => void give()}>{t('lau.handBackDo', { v: cash(x.total) })}</button></div>
      </div>
    </Sheet>
  );
}

function DropSheet({ base, x, onClose, onDone }: { base: string; x: Ticket; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [reason, setReason] = useState('');
  const drop = async () => { if (await run(() => api('POST', `${base}/tickets/${x.id}/cancel`, { reason: reason.trim() }))) onDone(t('lau.done.CANCEL', { n: x.number })); };
  return (
    <Sheet sticky title={t('lau.cancelTitle', { n: x.number })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void drop(); }}>
        <p>{t('lau.room', { room: x.room })} · <bdi>{x.guest}</bdi></p><p className="muted">{t('lau.cancelHelp')}</p>
        <label>{t('lau.cancelWhy')}<input value={reason} required minLength={3} maxLength={300} autoFocus onChange={(e) => setReason(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('lau.keep')}</button><button className="primary" type="submit" disabled={busy || reason.trim().length < 3}>{t('lau.cancelDo')}</button></div>
      </form>
    </Sheet>
  );
}

function PriceSheet({ base, price, onClose, onDone }: { base: string; price: Price | null; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ name: price?.name ?? '', wash: price?.wash ?? '', press: price?.press ?? '', dryClean: price?.dryClean ?? '', active: price?.active ?? true });
  const each = [f.wash, f.press, f.dryClean].map((v) => v.trim()); const ok = f.name.trim().length >= 2 && each.some((v) => v !== '') && each.every((v) => v === '' || amountOk(v));
  const save = async () => {
    const body = { name: f.name.trim(), wash: f.wash.trim() || null, press: f.press.trim() || null, dryClean: f.dryClean.trim() || null, ...(price ? { active: f.active } : {}) };
    if (await run(() => api(price ? 'PUT' : 'POST', price ? `${base}/prices/${price.id}` : `${base}/prices`, body))) onDone(t('lau.done.PRICE', { name: body.name }));
  };
  return (
    <Sheet sticky title={price ? t('lau.editGarment', { name: price.name }) : t('lau.addGarment')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label>{t('lau.garmentName')}<input value={f.name} required minLength={2} maxLength={60} autoFocus onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <div className="grid2">
          <label>{t('lau.service.WASH')}<input value={f.wash} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, wash: e.target.value })} /></label>
          <label>{t('lau.service.PRESS')}<input value={f.press} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, press: e.target.value })} /></label>
          <label>{t('lau.service.DRY_CLEAN')}<input value={f.dryClean} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, dryClean: e.target.value })} /></label>
        </div>
        <p className="muted small">{t('lau.priceHelp')}</p>
        {price && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('lau.onList')}</label>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** A month's closed tickets and what its laundry brought in: read when it is opened. */
function Closed({ base, today, stamp, day }: { base: string; today: string; stamp: number; day: (d: string) => string }) {
  const { t, locale } = useT(); const [open, setOpen] = useState(false); const [month, setMonth] = useState(today.slice(0, 7)); const [m, setM] = useState<Month | null>(null);
  useEffect(() => { if (!open) return; let live = true; setM(null); void api<Month>('GET', `${base}/tickets?month=${month}`).then((r) => { if (live) setM(r); }).catch(() => undefined); return () => { live = false; }; }, [base, month, open, stamp]);
  const shift = (by: number) => { const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + by); setMonth(d.toISOString().slice(0, 7)); };
  const cash = (v: string) => money(v, m?.currency ?? '');
  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}><summary>{t('lau.closed')}</summary>
      <div className="row"><button type="button" onClick={() => shift(-1)} aria-label={t('ln.prevMonth')}>‹</button><strong>{new Date(`${month}-01T00:00:00Z`).toLocaleDateString(intlTag(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' })}</strong><button type="button" disabled={month >= today.slice(0, 7)} onClick={() => shift(1)} aria-label={t('ln.nextMonth')}>›</button></div>
      {m === null ? <Spinner /> : m.items.length === 0 ? <p className="muted">{t('lau.noneClosed')}</p> : <>
        <p>{t('lau.monthTotal', { n: m.delivered, pieces: m.pieces, v: cash(m.kept) })}{m.offBill && <> <span className="muted small">{t('lau.monthOff', { v: cash(m.offBill) })}</span></>}{m.cancelled > 0 && <> <span className="muted small">{t('lau.monthCancelled', { n: m.cancelled })}</span></>}</p>
        {m.byService.length > 0 && <ul className="plain small row wrap">{m.byService.map((s) => <li key={s.service}>{t(`lau.service.${s.service}` as Key)}: {s.pieces} · {cash(s.amount)}</li>)}</ul>}
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('lau.ticket')}</th><th scope="col">{t('lau.what')}</th><th scope="col">{t('lau.outcome')}</th></tr></thead>
          <tbody>{m.items.map((x) => (
            <tr key={x.id}><th scope="row"><span dir="ltr">{x.number}</span><br />{t('lau.room', { room: x.room })}<br /><span className="muted small"><bdi>{x.guest}</bdi></span></th>
              <td><Lines t={x} cash={cash} /></td>
              <td className="small">{x.status === 'DELIVERED' ? <>{t('lau.onBill', { v: cash(x.total), d: day(x.deliveredOn!) })}{x.offBill && <><br /><span className="muted">{t('lau.ofWhichOff', { v: cash(x.offBill) })}</span></>}{x.deliveredBy && <><br /><span className="muted"><bdi>{x.deliveredBy}</bdi></span></>}</>
                : <><Badge tone="neutral">{t('lau.cancelled')}</Badge><br /><bdi>{x.cancelReason}</bdi>{x.cancelledBy && <><br /><span className="muted"><bdi>{x.cancelledBy}</bdi></span></>}</>}</td></tr>))}</tbody></table></div>
      </>}
    </details>
  );
}
