import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { addDays, money, nightsBetween } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Kind = 'ELECTRICITY' | 'GAS' | 'WATER' | 'DIESEL' | 'OTHER'; type Mode = 'READING' | 'AMOUNT'; type Every = 'DAY' | 'WEEK' | 'MONTH';
const KINDS: Kind[] = ['ELECTRICITY', 'GAS', 'WATER', 'DIESEL', 'OTHER']; const MODES: Mode[] = ['READING', 'AMOUNT']; const EVERY: Every[] = ['DAY', 'WEEK', 'MONTH'];
/** The unit a new meter starts with: a label only, and the branch may type its own. */
const UNIT: Record<Kind, string> = { ELECTRICITY: 'kWh', GAS: 'm³', WATER: 'L', DIESEL: 'L', OTHER: '' };
interface Step { id: string; on: string; value: number; restart: boolean; from: string | null; used: number | null; days: number | null; perDay: number | null; usual: number | null; over: number | null; jump: boolean; cost: string | null }
interface Meter { id: string; kind: Kind; name: string; unit: string; mode: Mode; readEvery: Every; rate: string | null; jumpPct: number; meterNo: string | null; active: boolean }
interface MeterNow extends Meter { due: boolean; late: boolean; usual: number | null; last: Step | null }
interface Overview { today: string; currency: string; meters: MeterNow[]; due: number; jumps: number }
interface Entry extends Step { note: string | null; by: string | null; voided: boolean; voidReason: string | null; voidedBy: string | null }
interface Cell { month: string; used: number | null; usedPerRoom: number | null; estimated: boolean; cost: string | null; costPerRoom: string | null; bill: { amount: string; units: number | null; ref: string | null } | null }
interface Report { year: number; currency: string; months: { month: string; nights: number; daysCounted: number; daysInMonth: number; cost: string | null; costPerRoom: string | null; estimated: boolean; incomplete: boolean }[];
  meters: (Meter & { any: boolean; months: Cell[]; used: number; cost: string | null })[]; total: { nights: number; cost: string | null; costPerRoom: string | null } }
const amountOk = (v: string) => /^\d{1,9}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0;
const qtyOk = (v: string) => /^\d{1,10}(\.\d{1,3})?$/.test(v.trim());

