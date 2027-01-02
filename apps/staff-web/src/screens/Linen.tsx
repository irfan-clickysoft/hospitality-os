import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { intlTag, useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet, Spinner } from '../ui/kit.js';

type Place = 'STORE' | 'FLOOR' | 'LAUNDRY';
type Act = 'RECEIVE' | 'ISSUE' | 'BACK' | 'SEND' | 'WRITE_OFF' | 'COUNT';
const ACTS: Act[] = ['ISSUE', 'SEND', 'BACK', 'RECEIVE', 'COUNT', 'WRITE_OFF'];
const REASONS = ['WORN', 'TORN', 'STAINED', 'LOST', 'GUEST', 'OTHER'] as const;
interface Item { id: string; name: string; perRoom: number; parSets: number; cost: string | null; washPrice: string | null; active: boolean; inStore: number; onFloors: number; atLaundry: number; total: number; par: number; short: number }
interface Stock { today: string; currency: string; rooms: number; openBatches: number; lateBatches: number; laundries: string[]; items: Item[] }
interface BatchLine { itemId: string; name: string; sent: number; returned: number; missing: number; outstanding: number; washPrice: string | null }
interface Batch { id: string; number: string; laundry: string; sentOn: string; dueOn: string | null; note: string | null; status: 'OPEN' | 'CLOSED'; late: boolean; closedOn: string | null; closeNote: string | null; by: string | null; lines: BatchLine[];
  sent: number; returned: number; missing: number; outstanding: number; expected: string; unpriced: boolean; bill: string | null; billRef: string | null; difference: string | null }
interface Losses { year: number; currency: string; lost: number; value: string; unpriced: boolean; months: { month: string; lost: number; value: string; found: number }[]; items: { itemId: string; name: string; lost: number; value: string }[]; reasons: { reason: string; lost: number; value: string }[] }
interface MoveRow { id: string; day: string; kind: string; item: string; qty: number; from: Place | null; to: Place | null; reason: string | null; note: string | null; batch: string | null; by: string | null }
const there = (i: Item, p: Place) => (p === 'STORE' ? i.inStore : p === 'FLOOR' ? i.onFloors : i.atLaundry);

