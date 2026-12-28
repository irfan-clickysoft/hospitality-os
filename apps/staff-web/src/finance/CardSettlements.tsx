import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate, houseCurrency } from '../lib/format.js';
import { Link } from '../shell/router.js';
import { useAuth } from '../state.js';
import { Badge, Empty, ErrorLine, Sheet, Spinner } from '../ui/kit.js';
import { FeeRates, rateText, type Rates } from './FeeRates.js';

interface Amount { amount: string; currency: string }
interface Acct { id: string; kind: string; name: string; currency: string; closed: boolean; open: { count: number; amount: Amount; oldest: string | null; oldestDays: number | null }; lastSettled: string | null; rates: Rates }
interface Bank { id: string; label: string; name: string; currency: string; personal: string | null }
interface Overview { today: string; companyWide: boolean; ledgerFrom: string | null; accounts: Acct[]; banks: Bank[] }
interface OpenLine { key: string; source: string; id: string; date: string; branch: { id: string; name: string } | null; party: string | null; what: string; doc: string | null; receiptNo: string | null; reference: string | null; method: string | null; way: 'CARD' | 'WALLET'; amount: Amount; expectedFee: Amount | null; ageDays: number }
interface OpenRes { account: { id: string; kind: string; name: string; currency: string }; rates: Rates; today: string; start: { from: string; why: 'OPENING' | 'BEFORE_SETTLEMENTS' } | null; lines: OpenLine[] }
interface Item {
  id: string; number: string; date: string; from: { id: string; name: string }; bank: { id: string; label: string }; payments: number; gross: Amount; received: Amount; fee: Amount; expectedFee: Amount | null; difference: Amount | null; feePct: string | null;
  reference: string | null; note: string | null; by: string | null; at: string; undone: { at: string; reason: string } | null; ledger: { voucher: { id: string; number: string | null } | null; waiting: boolean };
}
interface Detail { id: string; number: string; date: string; currency: string; branches: Array<{ id: string | null; name: string | null; gross: Amount; fee: Amount; received: Amount }>; lines: Array<{ key: string; date: string; branch: { id: string; name: string } | null; party: string | null; what: string; doc: string | null; receiptNo: string | null; method: string | null; amount: Amount }> }

const amountRe = /^\d{1,13}(\.\d{1,2})?$/;
/** Minor units (paisa) from a decimal string, so totals add up exactly. */
const minor = (a: string) => { const neg = a.startsWith('-'); const [w, f = ''] = a.replace('-', '').split('.'); const v = BigInt(w || '0') * 100n + BigInt((f + '00').slice(0, 2)); return neg ? -v : v; };
const dec = (m: bigint) => { const neg = m < 0n; const v = neg ? -m : m; return `${neg ? '-' : ''}${v / 100n}.${String(v % 100n).padStart(2, '0')}`; };
const amt = (m: bigint, cur: string): Amount => ({ amount: dec(m), currency: cur });
/** A difference under one rupee is rounding, not the bank keeping too much. */
const ROUNDING = 100n;
const worth = (d: bigint) => d >= ROUNDING || d <= -ROUNDING;
/** How long money has waited for the bank: a couple of days is normal, a week is worth a call. */
const ageTone = (d: number | null) => (d === null ? 'neutral' : d > 7 ? 'urgent' : d > 3 ? 'warn' : 'neutral');