function useFmt() {
  const { locale } = useT(); const tag = intlTag(locale);
  const num = (v: number) => v.toLocaleString(tag, { maximumFractionDigits: 3 });
  const avg = (v: number) => v.toLocaleString(tag, { maximumFractionDigits: v >= 10 ? 1 : 2 });                 // an average a day or a room: a reading keeps all its decimals
  const together = (n: string, unit: string) => `\u2066${`${n} ${unit}`.trim()}\u2069`;                         // kept left to right as one piece, so a date beside it in Urdu does not run into the unit
  return { num, avg, qty: (v: number, unit: string) => together(num(v), unit), rate: (v: number, unit: string) => together(avg(v), unit),
    day: (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(tag, { day: 'numeric', month: 'short', timeZone: 'UTC' }),
    month: (m: string, long = true) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(tag, { month: long ? 'long' : 'short', year: 'numeric', timeZone: 'UTC' }) };
}

/** Electricity and utilities: the branch's meters and their readings, and what a month's use cost for each occupied room. */
export function Utilities() {
  const { t } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction(); const f = useFmt();
  const pid = property!.id; const record = can('utility.record'); const setup = can('utility.setup'); const base = `/v1/properties/${pid}/utilities`;
  const [o, setO] = useState<Overview | null>(null); const [done, setDone] = useState<{ text: string; warn: boolean } | null>(null); const [stamp, setStamp] = useState(0);
  const [read, setRead] = useState<MeterNow | null>(null); const [edit, setEdit] = useState<MeterNow | 'new' | null>(null); const [drop, setDrop] = useState<{ m: Meter; e: Entry } | null>(null); const [bill, setBill] = useState<{ m: Meter; c: Cell } | null>(null);
  const load = async () => { const r = await run(() => api<Overview>('GET', base)); if (r) { setO(r); setStamp((n) => n + 1); } };
  useEffect(() => { setO(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [pid]);
  const finish = (text: string, warn = false) => { setRead(null); setEdit(null); setDrop(null); setBill(null); setDone({ text, warn }); void load(); };
  if (!o) return <section className="stack"><h2>{t('ut.title')}</h2>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  const cash = (v: string) => money(v, o.currency); const start = (g: () => void) => { setDone(null); g(); };
  const inUse = o.meters.filter((m) => m.active); const idle = o.meters.filter((m) => !m.active);
  const card = (m: MeterNow) => { const l = m.last; const reading = m.mode === 'READING'; return (
    <li key={m.id} className="card stack">
      <div className="row wrap"><strong><bdi>{m.name}</bdi></strong><span className="muted">{t(`ut.kind.${m.kind}` as Key)}</span>{m.meterNo && <span className="muted small">{t('ut.meterNo', { n: m.meterNo })}</span>}
        {m.late ? <Badge tone="urgent">{t('ut.late')}</Badge> : m.due && <Badge tone="warn">{t('ut.due')}</Badge>}
        {l?.jump && <Badge tone="urgent">{t('ut.jump', { p: l.over ?? 0 })}</Badge>}</div>
      {!l ? <p className="muted">{t('ut.neverRead')}</p> : <p>
        {t(reading ? 'ut.lastReading' : 'ut.lastAmount', { v: f.qty(l.value, m.unit), d: f.day(l.on) })}{!reading && l.cost && <> · {cash(l.cost)}</>}
        {reading && l.used !== null && l.perDay !== null && l.from && <><br />{t('ut.usedSince', { d: f.day(l.from), v: f.qty(l.used, m.unit), per: f.rate(l.perDay, m.unit) })}{l.cost && <> · {t('ut.about', { v: cash(l.cost) })}</>}</>}
        {!reading && l.perDay !== null && l.from && <><br />{t('ut.perDaySince', { per: f.rate(l.perDay, m.unit), d: f.day(l.from) })}</>}
        {l.restart && <><br /><span className="muted">{t('ut.restarted')}</span></>}
        <br /><span className="muted small">{m.usual !== null ? t('ut.usual', { v: f.rate(m.usual, m.unit) }) : t('ut.usualNotYet')}</span></p>}
      {((record && m.active) || setup) && <div className="row wrap">
        {record && m.active && <button type="button" className={m.due || !reading ? 'primary' : undefined} onClick={() => start(() => setRead(m))}>{t(reading ? 'ut.read' : 'ut.addAmount')}</button>}
        {setup && <button type="button" className="link" onClick={() => start(() => setEdit(m))}>{t('common.edit')}</button>}</div>}
      <History base={base} m={m} today={o.today} stamp={stamp} currency={o.currency} canVoid={record} onVoid={(e) => start(() => setDrop({ m, e }))} />
    </li>); };
  return (
    <section className="stack">
      <h2>{t('ut.title')}</h2><p className="muted">{t('ut.help')}</p>
      {done && <p className={done.warn ? 'warnbox' : 'okbox'} role="status">{done.text}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {o.meters.length === 0 && <p className="warnbox">{t(setup ? 'ut.noMetersSetup' : 'ut.noMeters')}</p>}
      {inUse.length > 0 && <>
        <h3>{t('ut.meters')}{o.due > 0 && <> <Badge tone="warn">{t('ut.dueCount', { n: o.due })}</Badge></>}</h3>
        <ul className="plain stack">{inUse.map(card)}</ul></>}
      {setup && <div className="actions"><button type="button" onClick={() => start(() => setEdit('new'))}>{t('ut.addMeter')}</button></div>}
      {idle.length > 0 && <details><summary>{t('ut.notUsed', { n: idle.length })}</summary><ul className="plain stack">{idle.map(card)}</ul></details>}

      {o.meters.length > 0 && <YearReport base={base} today={o.today} stamp={stamp} canBill={setup} onBill={(m, c) => start(() => setBill({ m, c }))} />}

      {read && <ReadSheet base={base} m={read} today={o.today} onClose={() => setRead(null)} onDone={finish} />}
      {edit && <MeterSheet base={base} meter={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onDone={finish} />}
      {drop && <VoidSheet base={base} m={drop.m} e={drop.e} onClose={() => setDrop(null)} onDone={finish} />}
      {bill && <BillSheet base={base} m={bill.m} c={bill.c} onClose={() => setBill(null)} onDone={finish} />}
    </section>
  );
}

/** A meter's readings in a month, the voided ones with them: read when it is opened. */
function History({ base, m, today, stamp, currency, canVoid, onVoid }: { base: string; m: Meter; today: string; stamp: number; currency: string; canVoid: boolean; onVoid: (e: Entry) => void }) {
  const { t } = useT(); const f = useFmt(); const [open, setOpen] = useState(false); const [month, setMonth] = useState(today.slice(0, 7)); const [r, setR] = useState<Entry[] | null>(null); const reading = m.mode === 'READING';
  useEffect(() => { if (!open) return; let live = true; setR(null); void api<{ items: Entry[] }>('GET', `${base}/meters/${m.id}/readings?month=${month}`).then((x) => { if (live) setR(x.items); }).catch(() => undefined); return () => { live = false; }; }, [base, m.id, month, open, stamp]);
  const shift = (by: number) => { const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + by); setMonth(d.toISOString().slice(0, 7)); };
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}><summary>{t(reading ? 'ut.history' : 'ut.entries')}</summary>
      <div className="row"><button type="button" onClick={() => shift(-1)} aria-label={t('ln.prevMonth')}>‹</button><strong>{f.month(month)}</strong><button type="button" disabled={month >= today.slice(0, 7)} onClick={() => shift(1)} aria-label={t('ln.nextMonth')}>›</button></div>
      {r === null ? <Spinner /> : r.length === 0 ? <p className="muted">{t('ut.noneMonth')}</p> :
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ut.col.date')}</th><th scope="col" className="num">{t(reading ? 'ut.col.reading' : 'ut.col.amount')}{m.unit && <> (<bdi>{m.unit}</bdi>)</>}</th>
          {reading && <th scope="col" className="num">{t('ut.col.used')}</th>}<th scope="col" className="num">{t('ut.col.perDay')}</th><th scope="col" className="num">{t(reading ? 'ut.col.about' : 'ut.col.cost')}</th>
          <th scope="col">{t('ut.col.by')}</th><th scope="col"><span className="sr-only">{t('at.actions')}</span></th></tr></thead>
          <tbody>{r.map((e) => (
            <tr key={e.id}><th scope="row">{f.day(e.on)}</th>
              <td className="num">{e.voided ? <s>{f.num(e.value)}</s> : f.num(e.value)}{e.restart && !e.voided && <><br /><span className="muted small">{t('ut.restartMark')}</span></>}</td>
              {reading && <td className="num">{e.used !== null ? f.num(e.used) : '–'}</td>}
              <td className="num">{e.perDay !== null ? f.avg(e.perDay) : '–'}{e.jump && <><br /><Badge tone="urgent">{t('ut.jump', { p: e.over ?? 0 })}</Badge></>}</td>
              <td className="num">{e.cost ? money(e.cost, currency) : '–'}</td>
              <td className="small">{e.voided ? <><Badge tone="neutral">{t('ut.voided')}</Badge><br /><bdi>{e.voidReason}</bdi>{e.voidedBy && <><br /><span className="muted"><bdi>{e.voidedBy}</bdi></span></>}</>
                : <>{e.by && <bdi>{e.by}</bdi>}{e.note && <><br /><span className="muted"><bdi>{e.note}</bdi></span></>}</>}</td>
              <td>{canVoid && !e.voided && <button type="button" className="link" onClick={() => onVoid(e)}>{t('ut.void')}</button>}</td></tr>))}</tbody></table></div>}
    </details>
  );
}

/** A year by month: the cost of all the meters beside the room nights, then each meter's own use and cost, with its bill. */
function YearReport({ base, today, stamp, canBill, onBill }: { base: string; today: string; stamp: number; canBill: boolean; onBill: (m: Meter, c: Cell) => void }) {
  const { t } = useT(); const f = useFmt(); const thisYear = Number(today.slice(0, 4)); const [year, setYear] = useState(Number(addDays(today, -31).slice(0, 4)));   // in January the year just ended is the one with figures
  const [r, setR] = useState<Report | null>(null);
  useEffect(() => { let live = true; void api<Report>('GET', `${base}/report?year=${year}`).then((x) => { if (live) setR(x); }).catch(() => undefined); return () => { live = false; }; }, [base, year, stamp]);
  const cash = (v: string) => money(v, r?.currency ?? ''); const est = <span className="muted small"> {t('ut.est')}</span>; const shown = r && r.year === year ? r : null;
  return (<>
    <h3>{t('ut.report')}</h3><p className="muted small">{t('ut.reportHelp')}</p>
    <div className="row"><button type="button" disabled={year <= 2000} onClick={() => setYear(year - 1)} aria-label={t('ut.prevYear')}>‹</button><strong dir="ltr">{year}</strong><button type="button" disabled={year >= thisYear} onClick={() => setYear(year + 1)} aria-label={t('ut.nextYear')}>›</button></div>
    {shown === null ? <Spinner /> : !shown.meters.some((m) => m.any) ? <p className="muted">{t('ut.noReport', { year })}</p> : <>
      <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ut.col.month')}</th><th scope="col" className="num">{t('ut.col.nights')}</th><th scope="col" className="num">{t('ut.col.cost')}</th><th scope="col" className="num">{t('ut.col.perRoom')}</th></tr></thead>
        <tbody>{shown.months.map((m) => (
          <tr key={m.month}><th scope="row">{f.month(m.month, false)}</th>
            <td className="num">{m.nights > 0 ? f.num(m.nights) : '–'}{m.daysCounted > 0 && m.daysCounted < m.daysInMonth && <><br /><span className="muted small">{t('ut.partDays', { n: m.daysCounted, m: m.daysInMonth })}</span></>}</td>
            <td className="num">{m.cost ? <>{cash(m.cost)}{m.estimated && est}</> : '–'}{m.incomplete && <><br /><span className="muted small">{t('ut.incomplete')}</span></>}</td>
            <td className="num">{m.costPerRoom ? cash(m.costPerRoom) : '–'}</td></tr>))}</tbody>
        <tfoot><tr><th scope="row">{t('ut.total')}</th><td className="num">{shown.total.nights > 0 ? f.num(shown.total.nights) : '–'}</td><td className="num">{shown.total.cost ? <>{cash(shown.total.cost)}{shown.months.some((m) => m.estimated) && est}</> : '–'}</td><td className="num">{shown.total.costPerRoom ? cash(shown.total.costPerRoom) : '–'}</td></tr></tfoot></table></div>
      <h4>{t('ut.byMeter')}</h4>
      {shown.meters.map((m) => (
        <details key={m.id}><summary><bdi>{m.name}</bdi> · <span dir="ltr">{f.qty(m.used, m.unit)}</span>{m.cost && <> · {cash(m.cost)}</>}</summary>
          <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ut.col.month')}</th><th scope="col" className="num">{t('ut.col.used')}{m.unit && <> (<bdi>{m.unit}</bdi>)</>}</th><th scope="col" className="num">{t('ut.col.usedPerRoom')}</th>
            <th scope="col" className="num">{t('ut.col.cost')}</th><th scope="col" className="num">{t('ut.col.perRoom')}</th><th scope="col">{t('ut.col.bill')}</th></tr></thead>
            <tbody>{m.months.map((c) => (
              <tr key={c.month}><th scope="row">{f.month(c.month, false)}</th>
                <td className="num">{c.used !== null ? f.num(c.used) : '–'}</td><td className="num">{c.usedPerRoom !== null ? f.avg(c.usedPerRoom) : '–'}</td>
                <td className="num">{c.cost ? <>{cash(c.cost)}{c.estimated && est}</> : '–'}</td><td className="num">{c.costPerRoom ? cash(c.costPerRoom) : '–'}</td>
                <td className="small">{c.bill && <>{c.bill.ref ? <bdi>{t('ut.billRef', { ref: c.bill.ref })}</bdi> : t('ut.billIn')}{c.bill.units !== null && <><br />{t('ut.billSays', { v: f.qty(c.bill.units, m.unit) })}</>}{canBill && <br />}</>}
                  {canBill ? <button type="button" className="link" onClick={() => onBill(m, c)}>{t(c.bill ? 'ut.changeBill' : 'ut.enterBill')}</button> : !c.bill && '–'}</td></tr>))}</tbody></table></div>
        </details>))}
    </>}
  </>);
}

/** A reading is entered: the number on the meter, or an amount. The sheet says what the number means before it is saved. */
function ReadSheet({ base, m, today, onClose, onDone }: { base: string; m: MeterNow; today: string; onClose: () => void; onDone: (message: string, warn?: boolean) => void }) {
  const { t } = useT(); const f = useFmt(); const { busy, problem, run } = useAction(); const reading = m.mode === 'READING'; const l = m.last;
  const [on, setOn] = useState(today); const [value, setValue] = useState(''); const [restart, setRestart] = useState(false); const [cost, setCost] = useState(''); const [note, setNote] = useState('');
  const v = value.trim(); const n = Number(v); const valid = qtyOk(v) && (reading || n > 0);
  // what this number says was used can only be told here when it follows the meter's newest reading
  const after = reading && l !== null && on > l.on && valid && !restart;
  const used = after ? Math.round((n - l.value) * 1000) / 1000 : null; const perDay = used !== null ? used / Math.max(1, nightsBetween(l!.on, on)) : null;
  const below = used !== null && used < 0; const over = perDay !== null && !below && m.usual ? Math.round((perDay / m.usual - 1) * 100) : null;
  const ok = valid && on !== '' && on <= today && !below && (cost.trim() === '' || amountOk(cost));
  const save = async () => {
    const r = await run(() => api<Step>('POST', `${base}/meters/${m.id}/readings`, { on, value: v, ...(reading ? (restart ? { restart: true } : {}) : cost.trim() ? { cost: cost.trim() } : {}), note: note.trim() || null }));
    if (!r) return; const p = { name: m.name, v: f.qty(r.value, m.unit), d: f.day(r.on) };
    if (r.jump) onDone(t('ut.done.JUMP', { ...p, p: r.over ?? 0 }), true);
    else onDone(reading && r.used !== null ? t('ut.done.USED', { ...p, used: f.qty(r.used, m.unit) }) : t('ut.done.READ', p));
  };
  return (
    <Sheet sticky title={t(reading ? 'ut.readTitle' : 'ut.amountTitle', { name: m.name })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {l && <p className="muted">{t(reading ? 'ut.lastReading' : 'ut.lastAmount', { v: f.qty(l.value, m.unit), d: f.day(l.on) })}</p>}
        <label>{t('ut.date')}<input type="date" value={on} max={today} required dir="ltr" onChange={(e) => setOn(e.target.value)} /></label>
        <label>{t(`ut.value.${m.mode}` as Key, { unit: m.unit })}<input value={value} required inputMode="decimal" dir="ltr" autoFocus onChange={(e) => setValue(e.target.value)} /></label>
        {below && <p className="warnbox" role="alert">{t('ut.below', { d: f.day(l!.on), v: f.qty(l!.value, m.unit) })}</p>}
        {used !== null && perDay !== null && !below && <p role="status">{t('ut.willUse', { v: f.qty(used, m.unit), d: f.day(l!.on), per: f.rate(perDay, m.unit) })}</p>}
        {over !== null && over > m.jumpPct && <p className="warnbox" role="alert">{t('ut.willJump', { p: over, v: f.rate(m.usual!, m.unit) })}</p>}
        {reading ? <label className="row"><input type="checkbox" checked={restart} onChange={(e) => setRestart(e.target.checked)} />{t('ut.restart')}</label>
          : <><label>{t('ut.cost')}<input value={cost} inputMode="decimal" dir="ltr" onChange={(e) => setCost(e.target.value)} /></label>{m.rate && <p className="muted small">{t('ut.costHelp')}</p>}</>}
        <label>{t('ut.note')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function VoidSheet({ base, m, e, onClose, onDone }: { base: string; m: Meter; e: Entry; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const f = useFmt(); const { busy, problem, run } = useAction(); const [reason, setReason] = useState('');
  const drop = async () => { if (await run(() => api('POST', `${base}/readings/${e.id}/void`, { reason: reason.trim() }))) onDone(t('ut.done.VOID', { name: m.name, d: f.day(e.on) })); };
  return (
    <Sheet sticky title={t('ut.voidTitle', { d: f.day(e.on) })} onClose={onClose}>
      <form className="stack" onSubmit={(x) => { x.preventDefault(); void drop(); }}>
        <p><bdi>{m.name}</bdi> · <span dir="ltr">{f.qty(e.value, m.unit)}</span></p><p className="muted">{t('ut.voidHelp')}</p>
        <label>{t('ut.voidWhy')}<input value={reason} required minLength={3} maxLength={300} autoFocus onChange={(x) => setReason(x.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('ut.keep')}</button><button className="primary" type="submit" disabled={busy || reason.trim().length < 3}>{t('ut.voidDo')}</button></div>
      </form>
    </Sheet>
  );
}

/** A meter is listed or put right: what it measures, how it is read and how often, and the price of one unit for the estimate. */
function MeterSheet({ base, meter, onClose, onDone }: { base: string; meter: MeterNow | null; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const fixed = !!meter?.last; const [touched, setTouched] = useState(false);
  const [f, setF] = useState({ kind: meter?.kind ?? 'ELECTRICITY' as Kind, name: meter?.name ?? '', unit: meter?.unit ?? UNIT.ELECTRICITY, mode: meter?.mode ?? 'READING' as Mode, readEvery: meter?.readEvery ?? 'DAY' as Every,
    rate: meter?.rate ?? '', jumpPct: String(meter?.jumpPct ?? 50), meterNo: meter?.meterNo ?? '', active: meter?.active ?? true });
  // a new meter follows what it measures: its usual unit, and diesel as an amount, until the person says otherwise
  const setKind = (kind: Kind) => setF((x) => ({ ...x, kind, ...(meter ? {} : { unit: x.unit === UNIT[x.kind] ? UNIT[kind] : x.unit, mode: touched ? x.mode : kind === 'DIESEL' ? 'AMOUNT' : 'READING' }) }));
  const jump = Number(f.jumpPct); const jumpOk = Number.isInteger(jump) && jump >= 10 && jump <= 500; const unit = f.unit.trim();
  const ok = f.name.trim().length >= 2 && unit.length >= 1 && unit.length <= 12 && (f.rate.trim() === '' || amountOk(f.rate)) && jumpOk;
  const save = async () => {
    const body = { kind: f.kind, name: f.name.trim(), unit, mode: f.mode, readEvery: f.readEvery, rate: f.rate.trim() || null, jumpPct: jump, meterNo: f.meterNo.trim() || null, ...(meter ? { active: f.active } : {}) };
    if (await run(() => api(meter ? 'PUT' : 'POST', meter ? `${base}/meters/${meter.id}` : `${base}/meters`, body))) onDone(t('ut.done.METER', { name: body.name }));
  };
  return (
    <Sheet sticky title={meter ? t('ut.editMeter', { name: meter.name }) : t('ut.addMeter')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <div className="grid2">
          <label>{t('ut.f.kind')}<select value={f.kind} onChange={(e) => setKind(e.target.value as Kind)}>{KINDS.map((k) => <option key={k} value={k}>{t(`ut.kind.${k}` as Key)}</option>)}</select></label>
          <label>{t('ut.f.unit')}<input value={f.unit} required maxLength={12} dir="ltr" onChange={(e) => setF({ ...f, unit: e.target.value })} /></label>
        </div>
        <label>{t('ut.f.name')}<input value={f.name} required minLength={2} maxLength={60} autoFocus={!meter} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        {!meter && <p className="muted small">{t('ut.f.nameHelp')}</p>}
        <div role="radiogroup" aria-label={t('ut.f.mode')} className="stack"><strong className="small">{t('ut.f.mode')}</strong>
          {MODES.map((x) => <label key={x} className="row"><input type="radio" name="ut-mode" checked={f.mode === x} disabled={fixed} onChange={() => { setTouched(true); setF({ ...f, mode: x }); }} />{t(`ut.mode.${x}` as Key)}</label>)}
          {fixed && <p className="muted small">{t('ut.f.modeFixed')}</p>}</div>
        <div className="grid2">
          {f.mode === 'READING' && <label>{t('ut.f.every')}<select value={f.readEvery} onChange={(e) => setF({ ...f, readEvery: e.target.value as Every })}>{EVERY.map((x) => <option key={x} value={x}>{t(`ut.every.${x}` as Key)}</option>)}</select></label>}
          <label>{t('ut.f.rate')}<input value={f.rate} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, rate: e.target.value })} /></label>
          <label>{t('ut.f.jump')}<input type="number" inputMode="numeric" min={10} max={500} step={1} value={f.jumpPct} required dir="ltr" onChange={(e) => setF({ ...f, jumpPct: e.target.value })} /></label>
          <label>{t('ut.f.meterNo')}<input value={f.meterNo} maxLength={40} dir="ltr" onChange={(e) => setF({ ...f, meterNo: e.target.value })} /></label>
        </div>
        <p className="muted small">{t('ut.f.rateHelp')}</p>
        {meter && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('ut.f.active')}</label>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** The month's bill for a meter, typed in from the paper: from then on it is the month's cost. */
function BillSheet({ base, m, c, onClose, onDone }: { base: string; m: Meter; c: Cell; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const f = useFmt(); const { busy, problem, run } = useAction();
  const [amount, setAmount] = useState(c.bill?.amount ?? ''); const [units, setUnits] = useState(c.bill && c.bill.units !== null ? String(c.bill.units) : ''); const [ref, setRef] = useState(c.bill?.ref ?? '');
  const url = `${base}/meters/${m.id}/bills/${c.month}`; const label = f.month(c.month); const ok = amountOk(amount) && (units.trim() === '' || qtyOk(units));
  const save = async () => { if (await run(() => api('PUT', url, { amount: amount.trim(), units: units.trim() || null, ref: ref.trim() || null }))) onDone(t('ut.done.BILL', { name: m.name, m: label })); };
  const clear = async () => { if (await run(() => api('DELETE', url))) onDone(t('ut.done.BILL_CLEAR', { name: m.name, m: label })); };
  return (
    <Sheet sticky title={t('ut.billTitle', { name: m.name, m: label })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {c.used !== null && <p className="muted">{t('ut.billReadings', { v: f.qty(c.used, m.unit) })}</p>}
        <label>{t('ut.billAmount')}<input value={amount} required inputMode="decimal" dir="ltr" autoFocus onChange={(e) => setAmount(e.target.value)} /></label>
        <div className="grid2">
          <label>{t('ut.billUnitsIn')}<input value={units} inputMode="decimal" dir="ltr" onChange={(e) => setUnits(e.target.value)} /></label>
          <label>{t('ut.billRefIn')}<input value={ref} maxLength={60} dir="ltr" onChange={(e) => setRef(e.target.value)} /></label>
        </div>
        <p className="muted small">{t('ut.billHelp')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button>{c.bill && <button type="button" disabled={busy} onClick={() => void clear()}>{t('ut.billRemove')}</button>}
          <button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}
