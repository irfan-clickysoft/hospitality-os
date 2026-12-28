import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { dateTime, money } from '../lib/format.js';
import { useAuth, useLive } from '../state.js';
import { Badge, Chip, Empty, ErrorLine, Sheet } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';
import { BeoSheet } from './Beo.js';
import { CateringCatalogue, EventCatering, type Estimate, type EventPkg, type FnbLine } from './Catering.js';
import { NewGroupSheet } from './Groups.js';
import { PaymentSheet } from './PaymentSheet.js';
import { CompanySelect } from './Sales.js';
import { SETUP_STYLES, type Space } from './Spaces.js';
import type { Amount } from './types.js';

// Phase 2 F1 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): an event (a wedding, a conference) as one record: its functions in the halls,
// its agenda, its guests' rooms as a group, and one bill (21.01, 21.02, 21.04, 21.08, 21.09); sold on a package, with its food and drink (21.10–21.12),
// and its banquet event order (21.16).

const KINDS = ['WEDDING', 'CONFERENCE', 'MEETING', 'PARTY', 'OTHER'] as const;
type Status = 'TENTATIVE' | 'DEFINITE' | 'CANCELLED';
interface EventRow { id: string; number: string; name: string; kind: string; status: Status; firstDate: string; lastDate: string; contactName: string; company: string | null; expectedGuests: number | null; functions: number; group: string | null; balance: Amount }
interface Fn { id: string; number: string; space: string; spaceUr: string | null; eventName: string; attendees: number | null; date: string; startTime: string; endTime: string; pricing: string; hours: number; amount: Amount; status: 'BOOKED' | 'COMPLETED' | 'CANCELLED'; setupStyle: string | null; cancelReason: string | null; inPackage: boolean; version: number }
interface EventView {
  id: string; number: string; name: string; kind: string; status: Status; contactName: string; contactPhone: string | null; contactEmail: string | null; company: { id: string; name: string } | null;
  firstDate: string; lastDate: string; expectedGuests: number | null; note: string | null; cancelReason: string | null; version: number;
  bill: { folioId: string; folioNo: string; balance: Amount; status: string; withGroup: boolean }; hallTotal: Amount;
  group: { id: string; code: string; name: string; status: string; stage: string | null; holdsRooms: boolean; cutoffDate: string; roomNights: number; pickedUp: number; bookings: number } | null;
  functions: Fn[]; agenda: Array<{ id: string; date: string; startTime: string; endTime: string | null; title: string; functionId: string | null; note: string | null; function: string | null }>;
  invoices: Array<{ id: string; number: string; docType: string; total: Amount }>;
  fnb: FnbLine[]; package: EventPkg | null; estimate: Estimate;
  beo: { revision: number; issuedAt: string; signedBy: string | null; signedOn: string | null } | null;
}
type Fit = Space & { takes: number | null; offered: boolean; bigEnough: boolean; free: boolean; clash: { number: string; eventName: string } | null };
const tone = (s: Status) => (s === 'DEFINITE' ? 'inspected' : s === 'CANCELLED' ? 'neutral' : 'warn') as 'inspected' | 'neutral' | 'warn';
const fnTone = (s: string) => (s === 'COMPLETED' ? 'inspected' : s === 'CANCELLED' ? 'neutral' : 'warn') as 'inspected' | 'neutral' | 'warn';
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const dates = (e: { firstDate: string; lastDate: string }) => (e.firstDate === e.lastDate ? e.firstDate : `${e.firstDate} – ${e.lastDate}`);