/** Card settlements: what card machines, the online gateway and wallets took that the bank has not paid out yet, and recording each deposit when it arrives. */
export function CardSettlements() {
  const { t, locale } = useT(); const { can } = useAuth(); const { problem, run } = useAction();
  const [ov, setOv] = useState<Overview | null>(null);
  const [sel, setSel] = useState('');
  const [open, setOpen] = useState<OpenRes | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [history, setHistory] = useState<Item[] | null>(null);
  const [sheet, setSheet] = useState<null | 'settle' | 'fees' | { undo: Item } | { detail: Item }>(null);
  const record = can('books.record');

  const loadOverview = () => run(() => api<Overview>('GET', '/v1/card-settlements')).then((o) => {
    if (!o) return; setOv(o);
    setSel((cur) => cur || (o.accounts.find((a) => a.open.count > 0) ?? o.accounts[0])?.id || '');
  });
  const loadAccount = async () => {
    if (!sel) return; setOpen(null); setHistory(null);
    const [o, h] = await Promise.all([run(() => api<OpenRes>('GET', `/v1/card-settlements/open?accountId=${sel}`)), run(() => api<{ items: Item[] }>('GET', `/v1/card-settlements/history?accountId=${sel}`))]);
    if (o) { setOpen(o); setPicked(new Set(o.lines.map((l) => l.key))); }
    if (h) setHistory(h.items);
  };
  useEffect(() => { void loadOverview(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  useEffect(() => { void loadAccount(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [sel]);
  const done = () => { setSheet(null); void loadOverview(); void loadAccount(); };

  const chosen = useMemo(() => (open ? open.lines.filter((l) => picked.has(l.key)) : []), [open, picked]);
  const cur = open?.account.currency ?? houseCurrency();
  const gross = chosen.reduce((s, l) => s + minor(l.amount.amount), 0n);
  const expected = chosen.some((l) => minor(l.amount.amount) > 0n && !l.expectedFee) ? null : chosen.reduce((s, l) => s + (l.expectedFee ? minor(l.expectedFee.amount) : 0n), 0n);

  if (!ov) return problem ? <ErrorLine code={problem.code} detail={problem.detail} /> : <Spinner />;
  const acct = ov.accounts.find((a) => a.id === sel);
  const toggle = (k: string) => setPicked((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const all = !!open && open.lines.length > 0 && picked.size === open.lines.length;

  return (
    <section className="stack">
      <div className="row between wrap"><h2>{t('stl.title')}</h2></div>
      <p className="muted">{t('stl.help')}</p>
      {ov.accounts.length === 0 ? <Empty text={t('stl.noAccounts')} /> : (
        <div className="tablewrap"><table className="nighttable small">
          <thead><tr><th scope="col">{t('stl.account')}</th><th scope="col" className="num">{t('stl.waiting')}</th><th scope="col">{t('stl.oldest')}</th><th scope="col">{t('stl.lastSettled')}</th><th scope="col">{t('stl.rates')}</th></tr></thead>
          <tbody>{ov.accounts.map((a) => (
            <tr key={a.id}>
              <th scope="row"><button className="link" aria-pressed={a.id === sel} onClick={() => setSel(a.id)}>{a.id === sel ? <strong>{a.name}</strong> : a.name}</button> <span className="muted">· {t(`pa.k.${a.kind}` as Key)}</span>{a.closed && <span className="muted"> — {t('bk.closed')}</span>}</th>
              <td className="num" dir="ltr">{a.open.count ? <>{money(a.open.amount)} <span className="muted">({a.open.count})</span></> : '—'}</td>
              <td>{a.open.oldest ? <Badge tone={ageTone(a.open.oldestDays)}>{t('stl.days', { n: a.open.oldestDays ?? 0 })}</Badge> : '—'}</td>
              <td dir="ltr">{a.lastSettled ?? '—'}</td>
              <td className="small">{t('stl.cardShort')} {rateText(a.rates.card, t)} · {t('stl.walletShort')} {rateText(a.rates.wallet, t)}</td>
            </tr>))}</tbody>
        </table></div>)}
      {ov.banks.length === 0 && <p className="warnbox">{t('stl.noBanks')} <Link to="/finance?tab=banks">{t('fin.banks')}</Link></p>}
      {!ov.ledgerFrom && <p className="muted small">{t('stl.noLedger')}</p>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />

      {acct && (!open ? <Spinner /> : (<>
        <div className="row between wrap"><h3>{t('stl.openFor', { a: acct.name })}</h3>
          <div className="row wrap">{(can('finance.setup') || can('paymentaccount.view')) && <button onClick={() => setSheet('fees')}>{t('stl.fees')}</button>}</div>
        </div>
        {open.start && <p className="muted small">{t(open.start.why === 'OPENING' ? 'stl.startOpening' : 'stl.startBefore', { d: shortDate(open.start.from, locale) })}</p>}
        {open.lines.length === 0 ? <Empty text={t('stl.nothingOpen')} /> : (<>
          <div className="tablewrap"><table className="nighttable small">
            <thead><tr>
              <th scope="col"><input type="checkbox" checked={all} aria-label={t('stl.pickAll')} onChange={() => setPicked(all ? new Set() : new Set(open.lines.map((l) => l.key)))} /></th>
              <th scope="col">{t('bk.date')}</th><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.party')}</th><th scope="col">{t('bk.branch')}</th><th scope="col">{t('bk.details')}</th><th scope="col">{t('bk.ref')}</th><th scope="col" className="num">{t('stl.amount')}</th><th scope="col" className="num">{t('stl.expectedFee')}</th>
            </tr></thead>
            <tbody>{open.lines.map((l) => (
              <tr key={l.key}>
                <td><input type="checkbox" checked={picked.has(l.key)} onChange={() => toggle(l.key)} aria-label={`${l.date} ${l.party ?? ''} ${l.amount.amount}`} /></td>
                <td dir="ltr" className="nowrap">{l.date} {l.ageDays > 3 && <Badge tone={ageTone(l.ageDays)}>{t('stl.days', { n: l.ageDays })}</Badge>}</td>
                <td dir="ltr">{l.receiptNo ?? ''}</td>
                <td><bdi>{l.party ?? '—'}</bdi></td>
                <td>{l.branch?.name ?? t('bk.headOffice')}</td>
                <td>{[t(`bk.what.${l.what}` as Key), l.doc, l.method ? t(`pay.m.${l.method}` as Key) : null].filter(Boolean).join(' · ')}</td>
                <td dir="ltr">{l.reference ?? ''}</td>
                <td className="num" dir="ltr">{money(l.amount)}</td>
                <td className="num" dir="ltr">{l.expectedFee ? money(l.expectedFee) : <span className="muted">—</span>}</td>
              </tr>))}</tbody>
          </table></div>
          <div className="kpis" role="group" aria-label={t('stl.chosen')}>
            <div className="kpi static"><strong dir="ltr">{money(amt(gross, cur))}</strong><span>{t('stl.chosenN', { n: chosen.length })}</span></div>
            <div className="kpi static"><strong dir="ltr">{expected === null ? '—' : money(amt(expected, cur))}</strong><span>{t('stl.expectedFee')}</span></div>
            <div className="kpi static"><strong dir="ltr">{expected === null ? '—' : money(amt(gross - expected, cur))}</strong><span>{t('stl.expectedIn')}</span></div>
          </div>
          {expected === null && <p className="muted small">{t('stl.noRateHint')}</p>}
          {record && <div className="actions"><button className="primary" disabled={!chosen.length || gross <= 0n || !ov.banks.length} onClick={() => setSheet('settle')}>{t('stl.record')}</button></div>}
        </>)}

        <h3>{t('stl.history')}</h3>
        {!history ? <Spinner /> : history.length === 0 ? <Empty text={t('stl.noHistory')} /> : (
          <div className="tablewrap"><table className="nighttable small">
            <thead><tr><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.date')}</th><th scope="col">{t('stl.bank')}</th><th scope="col" className="num">{t('stl.payments')}</th><th scope="col" className="num">{t('stl.taken')}</th><th scope="col" className="num">{t('stl.received')}</th><th scope="col" className="num">{t('stl.fee')}</th><th scope="col">{t('stl.ledger')}</th><th scope="col" /></tr></thead>
            <tbody>{history.map((s) => {
              const off = !!s.undone; const diff = s.difference ? minor(s.difference.amount) : 0n;
              return (
                <tr key={s.id} className={off ? 'books-void' : undefined}>
                  <td dir="ltr"><button className="link" onClick={() => setSheet({ detail: s })}>{s.number}</button></td>
                  <td dir="ltr" className="nowrap">{s.date}</td>
                  <td>{s.bank.label}{s.reference ? <span className="muted"> · <bdi>{s.reference}</bdi></span> : null}</td>
                  <td className="num">{s.payments}</td>
                  <td className="num" dir="ltr">{money(s.gross)}</td>
                  <td className="num" dir="ltr">{money(s.received)}</td>
                  <td className="num" dir="ltr">{money(s.fee)}{s.feePct ? <span className="muted"> ({s.feePct}%)</span> : null}
                    {!off && s.difference && worth(diff) && <div><Badge tone={diff > 0n ? 'warn' : 'neutral'}>{diff > 0n ? t('stl.moreThanExpected', { a: money(s.difference) }) : t('stl.lessThanExpected', { a: money(amt(-diff, s.difference.currency)) })}</Badge></div>}</td>
                  <td className="small">{off ? <Badge tone="urgent">{t('stl.undone')}: {s.undone!.reason}</Badge> : s.ledger.voucher ? <span dir="ltr">{s.ledger.voucher.number}</span> : s.ledger.waiting ? <Link to="/finance?tab=posting">{t('stl.ledgerWaiting')}</Link> : <span className="muted">{t('stl.ledgerOff')}</span>}</td>
                  <td>{record && !off && <button className="link" onClick={() => setSheet({ undo: s })}>{t('stl.undo')}</button>}</td>
                </tr>);
            })}</tbody>
          </table></div>)}
      </>))}

      {sheet === 'settle' && open && <SettleSheet ov={ov} acct={acct!} lines={chosen} gross={gross} expected={expected} onClose={() => setSheet(null)} onDone={done} />}
      {sheet === 'fees' && acct && <Sheet title={`${t('stl.fees')} — ${acct.name}`} onClose={() => { setSheet(null); void loadOverview(); void loadAccount(); }}><FeeRates accountId={acct.id} /></Sheet>}
      {sheet && typeof sheet === 'object' && 'undo' in sheet && <UndoSheet item={sheet.undo} onClose={() => setSheet(null)} onDone={done} />}
      {sheet && typeof sheet === 'object' && 'detail' in sheet && <DetailSheet item={sheet.detail} onClose={() => setSheet(null)} />}
    </section>
  );
}

function SettleSheet({ ov, acct, lines, gross, expected, onClose, onDone }: { ov: Overview; acct: Acct; lines: OpenLine[]; gross: bigint; expected: bigint | null; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction();
  const cur = acct.currency; const banks = ov.banks.filter((b) => b.currency === cur);
  const latest = lines.reduce((m, l) => (l.date > m ? l.date : m), lines[0]!.date);
  const [f, setF] = useState({ bankId: banks[0]?.id ?? '', date: ov.today < latest ? latest : ov.today, received: expected === null ? '' : dec(gross - expected), reference: '', note: '' });
  const ok = amountRe.test(f.received.trim()) && Number(f.received) > 0;
  const got = ok ? minor(f.received.trim()) : null;
  const fee = got === null ? null : gross - got;
  const diff = fee === null || expected === null ? null : fee - expected;
  const save = async () => {
    const r = await run(() => api<{ number: string }>('POST', '/v1/card-settlements', { accountId: acct.id, bankAccountId: f.bankId, date: f.date, received: f.received.trim(), lines: lines.map((l) => ({ source: l.source, id: l.id })), reference: f.reference.trim() || undefined, note: f.note.trim() || undefined }));
    if (r) onDone();
  };
  return (
    <Sheet title={t('stl.record')} onClose={onClose} sticky>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (ok && fee !== null && fee >= 0n && f.bankId) void save(); }}>
        <p className="muted">{t('stl.recordFor', { n: lines.length, a: money(amt(gross, cur)), from: acct.name })}</p>
        <label>{t('stl.bank')}<select value={f.bankId} onChange={(e) => setF({ ...f, bankId: e.target.value })} required>{banks.map((b) => <option key={b.id} value={b.id}>{b.label}{b.personal ? ` (${t('stl.personal', { n: b.personal })})` : ''}</option>)}</select></label>
        <div className="grid2">
          <label>{t('stl.arrivedOn')}<input type="date" value={f.date} min={latest} max={ov.today} onChange={(e) => setF({ ...f, date: e.target.value })} dir="ltr" required /></label>
          <label>{t('stl.receivedAmount', { c: cur })}<input inputMode="decimal" dir="ltr" value={f.received} onChange={(e) => setF({ ...f, received: e.target.value.replace(/[^\d.]/g, '') })} required autoFocus /></label>
        </div>
        <dl className="summary">
          <div><dt>{t('stl.taken')}</dt><dd dir="ltr">{money(amt(gross, cur))}</dd></div>
          <div><dt>{t('stl.fee')}</dt><dd dir="ltr">{fee === null ? '—' : money(amt(fee, cur))}{fee !== null && gross > 0n && fee >= 0n ? <span className="muted"> ({(Number((fee * 10000n) / gross) / 100).toFixed(2)}%)</span> : null}</dd></div>
          <div><dt>{t('stl.expectedFee')}</dt><dd dir="ltr">{expected === null ? t('stl.rateNone') : money(amt(expected, cur))}</dd></div>
        </dl>
        {fee !== null && fee < 0n && <p className="error" role="alert">{t('stl.tooMuch')}</p>}
        {diff !== null && fee !== null && fee >= 0n && worth(diff) && <p className="warnbox">{diff > 0n ? t('stl.keptMore', { a: money(amt(diff, cur)) }) : t('stl.keptLess', { a: money(amt(-diff, cur)) })}</p>}
        <div className="grid2">
          <label>{t('stl.reference')}<input value={f.reference} maxLength={80} onChange={(e) => setF({ ...f, reference: e.target.value })} placeholder={t('stl.referenceHint')} /></label>
          <label>{t('common.note')}<input value={f.note} maxLength={300} onChange={(e) => setF({ ...f, note: e.target.value })} /></label>
        </div>
        <p className="muted small">{t('stl.whatHappens')}</p>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="submit" className="primary" disabled={busy || !ok || fee === null || fee < 0n || !f.bankId}>{t('stl.save')}</button></div>
      </form>
    </Sheet>
  );
}

function UndoSheet({ item, onClose, onDone }: { item: Item; onClose: () => void; onDone: () => void }) {
  const { t } = useT(); const { busy, problem, run } = useAction(); const [reason, setReason] = useState('');
  const undo = async () => { if (await run(() => api('POST', `/v1/card-settlements/${item.id}/undo`, { reason: reason.trim() }))) onDone(); };
  return (
    <Sheet title={t('stl.undoTitle', { n: item.number })} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (reason.trim().length >= 3) void undo(); }}>
        <p>{t('stl.undoHelp', { a: money(item.received), b: item.bank.label })}</p>
        <label>{t('common.reason')}<input value={reason} autoFocus maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
        <ErrorLine code={problem?.code} detail={problem?.detail} />
        <div className="actions"><button type="submit" className="danger" disabled={busy || reason.trim().length < 3}>{t('stl.undo')}</button></div>
      </form>
    </Sheet>
  );
}

function DetailSheet({ item, onClose }: { item: Item; onClose: () => void }) {
  const { t } = useT(); const { problem, run } = useAction(); const [d, setD] = useState<Detail | null>(null);
  useEffect(() => { void run(() => api<Detail>('GET', `/v1/card-settlements/${item.id}`)).then((x) => x && setD(x)); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [item.id]);
  return (
    <Sheet title={`${item.number} · ${item.from.name} → ${item.bank.label}`} onClose={onClose} wide>
      <p className="muted"><span dir="ltr">{item.date}</span>{item.by ? ` · ${item.by}` : ''}{item.note ? ` · ${item.note}` : ''}</p>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      {!d ? <Spinner /> : (<>
        <div className="tablewrap"><table className="nighttable small">
          <thead><tr><th scope="col">{t('bk.branch')}</th><th scope="col" className="num">{t('stl.taken')}</th><th scope="col" className="num">{t('stl.fee')}</th><th scope="col" className="num">{t('stl.received')}</th></tr></thead>
          <tbody>{d.branches.map((b) => <tr key={b.id ?? 'ho'}><th scope="row">{b.name ?? t('bk.headOffice')}</th><td className="num" dir="ltr">{money(b.gross)}</td><td className="num" dir="ltr">{money(b.fee)}</td><td className="num" dir="ltr">{money(b.received)}</td></tr>)}</tbody>
        </table></div>
        <div className="tablewrap"><table className="nighttable small">
          <thead><tr><th scope="col">{t('bk.date')}</th><th scope="col">{t('bk.no')}</th><th scope="col">{t('bk.party')}</th><th scope="col">{t('bk.branch')}</th><th scope="col">{t('bk.details')}</th><th scope="col" className="num">{t('stl.amount')}</th></tr></thead>
          <tbody>{d.lines.map((l) => <tr key={l.key}><td dir="ltr">{l.date}</td><td dir="ltr">{l.receiptNo ?? ''}</td><td><bdi>{l.party ?? '—'}</bdi></td><td>{l.branch?.name ?? t('bk.headOffice')}</td><td>{[t(`bk.what.${l.what}` as Key), l.doc].filter(Boolean).join(' · ')}</td><td className="num" dir="ltr">{money(l.amount)}</td></tr>)}</tbody>
        </table></div>
      </>)}
    </Sheet>
  );
}