/** The branch's linen: stock against par, what moves between the store, the floors and the laundry, laundry batches with their bill check, and the year's losses. */
export function Linen() {
  const { t, locale } = useT(); const { property, can } = useAuth(); const { problem, run } = useAction();
  const pid = property!.id; const manage = can('linen.manage'); const setup = can('linen.setup');
  const [s, setS] = useState<Stock | null>(null); const [batches, setBatches] = useState<Batch[]>([]); const [year, setYear] = useState<number | null>(null); const [loss, setLoss] = useState<Losses | null>(null);
  const [done, setDone] = useState<string | null>(null); const [act, setAct] = useState<Act | null>(null); const [edit, setEdit] = useState<Item | 'new' | null>(null);
  const [back, setBack] = useState<Batch | null>(null); const [close, setClose] = useState<Batch | null>(null); const [bill, setBill] = useState<Batch | null>(null); const [moves, setMoves] = useState(0);
  const base = `/v1/properties/${pid}/linen`;
  const load = async () => {
    const r = await run(() => Promise.all([api<Stock>('GET', base), api<{ items: Batch[] }>('GET', `${base}/batches`)])); if (!r) return;
    setS(r[0]); setBatches(r[1].items); setYear((y) => y ?? Number(r[0].today.slice(0, 4))); setMoves((n) => n + 1);
  };
  useEffect(() => { setS(null); setYear(null); void load(); /* eslint-disable-line react-hooks/exhaustive-deps */ }, [pid]);
  useEffect(() => { if (year === null) return; let live = true; void api<Losses>('GET', `${base}/losses?year=${year}`).then((r) => { if (live) setLoss(r); }).catch(() => undefined); return () => { live = false; }; }, [base, year, moves]);
  const day = (x: string) => new Date(`${x}T00:00:00Z`).toLocaleDateString(intlTag(locale), { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const finish = (m: string) => { setAct(null); setEdit(null); setBack(null); setClose(null); setBill(null); setDone(m); void load(); };
  if (!s) return <section className="stack"><h2>{t('ln.title')}</h2>{problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />}</section>;
  const kept = s.items.filter((i) => i.active); const open = batches.filter((b) => b.status === 'OPEN'); const closed = batches.filter((b) => b.status === 'CLOSED').slice(0, 10);
  const cash = (v: string) => money(v, s.currency);
  const lines = (b: Batch) => b.lines.map((l) => <li key={l.itemId}><bdi>{l.name}</bdi>: {b.status === 'OPEN' ? t('ln.lineOpen', { sent: l.sent, back: l.returned, out: l.outstanding }) : l.missing ? t('ln.lineMissing', { sent: l.sent, back: l.returned, missing: l.missing }) : t('ln.lineClosed', { sent: l.sent })}</li>);
  const check = (b: Batch) => (b.bill === null ? (b.status === 'CLOSED' ? <span className="muted">{t('ln.expected', { v: cash(b.expected) })}</span> : b.returned > 0 ? <span className="muted">{t('ln.expectedSoFar', { v: cash(b.expected) })}</span> : null)
    : <>{t('ln.billed', { bill: cash(b.bill), v: cash(b.expected) })} {b.difference === '0.00' ? <Badge tone="clean">{t('ln.billOk')}</Badge> : b.difference!.startsWith('-') ? <Badge tone="neutral">{t('ln.billUnder', { v: cash(b.difference!.slice(1)) })}</Badge> : <Badge tone="urgent">{t('ln.billOver', { v: cash(b.difference!) })}</Badge>}{b.billRef && <> <span className="muted" dir="ltr">{b.billRef}</span></>}</>);
  return (
    <section className="stack">
      <h2>{t('ln.title')}</h2><p className="muted">{t('ln.help')}</p>
      {done && <p className="okbox" role="status">{done}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {kept.length === 0 ? <p className="warnbox">{t(setup ? 'ln.noItemsSetup' : 'ln.noItems')}</p> : <>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ln.item')}</th><th scope="col" className="num">{t('ln.place.STORE')}</th><th scope="col" className="num">{t('ln.place.FLOOR')}</th><th scope="col" className="num">{t('ln.place.LAUNDRY')}</th></tr></thead>
          <tbody>{kept.map((i) => (
            <tr key={i.id}><th scope="row"><bdi>{i.name}</bdi><br /><span className="muted small">{t('ln.ofPar', { total: i.total, par: i.par })}</span>{i.short > 0 && <> <Badge tone="warn">{t('ln.short', { n: i.short })}</Badge></>}</th>
              <td className="num">{i.inStore}</td><td className="num">{i.onFloors}</td><td className="num">{i.atLaundry}</td></tr>))}</tbody></table></div>
        <p className="muted small">{t('ln.parHelp', { rooms: s.rooms })}</p>
        {manage && <div className="row wrap">{ACTS.map((a) => <button key={a} type="button" className={a === 'ISSUE' || a === 'SEND' ? 'primary' : undefined} onClick={() => { setDone(null); setAct(a); }}>{t(`ln.act.${a}` as Key)}</button>)}</div>}
      </>}

      <h3>{t('ln.batches')}{s.lateBatches > 0 && <> <Badge tone="urgent">{t('ln.lateCount', { n: s.lateBatches })}</Badge></>}</h3>
      {open.length === 0 ? <p className="muted">{t('ln.noOpen')}</p> : <ul className="plain stack">{open.map((b) => (
        <li key={b.id} className="card stack"><div className="row wrap"><strong dir="ltr">{b.number}</strong><bdi>{b.laundry}</bdi><span className="muted">{t('ln.sentOn', { d: day(b.sentOn) })}</span>
          {b.dueOn && (b.late ? <Badge tone="urgent">{t('ln.wasDue', { d: day(b.dueOn) })}</Badge> : <span className="muted">{t('ln.due', { d: day(b.dueOn) })}</span>)}</div>
          <ul className="small">{lines(b)}</ul>{b.note && <p className="muted small"><bdi>{b.note}</bdi></p>}
          <p className="small">{check(b)}{b.unpriced && <> <span className="muted">{t('ln.unpriced')}</span></>}</p>
          {manage && <div className="row wrap">{b.outstanding > 0 && <button type="button" className="primary" onClick={() => { setDone(null); setBack(b); }}>{t('ln.takeBack')}</button>}
            <button type="button" onClick={() => { setDone(null); setClose(b); }}>{t('ln.close')}</button><button type="button" className="link" onClick={() => { setDone(null); setBill(b); }}>{t(b.bill === null ? 'ln.enterBill' : 'ln.changeBill')}</button></div>}
        </li>))}</ul>}
      {closed.length > 0 && <details><summary>{t('ln.closedBatches', { n: closed.length })}</summary>
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ln.batch')}</th><th scope="col">{t('ln.whatWent')}</th><th scope="col">{t('ln.bill')}</th></tr></thead>
          <tbody>{closed.map((b) => (
            <tr key={b.id}><th scope="row"><span dir="ltr">{b.number}</span><br /><bdi>{b.laundry}</bdi><br /><span className="muted small">{day(b.sentOn)}{b.closedOn && b.closedOn !== b.sentOn ? ` – ${day(b.closedOn)}` : ''}</span></th>
              <td><ul className="plain small">{lines(b)}</ul>{b.missing > 0 && <Badge tone="urgent">{t('ln.missing', { n: b.missing })}</Badge>}{b.closeNote && <><br /><span className="muted small"><bdi>{b.closeNote}</bdi></span></>}</td>
              <td className="small">{check(b)}{manage && <><br /><button type="button" className="link" onClick={() => { setDone(null); setBill(b); }}>{t(b.bill === null ? 'ln.enterBill' : 'ln.changeBill')}</button></>}</td></tr>))}</tbody></table></div>
      </details>}

      {loss && year !== null && <>
        <div className="row"><button type="button" onClick={() => setYear(year - 1)} aria-label={t('lv.prevYear')}>‹</button><h3 style={{ margin: 0 }}>{t('ln.losses', { y: year })}</h3><button type="button" onClick={() => setYear(year + 1)} aria-label={t('lv.nextYear')}>›</button></div>
        {loss.lost === 0 && loss.months.every((m) => m.found === 0) ? <p className="muted">{t('ln.noLosses')}</p> : <>
          <p>{t('ln.lossTotal', { n: loss.lost, v: cash(loss.value) })}{loss.unpriced && <> <span className="muted small">{t('ln.lossUnpriced')}</span></>}</p>
          <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ln.month')}</th><th scope="col" className="num">{t('ln.lost')}</th><th scope="col" className="num">{t('ln.value')}</th><th scope="col" className="num">{t('ln.found')}</th></tr></thead>
            <tbody>{loss.months.filter((m) => m.lost > 0 || m.found > 0).map((m) => (
              <tr key={m.month}><th scope="row">{new Date(`${m.month}-01T00:00:00Z`).toLocaleDateString(intlTag(locale), { month: 'long', timeZone: 'UTC' })}</th><td className="num">{m.lost}</td><td className="num">{cash(m.value)}</td><td className="num">{m.found || ''}</td></tr>))}</tbody></table></div>
          <div className="grid2">
            <div><h4>{t('ln.byReason')}</h4><ul className="plain small">{loss.reasons.map((r) => <li key={r.reason}>{t(`ln.reason.${r.reason}` as Key)}: {r.lost} · {cash(r.value)}</li>)}</ul></div>
            <div><h4>{t('ln.byItem')}</h4><ul className="plain small">{loss.items.map((i) => <li key={i.itemId}><bdi>{i.name}</bdi>: {i.lost} · {cash(i.value)}</li>)}</ul></div>
          </div>
        </>}
      </>}

      <Ledger base={base} today={s.today} stamp={moves} day={day} />

      {setup && <>
        <h3>{t('ln.items')}</h3><p className="muted small">{t('ln.itemsHelp')}</p>
        {s.items.length > 0 && <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ln.item')}</th><th scope="col">{t('ln.parCol')}</th><th scope="col">{t('ln.prices')}</th><th scope="col"><span className="sr-only">{t('at.actions')}</span></th></tr></thead>
          <tbody>{s.items.map((i) => (
            <tr key={i.id}><th scope="row"><bdi>{i.name}</bdi>{!i.active && <> <Badge tone="neutral">{t('ln.putAway')}</Badge></>}</th>
              <td>{i.perRoom === 0 ? t('ln.noPar') : t('ln.parWorked', { per: i.perRoom, sets: i.parSets, par: i.par })}</td>
              <td>{i.cost ? t('ln.costIs', { v: cash(i.cost) }) : <span className="muted">{t('ln.noCost')}</span>}<br />{i.washPrice ? t('ln.washIs', { v: cash(i.washPrice) }) : <span className="muted">{t('ln.noWash')}</span>}</td>
              <td><button type="button" className="link" onClick={() => { setDone(null); setEdit(i); }}>{t('common.edit')}</button></td></tr>))}</tbody></table></div>}
        <div className="actions"><button type="button" onClick={() => { setDone(null); setEdit('new'); }}>{t('ln.addItem')}</button></div>
      </>}

      {act && <EntrySheet base={base} act={act} stock={s} onClose={() => setAct(null)} onDone={finish} />}
      {edit && <ItemSheet base={base} item={edit === 'new' ? null : edit} rooms={s.rooms} onClose={() => setEdit(null)} onDone={finish} />}
      {back && <BackSheet base={base} b={back} onClose={() => setBack(null)} onDone={finish} />}
      {close && <CloseSheet base={base} b={close} onClose={() => setClose(null)} onDone={finish} />}
      {bill && <BillSheet base={base} b={bill} currency={s.currency} onClose={() => setBill(null)} onDone={finish} />}
    </section>
  );
}

/** One sheet for the six entries: pieces by item, with the place, the reason, the laundry and the note each one needs. */
function EntrySheet({ base, act, stock, onClose, onDone }: { base: string; act: Act; stock: Stock; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const items = stock.items.filter((i) => i.active);
  const [place, setPlace] = useState<'STORE' | 'FLOOR'>(act === 'SEND' ? 'FLOOR' : 'STORE'); const [n, setN] = useState<Record<string, string>>({});
  const [reason, setReason] = useState(''); const [note, setNote] = useState(''); const [laundry, setLaundry] = useState(stock.laundries[0] ?? ''); const [dueOn, setDueOn] = useState('');
  const from: Place | null = act === 'ISSUE' ? 'STORE' : act === 'BACK' ? 'FLOOR' : act === 'SEND' || act === 'WRITE_OFF' || act === 'COUNT' ? place : null;
  const picks = act !== 'RECEIVE' && act !== 'ISSUE' && act !== 'BACK';
  const filled = items.filter((i) => (n[i.id] ?? '') !== '' && (act === 'COUNT' || Number(n[i.id]) > 0));
  const over = act !== 'COUNT' && from ? filled.find((i) => Number(n[i.id]) > there(i, from)) : undefined;
  const ok = filled.length > 0 && !over && (act !== 'WRITE_OFF' || (!!reason && (reason !== 'OTHER' || !!note.trim()))) && (act !== 'SEND' || laundry.trim().length >= 2);
  const total = filled.reduce((x, i) => x + Number(n[i.id]), 0);
  const send = async () => {
    const pieces = filled.map((i) => ({ itemId: i.id, qty: Number(n[i.id]) })); const why = note.trim() || null;
    const r = act === 'COUNT' ? await run(() => api<{ items: { difference: number; opening: boolean }[] }>('POST', `${base}/count`, { place, lines: filled.map((i) => ({ itemId: i.id, counted: Number(n[i.id]) })), note: why }))
      : act === 'SEND' ? await run(() => api<{ number: string }>('POST', `${base}/batches`, { laundry: laundry.trim(), from: place, dueOn: dueOn || null, lines: pieces, note: why }))
        : await run(() => api('POST', `${base}/moves`, { kind: act, lines: pieces, ...(act === 'WRITE_OFF' ? { place, reason } : {}), note: why }));
    if (!r) return;
    if (act === 'COUNT') {
      const d = (r as unknown as { items: { difference: number; opening: boolean }[] }).items; const sum = (f: (i: { difference: number; opening: boolean }) => number) => d.reduce((x, i) => x + f(i), 0);
      const opening = sum((i) => (i.opening ? i.difference : 0)); const n = { short: sum((i) => Math.max(0, -i.difference)), found: sum((i) => (i.opening ? 0 : Math.max(0, i.difference))), opening };
      onDone(t(opening ? 'ln.done.COUNT_OPENING' : 'ln.done.COUNT', n));
    }
    else if (act === 'SEND') onDone(t('ln.done.SEND', { n: (r as { number: string }).number, q: total, laundry: laundry.trim() }));
    else onDone(t(`ln.done.${act}` as Key, { q: total }));
  };
  return (
    <Sheet sticky title={t(`ln.act.${act}` as Key)} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <p className="muted small">{t(`ln.actHelp.${act}` as Key)}</p>
        {picks && <label>{t(act === 'COUNT' ? 'ln.countWhere' : act === 'SEND' ? 'ln.sendFrom' : 'ln.wasWhere')}<select value={place} onChange={(e) => setPlace(e.target.value as 'STORE' | 'FLOOR')}><option value="STORE">{t('ln.place.STORE')}</option><option value="FLOOR">{t('ln.place.FLOOR')}</option></select></label>}
        {act === 'SEND' && <div className="grid2">
          <label>{t('ln.laundry')}<input value={laundry} list="ln-laundries" required minLength={2} maxLength={80} onChange={(e) => setLaundry(e.target.value)} /><datalist id="ln-laundries">{stock.laundries.map((l) => <option key={l} value={l} />)}</datalist></label>
          <label>{t('ln.dueBack')}<input type="date" value={dueOn} min={stock.today} dir="ltr" onChange={(e) => setDueOn(e.target.value)} /></label>
        </div>}
        {act === 'WRITE_OFF' && <label>{t('ln.why')}<select value={reason} required onChange={(e) => setReason(e.target.value)}><option value="">{t('lv.choose')}</option>{REASONS.map((r) => <option key={r} value={r}>{t(`ln.reason.${r}` as Key)}</option>)}</select></label>}
        <fieldset><legend>{t(act === 'COUNT' ? 'ln.counted' : 'ln.howMany')}</legend><div className="stack">
          {items.map((i) => (
            <label key={i.id} className="row"><span style={{ flex: 1 }}><bdi>{i.name}</bdi>{from && <span className="muted small"> · {t(act === 'COUNT' ? 'ln.recordSays' : 'ln.thereNow', { n: there(i, from) })}</span>}</span>
              <input type="number" inputMode="numeric" min={0} max={act !== 'COUNT' && from ? there(i, from) : 100000} step={1} value={n[i.id] ?? ''} dir="ltr" style={{ width: '6rem' }} aria-label={i.name} onChange={(e) => setN({ ...n, [i.id]: e.target.value })} /></label>))}
        </div></fieldset>
        {over && from && <p className="error" role="alert">{t('ln.tooMany', { name: over.name, n: there(over, from) })}</p>}
        <label>{t(act === 'WRITE_OFF' && reason === 'OTHER' ? 'ln.noteNeeded' : 'ln.note')}<input value={note} maxLength={300} required={act === 'WRITE_OFF' && reason === 'OTHER'} onChange={(e) => setNote(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t(`ln.do.${act}` as Key)}</button></div>
      </form>
    </Sheet>
  );
}

function BackSheet({ base, b, onClose, onDone }: { base: string; b: Batch; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const out = b.lines.filter((l) => l.outstanding > 0); const [n, setN] = useState<Record<string, string>>({});
  const filled = out.filter((l) => Number(n[l.itemId] ?? 0) > 0); const over = filled.find((l) => Number(n[l.itemId]) > l.outstanding); const total = filled.reduce((x, l) => x + Number(n[l.itemId]), 0);
  const send = async () => { if (await run(() => api('POST', `${base}/batches/${b.id}/return`, { lines: filled.map((l) => ({ itemId: l.itemId, qty: Number(n[l.itemId]) })) }))) onDone(t('ln.done.RETURN', { q: total, n: b.number })); };
  return (
    <Sheet sticky title={t('ln.backTitle', { n: b.number, laundry: b.laundry })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        <p className="muted small">{t('ln.backHelp')}</p>
        <div className="actions"><button type="button" onClick={() => setN(Object.fromEntries(out.map((l) => [l.itemId, String(l.outstanding)])))}>{t('ln.allBack')}</button></div>
        <fieldset><legend>{t('ln.cameBack')}</legend><div className="stack">{out.map((l) => (
          <label key={l.itemId} className="row"><span style={{ flex: 1 }}><bdi>{l.name}</bdi><span className="muted small"> · {t('ln.stillOut', { n: l.outstanding })}</span></span>
            <input type="number" inputMode="numeric" min={0} max={l.outstanding} step={1} value={n[l.itemId] ?? ''} dir="ltr" style={{ width: '6rem' }} aria-label={l.name} onChange={(e) => setN({ ...n, [l.itemId]: e.target.value })} /></label>))}</div></fieldset>
        {over && <p className="error" role="alert">{t('ln.tooMany', { name: over.name, n: over.outstanding })}</p>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || filled.length === 0 || !!over}>{t('ln.takeBack')}</button></div>
      </form>
    </Sheet>
  );
}

function CloseSheet({ base, b, onClose, onDone }: { base: string; b: Batch; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const out = b.lines.filter((l) => l.outstanding > 0); const [note, setNote] = useState('');
  const send = async () => { if (await run(() => api('POST', `${base}/batches/${b.id}/close`, { missing: b.outstanding, note: note.trim() || null }))) onDone(t(b.outstanding ? 'ln.done.CLOSE_MISSING' : 'ln.done.CLOSE', { n: b.number, q: b.outstanding })); };
  return (
    <Sheet sticky title={t('ln.closeTitle', { n: b.number })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void send(); }}>
        {out.length === 0 ? <p>{t('ln.closeAllBack')}</p> : <>
          <p className="warnbox">{t('ln.closeMissing', { q: b.outstanding })}</p>
          <ul className="small">{out.map((l) => <li key={l.itemId}><bdi>{l.name}</bdi>: {l.outstanding}</li>)}</ul>
          <label>{t('ln.closeNote')}<input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
        </>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy}>{t('ln.close')}</button></div>
      </form>
    </Sheet>
  );
}

function BillSheet({ base, b, currency, onClose, onDone }: { base: string; b: Batch; currency: string; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [amount, setAmount] = useState(b.bill ?? ''); const [ref, setRef] = useState(b.billRef ?? '');
  const valid = /^\d{1,9}(\.\d{1,2})?$/.test(amount.trim()); const diff = valid ? Number(amount) - Number(b.expected) : null;
  const save = async (v: string | null) => { if (await run(() => api('PUT', `${base}/batches/${b.id}/bill`, { amount: v, ref: v === null ? null : ref.trim() || null }))) onDone(t(v === null ? 'ln.done.BILL_CLEARED' : 'ln.done.BILL', { n: b.number })); };
  return (
    <Sheet sticky title={t('ln.billTitle', { n: b.number, laundry: b.laundry })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(amount.trim()); }}>
        <p>{t('ln.expected', { v: money(b.expected, currency) })}</p><p className="muted small">{t('ln.expectedHelp')}{b.unpriced && <> {t('ln.unpriced')}</>}</p>
        <div className="grid2">
          <label>{t('ln.billAmount')}<input value={amount} inputMode="decimal" required dir="ltr" autoFocus onChange={(e) => setAmount(e.target.value)} /></label>
          <label>{t('ln.billRef')}<input value={ref} maxLength={60} dir="ltr" onChange={(e) => setRef(e.target.value)} /></label>
        </div>
        {diff !== null && <p role="status">{diff === 0 ? t('ln.billOk') : diff > 0 ? t('ln.billOver', { v: money(diff.toFixed(2), currency) }) : t('ln.billUnder', { v: money((-diff).toFixed(2), currency) })}</p>}
        <p className="muted small">{t('ln.billHelp')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions">{b.bill !== null && <button type="button" className="link" disabled={busy} onClick={() => void save(null)}>{t('ln.clearBill')}</button>}<button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !valid}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

function ItemSheet({ base, item, rooms, onClose, onDone }: { base: string; item: Item | null; rooms: number; onClose: () => void; onDone: (message: string) => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const [f, setF] = useState({ name: item?.name ?? '', perRoom: String(item?.perRoom ?? 1), parSets: String(item?.parSets ?? 3), cost: item?.cost ?? '', washPrice: item?.washPrice ?? '', active: item?.active ?? true });
  const amount = (v: string) => v.trim() === '' || /^\d{1,9}(\.\d{1,2})?$/.test(v.trim()); const per = Number(f.perRoom); const sets = Number(f.parSets);
  const ok = f.name.trim().length >= 2 && Number.isInteger(per) && per >= 0 && per <= 50 && amount(f.cost) && amount(f.washPrice);
  const save = async () => {
    const body = { name: f.name.trim(), perRoom: per, parSets: sets, cost: f.cost.trim() || null, washPrice: f.washPrice.trim() || null, ...(item ? { active: f.active } : {}) };
    if (await run(() => api(item ? 'PUT' : 'POST', item ? `${base}/items/${item.id}` : `${base}/items`, body))) onDone(t('ln.done.ITEM', { name: body.name }));
  };
  return (
    <Sheet sticky title={item ? t('ln.editItem', { name: item.name }) : t('ln.addItem')} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <label>{t('ln.itemName')}<input value={f.name} required minLength={2} maxLength={60} autoFocus onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
        <div className="grid2">
          <label>{t('ln.perRoom')}<input type="number" inputMode="numeric" min={0} max={50} step={1} value={f.perRoom} required dir="ltr" onChange={(e) => setF({ ...f, perRoom: e.target.value })} /></label>
          <label>{t('ln.parSets')}<select value={f.parSets} onChange={(e) => setF({ ...f, parSets: e.target.value })}>{[1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8, 9].map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
        </div>
        <p className="muted small">{per === 0 ? t('ln.noParHelp') : t('ln.parPreview', { per, rooms, sets, par: Math.ceil((per * rooms * Math.round(sets * 10)) / 10) })}</p>
        <div className="grid2">
          <label>{t('ln.cost')}<input value={f.cost} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, cost: e.target.value })} /></label>
          <label>{t('ln.washPrice')}<input value={f.washPrice} inputMode="decimal" dir="ltr" onChange={(e) => setF({ ...f, washPrice: e.target.value })} /></label>
        </div>
        <p className="muted small">{t('ln.pricesHelp')}</p>
        {item && <label className="row"><input type="checkbox" checked={f.active} onChange={(e) => setF({ ...f, active: e.target.checked })} />{t('ln.stillKept')}</label>}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="button" onClick={onClose}>{t('common.cancel')}</button><button className="primary" type="submit" disabled={busy || !ok}>{t('common.save')}</button></div>
      </form>
    </Sheet>
  );
}

/** Every movement in a month, newest first: read when it is opened. */
function Ledger({ base, today, stamp, day }: { base: string; today: string; stamp: number; day: (d: string) => string }) {
  const { t, locale } = useT(); const [open, setOpen] = useState(false); const [month, setMonth] = useState(today.slice(0, 7)); const [rows, setRows] = useState<MoveRow[] | null>(null);
  useEffect(() => { if (!open) return; let live = true; setRows(null); void api<{ items: MoveRow[] }>('GET', `${base}/moves?month=${month}`).then((r) => { if (live) setRows(r.items); }).catch(() => { if (live) setRows([]); }); return () => { live = false; }; }, [base, month, open, stamp]);
  const shift = (by: number) => { const d = new Date(`${month}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + by); setMonth(d.toISOString().slice(0, 7)); };
  const where = (r: MoveRow) => (r.from && r.to ? t('ln.fromTo', { from: t(`ln.place.${r.from}` as Key), to: t(`ln.place.${r.to}` as Key) }) : t(`ln.place.${(r.from ?? r.to)!}` as Key));
  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}><summary>{t('ln.ledger')}</summary>
      <div className="row"><button type="button" onClick={() => shift(-1)} aria-label={t('ln.prevMonth')}>‹</button><strong>{new Date(`${month}-01T00:00:00Z`).toLocaleDateString(intlTag(locale), { month: 'long', year: 'numeric', timeZone: 'UTC' })}</strong><button type="button" disabled={month >= today.slice(0, 7)} onClick={() => shift(1)} aria-label={t('ln.nextMonth')}>›</button></div>
      {rows === null ? <Spinner /> : rows.length === 0 ? <p className="muted">{t('ln.noMoves')}</p> : (
        <div className="tablewrap"><table className="nighttable small"><thead><tr><th scope="col">{t('ln.day')}</th><th scope="col">{t('ln.what')}</th><th scope="col" className="num">{t('ln.qty')}</th><th scope="col">{t('ln.by')}</th></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.id}><td>{day(r.day)}</td>
              <th scope="row"><bdi>{r.item}</bdi><br /><span className="muted small">{t(`ln.kind.${r.kind === 'COUNT' ? (r.from ? 'COUNT_SHORT' : 'COUNT_FOUND') : r.kind}` as Key)} · {where(r)}{r.reason && r.kind === 'WRITE_OFF' && <> · {t(`ln.reason.${r.reason}` as Key)}</>}{r.batch && <> · <span dir="ltr">{r.batch}</span></>}</span>{r.note && <><br /><span className="muted small"><bdi>{r.note}</bdi></span></>}</th>
              <td className="num" dir="ltr">{r.to === null ? '−' : r.from === null ? '+' : ''}{r.qty}</td><td className="small"><bdi>{r.by ?? ''}</bdi></td></tr>))}</tbody></table></div>)}
    </details>
  );
}