/** Events: weddings, conferences and the like, coming up (or past), each opening to its functions, agenda, rooms and bill. */
export function Events() {
  const { t } = useT();
  const { property, can } = useAuth();
  const base = `/v1/properties/${property!.id}`;
  const [past, setPast] = useState(false); const [adding, setAdding] = useState(false); const [open, setOpen] = useState<string | null>(null); const [catalogue, setCatalogue] = useState(false);
  const list = useLive<{ items: EventRow[] }>(`${base}/events?past=${past}`, 30_000);
  return (
    <section className="stack">
      <h2>{t('ev.nav')}</h2>
      <p className="muted small">{t('ev.intro')}</p>
      <div className="chips">{[false, true].map((p) => <Chip key={String(p)} active={past === p} onClick={() => setPast(p)}>{t(p ? 'ev.past' : 'ev.coming')}</Chip>)}</div>
      <div className="actions">{can('space.book') && <button className="primary" onClick={() => setAdding(true)}>{t('ev.new')}</button>}<button onClick={() => setCatalogue(true)}>{t('cat.title')}</button></div>
      {!list.data ? <Waiting on={list} /> : list.data.items.length === 0 ? <Empty text={t('ev.none')} /> : (
        <ul className="plain">{list.data.items.map((e) => (
          <li key={e.id} className="card stack small">
            <div className="row between"><button className="link" onClick={() => setOpen(e.id)}><strong>{e.name}</strong></button><Badge tone={tone(e.status)}>{t(`ev.s.${e.status}` as Key)}</Badge></div>
            <span className="muted"><span dir="ltr">{dates(e)}</span> · {t(`ev.kind.${e.kind}` as Key)} · {e.number}</span>
            <span className="muted">{e.contactName}{e.company ? ` · ${e.company}` : ''}{e.expectedGuests ? ` · ${t('ev.guestsN', { n: e.expectedGuests })}` : ''}</span>
            <span className="muted">{t('ev.functionsN', { n: e.functions })}{e.group ? ` · ${t('ev.roomsIn', { code: e.group })}` : ''} · {t('pay.balance')}: {money(e.balance)}</span>
          </li>))}</ul>)}
      {adding && <NewEvent base={base} onClose={() => setAdding(false)} onDone={(id) => { setAdding(false); list.reload(); setOpen(id); }} />}
      {open && <EventSheet base={base} id={open} onChanged={list.reload} onClose={() => setOpen(null)} />}
      {catalogue && <CateringCatalogue base={base} onClose={() => setCatalogue(false)} />}
    </section>
  );
}

