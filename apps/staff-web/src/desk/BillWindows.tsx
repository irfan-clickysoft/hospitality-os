import { useState } from 'react';
import { Link } from '../shell/router.js';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth, useLive } from '../state.js';
import { StatusBadge } from '../ui/ds.js';
import { ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import type { ReservationDetail } from './types.js';

/** Phase 1, work package A5: a stay's bill in windows, routing, moving charges, paid-outs, fixed charges and the credit limit (docs/opera-gap-analysis/01-phase-1-plan.md). */
interface Amount { amount: string; currency: string }
interface Charge { id: string; txnCode: string; description: string | null; businessDate: string; amount: Amount; withTaxAndDiscounts: Amount; reversed: boolean; routeKey: string; movedFrom: boolean; roomNight?: boolean }
interface Win { id: string; no: number; folioNo: string; label: string | null; status: string; payer: { kind: 'GUEST' | 'COMPANY' | 'OTHER'; name: string; companyId?: string }; balance: Amount; charges: Charge[] }
interface Windows {
  windows: Win[]; routes: Array<{ key: string; folioId: string }>; total: Amount; credit: { limit: Amount | null; over: boolean; by: Amount | null };
  fixedCharges: Array<{ id: string; lineId: string; lineNo: number; txnCode: string; description: string; amount: Amount; quantity: number; frequency: 'NIGHTLY' | 'ONCE'; startDate: string; endDate: string | null; stopped: boolean; extraId?: string | null }>;
  paidOuts: Array<{ id: string; amount: Amount; payee: string; reason: string; receiptRef: string | null; at: string }>;
  companyBilling: { companyId: string; company: string; pays: string[]; note: string | null; applied: boolean } | null;
}
const KEYS = ['ROOM', 'FNB', 'LAUNDRY', 'MINIBAR', 'TRANSPORT', 'PAID_OUT', 'OTHER'] as const;
const CODES = ['MISC', 'LAUNDRY', 'FNB', 'MINIBAR', 'TRANSPORT_OWNED', 'TRANSPORT_THIRDPARTY'] as const;
const key = () => `w-${Math.random().toString(36).slice(2)}`;

/** The credit limit and how far the bill has run past it: on the booking's side rail, so the desk sees it on every tab. */
export function CreditBadge({ reservationId }: { reservationId: string }) {
  const { t } = useT(); const { property, can } = useAuth();
  const d = useLive<Windows>(can('folio.view') ? `/v1/properties/${property!.id}/reservations/${reservationId}/windows` : null, 60_000, `bw:${reservationId}`);
  if (!d.data?.credit.over || !d.data.credit.by) return null;
  return <p><StatusBadge tone="danger" icon="alert">{t('bw.overBy', { by: money(d.data.credit.by) })}</StatusBadge></p>;
}

export function BillWindows({ r, onChanged }: { r: ReservationDetail; onChanged: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const d = useLive<Windows>(`${base}/reservations/${r.id}/windows`, 30_000, `bw:${r.id}`);
  const [adding, setAdding] = useState(false); const [msg, setMsg] = useState<string | null>(null);
  if (!d.data) return <Waiting on={d} rows={2} />;
  const v = d.data;
  const done = (m: string) => { setMsg(m); d.reload(); onChanged(); };
  const post = can('folio.post'); const live = r.lines.some((l) => l.status === 'CHECKED_IN' || l.status === 'CONFIRMED');
  const extra = v.windows.filter((w) => w.no > 1);
  const winName = (w: Win) => `${t('bw.window', { n: w.no })}${w.label ? ` · ${w.label}` : ''}`;
  return (
    <section className="block stack" aria-labelledby="h-bw">
      <h2 id="h-bw">{t('bw.title')}</h2>
      <p className="muted small">{t('bw.help')}</p>
      <CreditLimit r={r} v={v} onDone={() => done(t('bw.limitSaved'))} />
      {v.companyBilling && <CompanyBillingLine base={base} r={r} cb={v.companyBilling} canApply={post && live} onDone={(m) => done(m)} />}
      {msg && <p className="okbox" role="status">{msg}</p>}
      <ul className="plain stack">{v.windows.map((w) => (
        <li key={w.id} className="card inner stack" aria-label={winName(w)}>
          <div className="row between wrap"><strong>{winName(w)}</strong><span>{t(`bw.payer.${w.payer.kind}` as Key)}: {w.payer.name} · <strong dir="ltr">{money(w.balance)}</strong>{w.status === 'CLOSED' ? ` · ${t('bw.closed')}` : ''}</span></div>
          {w.no > 1 && (w.charges.length === 0 ? <p className="muted small">{t('bw.empty')}</p> : null)}
          {(w.no > 1 || extra.length > 0) && w.charges.filter((c) => !c.reversed).length > 0 && (
            <ul className="plain small">{w.charges.filter((c) => !c.reversed).map((c) => (
              <li key={c.id} className="row between wrap"><span>{shortDate(c.businessDate, locale)} · {c.description ?? c.txnCode}{c.movedFrom ? ` · ${t('bw.moved')}` : ''}</span>
                <span className="row"><span dir="ltr">{money(c.withTaxAndDiscounts)}</span>
                  {can('folio.adjust') && w.status === 'OPEN' && <MoveCharge base={base} r={r} charge={c} windows={v.windows.filter((x) => x.id !== w.id && x.status === 'OPEN')} winName={winName} onDone={() => done(t('bw.movedMsg'))} />}
                </span></li>))}</ul>)}
          {w.no > 1 && w.status === 'OPEN' && BigInt(w.balance.amount.replace('.', '')) > 0n && <WindowPay base={base} r={r} w={w} onDone={() => done(t('bw.paidMsg', { n: w.no }))} />}
        </li>))}</ul>
      {post && live && v.windows.length < 8 && (adding ? <NewWindow base={base} r={r} onClose={() => setAdding(false)} onDone={() => { setAdding(false); done(t('bw.added')); }} /> : <div className="actions"><button onClick={() => setAdding(true)}>{t('bw.add')}</button></div>)}
      {post && extra.some((w) => w.status === 'OPEN') && <Routing base={base} r={r} v={v} winName={winName} onDone={() => done(t('bw.routesSaved'))} />}
      {can('folio.paid_out') && r.lines.some((l) => l.status === 'CHECKED_IN') && <PaidOut base={base} r={r} onDone={(m) => done(m)} />}
      {v.paidOuts.length > 0 && <><h3>{t('po.title')}</h3><ul className="plain small">{v.paidOuts.map((p) => <li key={p.id}>{p.payee} · <span dir="ltr">{money(p.amount)}</span> · {p.reason}{p.receiptRef ? ` · ${p.receiptRef}` : ''}</li>)}</ul></>}
      <FixedCharges base={base} r={r} v={v} onDone={() => done(t('fc.saved'))} />
    </section>
  );
}

/** Phase 2, work package D2, slice 2: the booking's company's standing billing instructions (11.04), and applying them to a booking made before them. */
function CompanyBillingLine({ base, r, cb, canApply, onDone }: { base: string; r: ReservationDetail; cb: NonNullable<Windows['companyBilling']>; canApply: boolean; onDone: (m: string) => void }) {
  const { t } = useT();
  const a = useAction();
  const list = cb.pays.map((k) => t(`bw.key.${k}` as Key)).join(', ');
  const apply = async () => {
    const res = await a.run(() => api<{ window: { no: number }; keptAsSet: string[] }>('POST', `${base}/reservations/${r.id}/company-billing`, {}));
    if (res) onDone([t('cbi.applied', { n: res.window.no }), res.keptAsSet.length ? t('cbi.kept', { list: res.keptAsSet.map((k) => t(`bw.key.${k}` as Key)).join(', ') }) : ''].filter(Boolean).join(' '));
  };
  return (
    <div className="card inner stack small" role="note" aria-label={t('cbi.title')}>
      <strong>{cb.pays.length ? t('cbi.onBooking', { company: cb.company, list }) : t('cbi.nothing', { company: cb.company })}</strong>
      {cb.note && <span>{cb.note}</span>}
      {cb.pays.length > 0 && !cb.applied && <span className="muted">{t('cbi.notApplied')}</span>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      {cb.pays.length > 0 && !cb.applied && canApply && <div><button disabled={a.busy} onClick={apply}>{t('cbi.apply')}</button></div>}
    </div>
  );
}

function CreditLimit({ r, v, onDone }: { r: ReservationDetail; v: Windows; onDone: () => void }) {
  const { t } = useT(); const { property, can } = useAuth();
  const [amt, setAmt] = useState(v.credit.limit?.amount ?? ''); const a = useAction();
  return (
    <div className="stack">
      {v.credit.over && v.credit.by && <p className="warnbox" role="alert">{t('bw.overText', { total: money(v.total), limit: money(v.credit.limit!), by: money(v.credit.by) })}</p>}
      {can('folio.credit_limit') ? (
        <div className="row wrap">
          <label className="row">{t('bw.limit')}<input inputMode="decimal" dir="ltr" style={{ width: '8rem' }} value={amt} placeholder={t('bw.noLimit')} onChange={(e) => setAmt(e.target.value)} /></label>
          <button disabled={a.busy || amt.trim() === (v.credit.limit?.amount ?? '')} onClick={async () => { if (await a.run(() => api('PUT', `/v1/properties/${property!.id}/reservations/${r.id}/credit-limit`, { amount: amt.trim() || null }))) onDone(); }}>{t('common.save')}</button>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
        </div>
      ) : v.credit.limit ? <p className="small">{t('bw.limit')}: <span dir="ltr">{money(v.credit.limit)}</span></p> : null}
    </div>
  );
}

function NewWindow({ base, r, onClose, onDone }: { base: string; r: ReservationDetail; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { can } = useAuth();
  const companies = useLive<{ items: Array<{ id: string; name: string; status: string }> }>(can('company.view') ? '/v1/companies' : null, 300_000);
  const [kind, setKind] = useState<'GUEST' | 'COMPANY' | 'OTHER'>(r.companyId ? 'COMPANY' : 'OTHER');
  const [companyId, setCompanyId] = useState(r.companyId ?? ''); const [name, setName] = useState(''); const [label, setLabel] = useState('');
  const a = useAction();
  const list = (companies.data?.items ?? []).filter((c) => c.status !== 'ARCHIVED');
  const ready = kind === 'GUEST' || (kind === 'COMPANY' && !!companyId) || (kind === 'OTHER' && name.trim().length >= 2);
  return (
    <fieldset className="stack"><legend>{t('bw.add')}</legend>
      <label>{t('bw.payer')}<select value={kind} onChange={(e) => setKind(e.target.value as never)}>
        <option value="GUEST">{t('bw.payer.GUEST')}</option>{(r.companyId || list.length > 0) && <option value="COMPANY">{t('bw.payer.COMPANY')}</option>}<option value="OTHER">{t('bw.payer.OTHER')}</option>
      </select></label>
      {kind === 'COMPANY' && <label>{t('bw.company')}<select value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
        <option value="">—</option>{list.length ? list.map((c) => <option key={c.id} value={c.id}>{c.name}</option>) : r.companyId ? <option value={r.companyId}>{t('bw.bookingCompany')}</option> : null}
      </select></label>}
      {kind === 'OTHER' && <label>{t('bw.payerName')}<input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></label>}
      <label>{t('bw.label')}<input value={label} maxLength={60} placeholder={t('bw.labelHint')} onChange={(e) => setLabel(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={async () => {
        const payer = kind === 'COMPANY' ? { kind, companyId } : kind === 'OTHER' ? { kind, name: name.trim() } : { kind };
        if (await a.run(() => api('POST', `${base}/reservations/${r.id}/windows`, { payer, ...(label.trim() ? { label: label.trim() } : {}) }))) onDone();
      }}>{t('bw.create')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </fieldset>
  );
}

function Routing({ base, r, v, winName, onDone }: { base: string; r: ReservationDetail; v: Windows; winName: (w: Win) => string; onDone: () => void }) {
  const { t } = useT();
  const now = Object.fromEntries(v.routes.map((x) => [x.key, x.folioId]));
  const [sel, setSel] = useState<Record<string, string>>(now); const a = useAction();
  const changed = KEYS.some((k) => (sel[k] ?? '') !== (now[k] ?? ''));
  return (
    <fieldset className="stack"><legend>{t('bw.routing')}</legend>
      <p className="muted small">{t('bw.routingHint')}</p>
      <div className="grid2">{KEYS.map((k) => <label key={k}>{t(`bw.key.${k}` as Key)}<select value={sel[k] ?? ''} onChange={(e) => setSel({ ...sel, [k]: e.target.value })}>
        <option value="">{t('bw.window', { n: 1 })}</option>{v.windows.filter((w) => w.no > 1 && w.status === 'OPEN').map((w) => <option key={w.id} value={w.id}>{winName(w)}</option>)}
      </select></label>)}</div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button disabled={!changed || a.busy} onClick={async () => { if (await a.run(() => api('PUT', `${base}/reservations/${r.id}/routes`, { routes: KEYS.map((k) => ({ key: k, folioId: sel[k] || null })) }))) onDone(); }}>{t('bw.saveRoutes')}</button></div>
    </fieldset>
  );
}

function MoveCharge({ base, r, charge, windows, winName, onDone }: { base: string; r: ReservationDetail; charge: Charge; windows: Win[]; winName: (w: Win) => string; onDone: () => void }) {
  const { t } = useT(); const withStepUp = useStepUp();
  const [open, setOpen] = useState(false); const [to, setTo] = useState(windows[0]?.id ?? 'STAY'); const [conf, setConf] = useState(''); const [reason, setReason] = useState(''); const [noStay, setNoStay] = useState(false);
  const a = useAction();
  if (!open) return <button className="link small" onClick={() => setOpen(true)} aria-label={t('bw.moveOf', { what: charge.description ?? charge.txnCode })}>{t('bw.move')}</button>;
  return (
    <div className="inlineconfirm stack" role="group" aria-label={t('bw.move')}>
      <label>{t('bw.moveTo')}<select value={to} onChange={(e) => setTo(e.target.value)}>
        {windows.map((w) => <option key={w.id} value={w.id}>{winName(w)}</option>)}<option value="STAY">{t('bw.otherStay')}</option>
      </select></label>
      {to === 'STAY' && <label>{t('bw.confNo')}<input value={conf} dir="ltr" onChange={(e) => { setConf(e.target.value); setNoStay(false); }} /></label>}
      {noStay && <p className="error" role="alert">{t('bw.noStay')}</p>}
      {charge.roomNight && <p className="muted small">{t('bw.wholeNight')}</p>}
      <label>{t('common.reason')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={a.busy || reason.trim().length < 3 || (to === 'STAY' && conf.trim().length < 3)} onClick={async () => {
        let body: Record<string, string> = { reason: reason.trim() };
        if (to === 'STAY') {
          const hits = await a.run(() => api<{ items: Array<{ reservationId: string; confirmationNo: string }> }>('GET', `${base}/reservations?q=${encodeURIComponent(conf.trim())}&limit=5`));
          const hit = hits?.items.find((x) => x.confirmationNo.toLowerCase() === conf.trim().toLowerCase() && x.reservationId !== r.id);
          if (!hit) { setNoStay(true); return; }
          body = { ...body, toReservationId: hit.reservationId };
        } else body = { ...body, toFolioId: to };
        if (await a.run(() => withStepUp(() => api('POST', `${base}/reservations/${r.id}/postings/${charge.id}/move`, body)))) { setOpen(false); onDone(); }
      }}>{t('bw.move')}</button><button onClick={() => setOpen(false)}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** A window other than the stay's own bill is settled here: cash on it, or its company's account. */
function WindowPay({ base, r, w, onDone }: { base: string; r: ReservationDetail; w: Win; onDone: () => void }) {
  const { t } = useT(); const { can } = useAuth();
  const a = useAction(); const [amt, setAmt] = useState(w.balance.amount);
  return (
    <div className="row wrap">
      {can('payment.take') && <><label className="row">{t('bw.cash')}<input inputMode="decimal" dir="ltr" style={{ width: '8rem' }} value={amt} onChange={(e) => setAmt(e.target.value)} /></label>
        <button disabled={a.busy || !amt.trim()} onClick={async () => { if (await a.run(() => api('POST', `${base}/folios/${w.id}/payments`, { method: 'CASH', amount: amt.trim() }, { 'idempotency-key': key() }))) onDone(); }}>{t('bw.takeCash')}</button></>}
      {w.payer.kind === 'COMPANY' && can('ar.bill') && <button disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `${base}/reservations/${r.id}/bill-to-company`, { folioId: w.id }, { 'idempotency-key': key() }))) onDone(); }}>{t('bw.toCompany', { name: w.payer.name })}</button>}
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
    </div>
  );
}

function PaidOut({ base, r, onDone }: { base: string; r: ReservationDetail; onDone: (m: string) => void }) {
  const { t } = useT();
  const [open, setOpen] = useState(false); const [f, setF] = useState({ amount: '', payee: '', reason: '', receiptRef: '' }); const a = useAction();
  const [ik, setIk] = useState(key);           // one key for this paid-out: pressing again after a lost answer does not pay out twice
  if (!open) return <div className="actions"><button onClick={() => setOpen(true)}>{t('po.open')}</button></div>;
  const ready = Number(f.amount) > 0 && f.payee.trim().length >= 2 && f.reason.trim().length >= 3;
  return (
    <fieldset className="stack"><legend>{t('po.open')}</legend>
      <p className="muted small">{t('po.help')}</p>
      <div className="grid2">
        <label>{t('po.amount')}<input inputMode="decimal" dir="ltr" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
        <label>{t('po.payee')}<input value={f.payee} maxLength={120} onChange={(e) => setF({ ...f, payee: e.target.value })} /></label>
        <label>{t('po.reason')}<input value={f.reason} maxLength={300} onChange={(e) => setF({ ...f, reason: e.target.value })} /></label>
        <label>{t('po.receipt')}<input value={f.receiptRef} maxLength={60} onChange={(e) => setF({ ...f, receiptRef: e.target.value })} /></label>
      </div>
      <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
      <div className="actions"><button className="primary" disabled={!ready || a.busy} onClick={async () => {
        const x = await a.run(() => api<{ amount: Amount }>('POST', `${base}/reservations/${r.id}/paid-outs`, { amount: f.amount.trim(), payee: f.payee.trim(), reason: f.reason.trim(), ...(f.receiptRef.trim() ? { receiptRef: f.receiptRef.trim() } : {}) }, { 'idempotency-key': ik }));
        if (x) { setOpen(false); setF({ amount: '', payee: '', reason: '', receiptRef: '' }); setIk(key()); onDone(t('po.done', { amount: money(x.amount) })); }
      }}>{t('po.pay')}</button><button onClick={() => setOpen(false)}>{t('common.cancel')}</button></div>
    </fieldset>
  );
}

function FixedCharges({ base, r, v, onDone }: { base: string; r: ReservationDetail; v: Windows; onDone: () => void }) {
  const { t, locale } = useT(); const { can, property } = useAuth();
  const lines = r.lines.filter((l) => l.status === 'CHECKED_IN' || l.status === 'CONFIRMED' || l.status === 'OPTION');
  const bd = property!.businessDate;
  const [open, setOpen] = useState(false); const a = useAction();
  const first = lines[0];
  const [f, setF] = useState({ lineId: first?.id ?? '', txnCode: 'MISC', description: '', amount: '', frequency: 'NIGHTLY', startDate: first ? (first.arrival > bd ? first.arrival : bd) : bd, endDate: '' });
  const may = can('folio.post');
  if (!v.fixedCharges.length && (!may || !lines.length)) return null;
  return (
    <div className="stack">
      <h3>{t('fc.title')}</h3>
      {v.fixedCharges.length === 0 ? <p className="muted small">{t('fc.none')}</p> : <ul className="plain small">{v.fixedCharges.map((c) => (
        <li key={c.id} className="row between wrap"><span>{c.description} · <span dir="ltr">{money(c.amount)}</span>{c.quantity > 1 ? ` × ${c.quantity}` : ''} · {c.frequency === 'ONCE' ? t('fc.onceOn', { date: shortDate(c.startDate, locale) }) : t('fc.nightlyFrom', { date: shortDate(c.startDate, locale) })}{c.endDate ? ` → ${shortDate(c.endDate, locale)}` : ''}{lines.length > 1 ? ` · ${t('fc.room', { n: c.lineNo })}` : ''}</span>
          {c.stopped ? <span className="muted">{t('fc.stopped')}</span> : c.extraId ? <span className="muted">{t('xs.extra')}</span> : may && <button className="link small" disabled={a.busy} onClick={async () => { if (await a.run(() => api('POST', `${base}/reservations/${r.id}/fixed-charges/${c.id}/stop`, {}))) onDone(); }}>{t('fc.stop')}</button>}</li>))}</ul>}
      {may && lines.length > 0 && (open ? (
        <fieldset className="stack"><legend>{t('fc.add')}</legend>
          <p className="muted small">{t('fc.help')}</p>
          <div className="grid2">
            {lines.length > 1 && <label>{t('fc.roomLabel')}<select value={f.lineId} onChange={(e) => setF({ ...f, lineId: e.target.value })}>{lines.map((l) => <option key={l.id} value={l.id}>{t('fc.room', { n: l.lineNo })}{l.assignedRoom ? ` · ${l.assignedRoom.number}` : ''}</option>)}</select></label>}
            <label>{t('fc.description')}<input value={f.description} maxLength={120} placeholder={t('fc.descHint')} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
            <label>{t('fc.code')}<select value={f.txnCode} onChange={(e) => setF({ ...f, txnCode: e.target.value })}>{CODES.map((c) => <option key={c} value={c}>{t(`fc.code.${c}` as Key)}</option>)}</select></label>
            <label>{t('fc.amount')}<input inputMode="decimal" dir="ltr" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></label>
            <label>{t('fc.frequency')}<select value={f.frequency} onChange={(e) => setF({ ...f, frequency: e.target.value, endDate: '' })}><option value="NIGHTLY">{t('fc.nightly')}</option><option value="ONCE">{t('fc.once')}</option></select></label>
            <label>{f.frequency === 'ONCE' ? t('fc.on') : t('fc.from')}<input type="date" value={f.startDate} min={bd} onChange={(e) => setF({ ...f, startDate: e.target.value })} /></label>
            {f.frequency === 'NIGHTLY' && <label>{t('fc.until')}<input type="date" value={f.endDate} min={f.startDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></label>}
          </div>
          <ErrorLine code={a.problem?.code} detail={a.problem?.detail} />
          <div className="actions"><button className="primary" disabled={a.busy || f.description.trim().length < 2 || !(Number(f.amount) > 0)} onClick={async () => {
            if (await a.run(() => api('POST', `${base}/reservations/${r.id}/fixed-charges`, { lineId: f.lineId, txnCode: f.txnCode, description: f.description.trim(), amount: f.amount.trim(), frequency: f.frequency, startDate: f.startDate, ...(f.endDate ? { endDate: f.endDate } : {}) }))) { setOpen(false); onDone(); }
          }}>{t('fc.save')}</button><button onClick={() => setOpen(false)}>{t('common.cancel')}</button></div>
        </fieldset>) : <div className="actions"><button onClick={() => setOpen(true)}>{t('fc.add')}</button></div>)}
    </div>
  );
}

/** On Today: the stays in the house whose bill has run past its credit limit. */
export function CreditWatch() {
  const { t } = useT(); const { property, can } = useAuth();
  const d = useLive<{ items: Array<{ reservationId: string; confirmationNo: string; guest: string; rooms: string | null; limit: Amount; owed: Amount; by: Amount }> }>(can('folio.view') ? `/v1/properties/${property!.id}/credit-watch` : null, 60_000);
  if (!d.data?.items.length) return null;
  return (
    <section className="card stack" aria-labelledby="h-cw">
      <h2 id="h-cw">{t('bw.watch', { n: d.data.items.length })}</h2>
      <ul className="plain stack">{d.data.items.map((x) => <li key={x.reservationId} className="row between wrap">
        <Link to={`/reservations/${x.reservationId}?tab=bill`}>{x.rooms ? `${x.rooms} · ` : ''}{x.guest}</Link>
        <span className="small">{t('bw.watchLine', { owed: money(x.owed), limit: money(x.limit) })} <StatusBadge tone="danger" icon="alert">{t('bw.overBy', { by: money(x.by) })}</StatusBadge></span>
      </li>)}</ul>
    </section>
  );
}