function KindChips({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { t } = useT();
  return <div className="chips" role="group" aria-label={t('ev.kind')}>{KINDS.map((k) => <button key={k} type="button" className={`chip${k === value ? ' on' : ''}`} aria-pressed={k === value} onClick={() => onChange(k)}>{t(`ev.kind.${k}` as Key)}</button>)}</div>;
}

function NewEvent({ base, onClose, onDone }: { base: string; onClose: () => void; onDone: (id: string) => void }) {
  const { t } = useT();
  const { property } = useAuth(); const bd = property!.businessDate;
  const [f, setF] = useState({ name: '', kind: 'WEDDING', contactName: '', contactPhone: '', contactEmail: '', companyId: '', firstDate: bd, lastDate: bd, expectedGuests: '', status: 'TENTATIVE', note: '' });
  const { busy, problem, run } = useAction();
  const ok = f.name.trim().length >= 2 && f.contactName.trim().length >= 2 && !!f.firstDate && f.lastDate >= f.firstDate;
  const go = async () => {
    const opt = (k: 'contactPhone' | 'contactEmail' | 'companyId' | 'note') => (f[k].trim() ? { [k]: f[k].trim() } : {});
    const r = await run(() => api<{ id: string }>('POST', `${base}/events`, { name: f.name.trim(), kind: f.kind, contactName: f.contactName.trim(), ...opt('contactPhone'), ...opt('contactEmail'), ...opt('companyId'), ...opt('note'),
      firstDate: f.firstDate, lastDate: f.lastDate, ...(f.expectedGuests ? { expectedGuests: Number(f.expectedGuests) } : {}), status: f.status }));
    if (r) onDone(r.id);
  };
  return (
    <Sheet title={t('ev.new')} onClose={onClose}>
      <label>{t('ev.name')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={160} /></label>
      <KindChips value={f.kind} onChange={(kind) => setF({ ...f, kind })} />
      <div className="grid2"><label>{t('ev.first')}<input type="date" min={bd} value={f.firstDate} onChange={(e) => setF({ ...f, firstDate: e.target.value, lastDate: f.lastDate < e.target.value ? e.target.value : f.lastDate })} dir="ltr" /></label>
        <label>{t('ev.last')}<input type="date" min={f.firstDate} value={f.lastDate} onChange={(e) => setF({ ...f, lastDate: e.target.value })} dir="ltr" /></label></div>
      <div className="grid2"><label>{t('ev.contact')}<input value={f.contactName} onChange={(e) => setF({ ...f, contactName: e.target.value })} maxLength={160} /></label>
        <label>{t('sp.phone')}<input inputMode="tel" value={f.contactPhone} onChange={(e) => setF({ ...f, contactPhone: e.target.value })} maxLength={30} dir="ltr" /></label></div>
      <div className="grid2"><label>{t('ev.email')}<input type="email" value={f.contactEmail} onChange={(e) => setF({ ...f, contactEmail: e.target.value })} maxLength={200} dir="ltr" /></label>
        <label>{t('ev.guests')}<input inputMode="numeric" value={f.expectedGuests} onChange={(e) => setF({ ...f, expectedGuests: e.target.value.replace(/\D/g, '').slice(0, 4) })} dir="ltr" /></label></div>
      <CompanySelect value={f.companyId} onChange={(companyId) => setF({ ...f, companyId })} />
      <div className="chips" role="group" aria-label={t('ev.status')}>{(['TENTATIVE', 'DEFINITE'] as const).map((s) => <button key={s} type="button" className={`chip${s === f.status ? ' on' : ''}`} aria-pressed={s === f.status} onClick={() => setF({ ...f, status: s })}>{t(`ev.s.${s}` as Key)}</button>)}</div>
      <label>{t('ev.note')}<textarea value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={1000} rows={2} /></label>
      <p className="muted small">{t('ev.billNote')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('ev.create')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

/** One event: what it is, its functions in the halls, its agenda, its guests' rooms and its one bill. */
function EventSheet({ base, id, onChanged, onClose }: { base: string; id: string; onChanged: () => void; onClose: () => void }) {
  const { t, locale } = useT();
  const { property, can } = useAuth();
  const ev = useLive<EventView>(`${base}/events/${id}`, 30_000);
  const { busy, problem, run } = useAction();
  const [panel, setPanel] = useState<'' | 'function' | 'agenda' | 'edit' | 'group' | 'newGroup' | 'pay' | 'beo'>('');
  const e = ev.data; const book = can('space.book');
  const done = () => { ev.reload(); onChanged(); };
  const post = async (path: string, body: unknown = {}, method: 'POST' | 'PUT' = 'POST') => { if (await run(() => api(method, `${base}/${path}`, body))) done(); };
  const live = e?.status !== 'CANCELLED';
  // the BEO takes the event's place while it is open, rather than lying over it: one sheet, one Escape, one page to print
  if (e && panel === 'beo') return <BeoSheet base={base} eventId={id} functions={e.functions} contactName={e.contactName} onChanged={done} onClose={() => setPanel('')} />;
  return (
    <Sheet title={e ? `${e.name} · ${e.number}` : t('ev.nav')} onClose={onClose} wide>
      {!e ? <Waiting on={ev} /> : (<div className="stack">
        <div className="row between"><span><span dir="ltr">{dates(e)}</span> · {t(`ev.kind.${e.kind}` as Key)}{e.expectedGuests ? ` · ${t('ev.guestsN', { n: e.expectedGuests })}` : ''}</span><Badge tone={tone(e.status)}>{t(`ev.s.${e.status}` as Key)}</Badge></div>
        <span className="muted">{e.contactName}{e.contactPhone ? ` · ${e.contactPhone}` : ''}{e.contactEmail ? ` · ${e.contactEmail}` : ''}{e.company ? ` · ${e.company.name}` : ''}</span>
        {e.note && <span className="muted">{e.note}</span>}
        {e.cancelReason && <span className="muted">{t('ev.cancelledFor', { reason: e.cancelReason })}</span>}
        {book && live && <div className="row">
          <button disabled={busy} onClick={() => post(`events/${id}/status`, { status: e.status === 'TENTATIVE' ? 'DEFINITE' : 'TENTATIVE' }, 'PUT')}>{t(e.status === 'TENTATIVE' ? 'ev.makeDefinite' : 'ev.makeTentative')}</button>
          <button disabled={busy} onClick={() => setPanel(panel === 'edit' ? '' : 'edit')}>{t('sp.change')}</button>
          <button className="link" disabled={busy} onClick={() => { const r = window.prompt(t('ev.cancelWhy')); if (r && r.trim().length >= 3) void post(`events/${id}/cancel`, { reason: r.trim() }); }}>{t('ev.cancel')}</button></div>}
        {panel === 'edit' && <EditEvent base={base} ev={e} onDone={() => { setPanel(''); done(); }} onClose={() => setPanel('')} />}
        <div className="row between wrap card inner small">
          <span>{e.beo ? (e.beo.signedBy ? t('beo.summarySigned', { n: e.beo.revision, name: e.beo.signedBy }) : t('beo.summary', { n: e.beo.revision, d: dateTime(e.beo.issuedAt, locale, property?.timezone ?? 'Asia/Karachi') })) : t('beo.summaryNone')}</span>
          <button onClick={() => setPanel('beo')}>{t('beo.open')}</button></div>
        <ErrorLine code={problem?.code} detail={problem?.detail} />

        <h3>{t('ev.functions')}</h3>
        {e.functions.length === 0 ? <p className="muted small">{t('ev.noFunctions')}</p> : <ul className="plain">{e.functions.map((f) => (
          <li key={f.id} className="card inner stack small">
            <div className="row between"><strong><span dir="ltr">{f.date} {f.startTime}–{f.endTime}</span> · {f.eventName}</strong><Badge tone={fnTone(f.status)}>{t(`sp.s.${f.status}` as Key)}</Badge></div>
            <span className="muted">{locale === 'ur' && f.spaceUr ? f.spaceUr : f.space}{f.setupStyle ? ` · ${t(`ev.style.${f.setupStyle}` as Key)}` : ''}{f.attendees ? ` · ${t('sp.people', { n: f.attendees })}` : ''} · {f.inPackage ? t('cat.fnInPackage') : <>{money(f.amount)} ({t(`sp.p.${f.pricing}` as Key)}{f.pricing === 'HOURLY' ? ` × ${f.hours}` : ''})</>}</span>
            {f.cancelReason && <span className="muted">{f.cancelReason}</span>}
            {book && f.status === 'BOOKED' && <div className="row">
              <button disabled={busy} onClick={() => post(`spaces/bookings/${f.id}/complete`)}>{t('sp.complete')}</button>
              <button className="link" disabled={busy} onClick={() => { const r = window.prompt(t('sp.cancelWhy')); if (r && r.trim().length >= 3) void post(`spaces/bookings/${f.id}/cancel`, { reason: r.trim() }); }}>{t('kt.cancel')}</button></div>}
          </li>))}</ul>}
        {e.functions.length > 0 && <span className="muted small">{t('ev.hallTotal')}: {money(e.hallTotal)} · {t('sp.beforeTax')}</span>}
        {book && live && (panel === 'function' ? <AddFunction base={base} ev={e} onDone={() => { setPanel(''); done(); }} onClose={() => setPanel('')} />
          : <div className="actions"><button className="primary" onClick={() => setPanel('function')}>{t('ev.addFunction')}</button></div>)}

        <EventCatering base={base} ev={e} onChanged={done} />

        <h3>{t('ev.agenda')}</h3>
        {e.agenda.length === 0 ? <p className="muted small">{t('ev.noAgenda')}</p> : <ul className="plain">{e.agenda.map((a) => (
          <li key={a.id} className="row between small"><span><span dir="ltr">{a.date} {a.startTime}{a.endTime ? `–${a.endTime}` : ''}</span> · <strong>{a.title}</strong>{a.function ? <span className="muted"> · {a.function}</span> : null}{a.note ? <span className="muted"> · {a.note}</span> : null}</span>
            {book && live && <button className="link" aria-label={`${t('ev.remove')} ${a.title}`} disabled={busy} onClick={() => { void run(async () => { await api('DELETE', `${base}/events/${id}/agenda/${a.id}`); return true; }).then((r) => { if (r) done(); }); }}>{t('ev.remove')}</button>}</li>))}</ul>}
        {book && live && (panel === 'agenda' ? <AddAgenda base={base} ev={e} onDone={() => { setPanel(''); done(); }} onClose={() => setPanel('')} />
          : <div className="actions"><button onClick={() => setPanel('agenda')}>{t('ev.addAgenda')}</button></div>)}

        <h3>{t('ev.rooms')}</h3>
        {e.group ? <div className="card inner stack small">
            <strong>{e.group.name} · {e.group.code}</strong>
            <span className="muted">{t('ev.roomNights', { asked: e.group.roomNights, picked: e.group.pickedUp, n: e.group.bookings })}{e.group.stage ? ` · ${e.group.stage}` : ''} · {t('ev.cutoff', { d: e.group.cutoffDate })}</span>
            <span className="muted">{t('ev.oneBill')}</span></div>
          : <><p className="muted small">{t('ev.noRooms')}</p>
            {book && live && can('reservation.create') && (panel === 'group' ? <LinkGroup base={base} ev={e} onDone={() => { setPanel(''); done(); }} onClose={() => setPanel('')} />
              : <div className="row"><button onClick={() => setPanel('newGroup')}>{t('ev.newGroup')}</button><button onClick={() => setPanel('group')}>{t('ev.linkGroup')}</button></div>)}</>}
        {panel === 'newGroup' && <NewGroupSheet base={base} bd={property!.businessDate} prefill={{ name: e.name, contactName: e.contactName, contactPhone: e.contactPhone ?? '', from: e.firstDate, to: nextDay(e.lastDate) }}
          onClose={() => setPanel('')} onDone={(groupId) => { setPanel(''); void post(`events/${id}/group`, { groupId }, 'PUT'); }} />}

        <h3>{t('ev.bill')}</h3>
        <div className="card inner stack small">
          <span>{t('ev.billLine', { no: e.bill.folioNo })} · {t('pay.balance')}: <strong>{money(e.bill.balance)}</strong>{e.bill.status !== 'OPEN' ? ` · ${e.bill.status}` : ''}</span>
          {e.bill.withGroup && <span className="muted">{t('ev.billWithGroup')}</span>}
          {e.bill.status === 'OPEN' && <div className="row">
            {can('payment.take') && <button disabled={busy} onClick={() => setPanel('pay')}>{t('ev.takeDeposit')}</button>}
            {can('invoice.issue') && <button disabled={busy} onClick={() => post(`events/${id}/invoices`)}>{t('inv.issue')}</button>}</div>}
          {e.invoices.length > 0 && <div className="row">{e.invoices.map((x) => <a key={x.id} className="button" href={`${base}/invoices/${x.id}/print`} target="_blank" rel="noreferrer">{x.docType === 'CREDIT_NOTE' ? t('sp.creditNote') : t('inv.print')} {x.number}</a>)}</div>}
        </div>
        {panel === 'pay' && <PaymentSheet folioId={e.bill.folioId} balance={e.bill.balance} defaultKind="DEPOSIT" onDone={done} onClose={() => setPanel('')} />}
      </div>)}
    </Sheet>
  );
}

function EditEvent({ base, ev, onDone, onClose }: { base: string; ev: EventView; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ name: ev.name, kind: ev.kind, contactName: ev.contactName, contactPhone: ev.contactPhone ?? '', contactEmail: ev.contactEmail ?? '', companyId: ev.company?.id ?? '', firstDate: ev.firstDate, lastDate: ev.lastDate, expectedGuests: ev.expectedGuests ? String(ev.expectedGuests) : '', note: ev.note ?? '' });
  const { busy, problem, run } = useAction();
  const n = (v: string) => (v.trim() ? v.trim() : null);
  const go = async () => { if (await run(() => api('PATCH', `${base}/events/${ev.id}`, { name: f.name.trim(), kind: f.kind, contactName: f.contactName.trim(), contactPhone: n(f.contactPhone), contactEmail: n(f.contactEmail), companyId: n(f.companyId),
    firstDate: f.firstDate, lastDate: f.lastDate, expectedGuests: f.expectedGuests ? Number(f.expectedGuests) : null, note: n(f.note), version: ev.version }))) onDone(); };
  return (
    <div className="card inner stack">
      <label>{t('ev.name')}<input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} maxLength={160} /></label>
      <KindChips value={f.kind} onChange={(kind) => setF({ ...f, kind })} />
      <div className="grid2"><label>{t('ev.first')}<input type="date" value={f.firstDate} onChange={(e) => setF({ ...f, firstDate: e.target.value })} dir="ltr" /></label><label>{t('ev.last')}<input type="date" min={f.firstDate} value={f.lastDate} onChange={(e) => setF({ ...f, lastDate: e.target.value })} dir="ltr" /></label></div>
      <div className="grid2"><label>{t('ev.contact')}<input value={f.contactName} onChange={(e) => setF({ ...f, contactName: e.target.value })} /></label><label>{t('sp.phone')}<input value={f.contactPhone} onChange={(e) => setF({ ...f, contactPhone: e.target.value })} dir="ltr" /></label></div>
      <div className="grid2"><label>{t('ev.email')}<input type="email" value={f.contactEmail} onChange={(e) => setF({ ...f, contactEmail: e.target.value })} dir="ltr" /></label><label>{t('ev.guests')}<input inputMode="numeric" value={f.expectedGuests} onChange={(e) => setF({ ...f, expectedGuests: e.target.value.replace(/\D/g, '').slice(0, 4) })} dir="ltr" /></label></div>
      <CompanySelect value={f.companyId} onChange={(companyId) => setF({ ...f, companyId })} />
      <label>{t('ev.note')}<textarea value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={1000} rows={2} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || f.name.trim().length < 2 || f.contactName.trim().length < 2 || f.lastDate < f.firstDate} onClick={go}>{t('sp.save')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** A function: when, for how many and how it is set up; then the halls, those that fit and are free first, the smallest first (21.08). */
function AddFunction({ base, ev, onDone, onClose }: { base: string; ev: EventView; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT();
  const [f, setF] = useState({ title: '', date: ev.firstDate, startTime: '19:00', endTime: '23:00', attendees: ev.expectedGuests ? String(ev.expectedGuests) : '', setupStyle: '', spaceId: '', pricing: 'HALF_DAY', note: '', inPackage: !!ev.package?.includesHall });
  const q = new URLSearchParams({ date: f.date, startTime: f.startTime, endTime: f.endTime, ...(f.attendees ? { attendees: f.attendees } : {}), ...(f.setupStyle ? { setupStyle: f.setupStyle } : {}) });
  const fits = useLive<{ items: Fit[] }>(f.date && f.startTime < f.endTime ? `${base}/spaces/fits?${q}` : null, 60_000);
  const { busy, problem, run } = useAction();
  const hall = fits.data?.items.find((s) => s.id === f.spaceId);
  const prices = (['HOURLY', 'HALF_DAY', 'FULL_DAY'] as const).filter((p) => hall && (p === 'HOURLY' ? hall.hourly : p === 'HALF_DAY' ? hall.halfDay : hall.fullDay));
  const price = (p: string) => { const a = hall && (p === 'HOURLY' ? hall.hourly : p === 'HALF_DAY' ? hall.halfDay : hall.fullDay); return a ? money(a) : ''; };
  const pricing = prices.includes(f.pricing as never) ? f.pricing : prices[0];
  const ok = f.title.trim().length >= 2 && !!hall && hall.free && hall.bigEnough && !!pricing;
  const go = async () => { if (await run(() => api('POST', `${base}/events/${ev.id}/functions`, { spaceId: f.spaceId, title: f.title.trim(), date: f.date, startTime: f.startTime, endTime: f.endTime, pricing,
    ...(f.setupStyle ? { setupStyle: f.setupStyle } : {}), ...(f.attendees ? { attendees: Number(f.attendees) } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}), inPackage: f.inPackage }))) onDone(); };
  return (
    <div className="card inner stack">
      <label>{t('ev.fnTitle')}<input value={f.title} placeholder={t('ev.fnTitleHint')} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={160} /></label>
      <div className="grid2"><label>{t('sp.date')}<input type="date" min={ev.firstDate} max={ev.lastDate} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label>
        <label>{t('sp.people2')}<input inputMode="numeric" value={f.attendees} onChange={(e) => setF({ ...f, attendees: e.target.value.replace(/\D/g, '').slice(0, 4) })} dir="ltr" /></label></div>
      <div className="grid2"><label>{t('sp.from')}<input type="time" value={f.startTime} onChange={(e) => setF({ ...f, startTime: e.target.value })} dir="ltr" /></label><label>{t('sp.to')}<input type="time" value={f.endTime} onChange={(e) => setF({ ...f, endTime: e.target.value })} dir="ltr" /></label></div>
      <label>{t('ev.setup')}<select value={f.setupStyle} onChange={(e) => setF({ ...f, setupStyle: e.target.value })}><option value="">{t('ev.setupAny')}</option>{SETUP_STYLES.map((s) => <option key={s} value={s}>{t(`ev.style.${s}` as Key)}</option>)}</select></label>
      <fieldset className="stack"><legend>{t('ev.pickHall')}</legend>
        {!fits.data ? <Waiting on={fits} /> : fits.data.items.length === 0 ? <p className="muted small">{t('sp.noSpaces')}</p> : fits.data.items.map((s) => {
          const usable = s.free && s.bigEnough;
          return <label key={s.id} className={`row small${usable ? '' : ' muted'}`}><input type="radio" name="hall" value={s.id} checked={f.spaceId === s.id} disabled={!usable} onChange={() => setF({ ...f, spaceId: s.id })} />
            <span><strong>{locale === 'ur' && s.nameUr ? s.nameUr : s.name}</strong> · {s.takes !== null ? t('ev.takes', { n: s.takes }) : t('ev.noCapacity')}
              {!s.offered ? ` · ${t('ev.notOffered')}` : !s.bigEnough ? ` · ${t('ev.tooSmall')}` : ''}{!s.free ? ` · ${t('ev.taken', { what: s.clash?.eventName ?? '' })}` : ''}</span></label>;
        })}
      </fieldset>
      {hall && <div className="chips" role="group">{prices.map((p) => <button key={p} type="button" className={`chip${p === pricing ? ' on' : ''}`} aria-pressed={p === pricing} onClick={() => setF({ ...f, pricing: p })}>{t(`sp.p.${p}` as Key)} · {price(p)}</button>)}</div>}
      <label>{t('ev.note')}<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
      {ev.package?.includesHall && <label className="row"><input type="checkbox" checked={f.inPackage} onChange={(e) => setF({ ...f, inPackage: e.target.checked })} />{t('cat.fnPackageBox', { name: ev.package.name })}</label>}
      <p className="muted small">{t(f.inPackage ? 'cat.fnPackageNote' : 'ev.fnBillNote')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('ev.addFunction')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

function AddAgenda({ base, ev, onDone, onClose }: { base: string; ev: EventView; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const [f, setF] = useState({ date: ev.firstDate, startTime: '', endTime: '', title: '', functionId: '', note: '' });
  const { busy, problem, run } = useAction();
  const fns = ev.functions.filter((x) => x.status !== 'CANCELLED');
  const ok = f.title.trim().length >= 2 && !!f.startTime && (!f.endTime || f.endTime > f.startTime);
  const go = async () => { if (await run(() => api('POST', `${base}/events/${ev.id}/agenda`, { date: f.date, startTime: f.startTime, ...(f.endTime ? { endTime: f.endTime } : {}), title: f.title.trim(),
    ...(f.functionId ? { functionId: f.functionId } : {}), ...(f.note.trim() ? { note: f.note.trim() } : {}) }))) onDone(); };
  return (
    <div className="card inner stack">
      <label>{t('ev.what')}<input value={f.title} placeholder={t('ev.whatHint')} onChange={(e) => setF({ ...f, title: e.target.value })} maxLength={160} /></label>
      <div className="grid2"><label>{t('sp.date')}<input type="date" min={ev.firstDate} max={ev.lastDate} value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" /></label>
        <label>{t('ev.inFunction')}<select value={f.functionId} onChange={(e) => setF({ ...f, functionId: e.target.value })}><option value="">—</option>{fns.map((x) => <option key={x.id} value={x.id}>{x.eventName} · {x.date}</option>)}</select></label></div>
      <div className="grid2"><label>{t('sp.from')}<input type="time" value={f.startTime} onChange={(e) => setF({ ...f, startTime: e.target.value })} dir="ltr" /></label><label>{t('ev.until')}<input type="time" value={f.endTime} onChange={(e) => setF({ ...f, endTime: e.target.value })} dir="ltr" /></label></div>
      <label>{t('ev.note')}<input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={300} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ok} onClick={go}>{t('ev.addAgenda')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}

/** The guests' rooms are a group already made: it joins the event, and its bill and the event's become one. */
function LinkGroup({ base, ev, onDone, onClose }: { base: string; ev: EventView; onDone: () => void; onClose: () => void }) {
  const { t } = useT();
  const groups = useLive<{ items: Array<{ id: string; code: string; name: string; status: string; arrival: string | null; blockStatus: { lost: boolean } | null }> }>(`${base}/groups`, 120_000);
  const [groupId, setGroupId] = useState('');
  const { busy, problem, run } = useAction();
  const open = (groups.data?.items ?? []).filter((g) => g.status === 'OPEN' && !g.blockStatus?.lost);
  const go = async () => { if (await run(() => api('PUT', `${base}/events/${ev.id}/group`, { groupId }))) onDone(); };
  return (
    <div className="card inner stack">
      {!groups.data ? <Waiting on={groups} /> : <label>{t('ev.whichGroup')}<select value={groupId} onChange={(e) => setGroupId(e.target.value)}><option value="">…</option>{open.map((g) => <option key={g.id} value={g.id}>{g.name} · {g.code}{g.arrival ? ` · ${g.arrival}` : ''}</option>)}</select></label>}
      <p className="muted small">{t('ev.linkNote')}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !groupId} onClick={go}>{t('ev.linkGroup')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </div>
  );
}
