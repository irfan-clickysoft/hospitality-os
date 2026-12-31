import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import { useAction } from '../lib/action.js';
import { readAmount } from '../lib/amount.js';
import { money, shortDate } from '../lib/format.js';
import { useStepUp } from '../lib/stepup.js';
import { useAuth } from '../state.js';
import { Badge, ErrorLine, Sheet } from '../ui/kit.js';
import type { BillCorrection, FolioView, Posting } from './types.js';

const MONEY_IN = ['PAYMENT', 'DEPOSIT_RECEIVED', 'REFUND', 'REVERSAL', 'TAX'];

/** Fees decided in their own place, by someone allowed to waive them: a cancellation or no-show fee on the booking, an early or late fee at check-in or check-out, damage on its case. */
const OWN_WAY = ['PENALTY', 'TIMING_FEE', 'DAMAGE'];
const originOf = (p: Posting) => p.origin ?? p.sourceType;

/**
 * The lines of a bill that can be put right here. Payments are cancelled or refunded, fees decided in their own place are not asked about here
 * (only someone who corrects bills may take one off here), tax goes with its charge, and an amount moved to or from the group's bill is moved back there.
 */
export const correctable = (f: FolioView | null | undefined, direct: boolean): Posting[] => (f?.folio?.status !== 'OPEN' ? []
  : f.postings.filter((p) => !p.reversed && !MONEY_IN.includes(p.type) && (!p.parentId || p.type === 'DISCOUNT') && (direct || !OWN_WAY.includes(originOf(p))) && p.sourceType !== 'GROUP_TRANSFER' && p.sourceType !== 'BRANCH_MOVE'));
export const isOpenCorrection = (c: BillCorrection) => c.status === 'REQUESTED';

/**
 * A wrong line on the bill: another amount in its place, or off the bill altogether. Whoever may correct bills does it here at once;
 * the desk sends it to a manager or finance, and the bill changes when they approve.
 */
export function CorrectLineSheet({ f, posting, lines, onDone, onClose }: { f: FolioView; posting?: Posting; /** what may be picked, when it was not opened from a line */ lines?: Posting[]; onDone: () => void; onClose: () => void }) {
  const { t, locale } = useT(); const { property, can } = useAuth(); const withStepUp = useStepUp();
  const direct = can('folio.adjust');
  const waiting = new Set((f.corrections ?? []).filter(isOpenCorrection).map((c) => c.line.id));
  const choices = posting ? [] : (lines ?? correctable(f, direct)).filter((p) => direct || !waiting.has(p.id));
  const [id, setId] = useState(posting?.id ?? (choices.length === 1 ? choices[0]!.id : ''));
  const p = posting ?? choices.find((x) => x.id === id);
  const typed = p?.type === 'CHARGE' && originOf(p) === 'MANUAL';                                        // only a charge that staff typed in (wherever it was moved since) can have another amount; the rest can only come off
  const [how, setHow] = useState<'amount' | 'off'>('amount'); const [amount, setAmount] = useState(''); const [reason, setReason] = useState('');
  const { busy, problem, run } = useAction();
  const right = typed && how === 'amount' ? readAmount(amount) : null;
  const same = !!right && !!p && Math.round(Number(right) * 100) === Math.round(Number(p.amount.amount) * 100);
  const more = !!right && !!p && Math.round(Number(right) * 100) > Math.round(Number(p.amount.amount) * 100);     // a correction only lowers a charge: more is a new charge for the difference
  const ready = !!p && reason.trim().length >= 3 && (!typed || how === 'off' || (!!right && !same && !more));
  const discounted = !!p && f.postings.some((x) => x.parentId === p.id && x.type === 'DISCOUNT' && !x.reversed);
  const go = async () => {
    const body = { reason: reason.trim(), ...(right ? { rightAmount: right } : {}) };
    const base = `/v1/properties/${property!.id}/folios/${f.folio!.id}/postings/${p!.id}`;
    if (await run(() => (direct ? withStepUp(() => api('POST', `${base}/reverse`, body)) : api('POST', `${base}/corrections`, body)))) { onDone(); onClose(); }
  };
  const name = (x: Posting) => x.description ?? x.txnCode;
  return (
    <Sheet title={t(direct ? 'bc.fixTitle' : 'bc.askTitle')} onClose={onClose}>
      <p className="muted small">{t(direct ? 'bc.fixHelp' : 'bc.askHelp')}</p>
      {posting
        ? <div className="card inner row between"><span>{shortDate(posting.businessDate, locale)} · {name(posting)}</span><strong dir="ltr">{money(posting.amount)}</strong></div>
        : <label>{t('bc.which')}<select value={id} onChange={(e) => { setId(e.target.value); setAmount(''); }}>
            <option value="">{t('bc.pick')}</option>
            {choices.map((x) => <option key={x.id} value={x.id}>{shortDate(x.businessDate, locale)} · {name(x)} · {money(x.amount)}</option>)}</select></label>}
      {typed && <fieldset className="stack bc-how"><legend>{t('bc.whatWrong')}</legend>
        <label className="check"><input type="radio" name="bc-how" checked={how === 'amount'} onChange={() => setHow('amount')} /> {t('bc.wrongAmount')}</label>
        <label className="check"><input type="radio" name="bc-how" checked={how === 'off'} onChange={() => setHow('off')} /> {t('bc.takeOff')}</label>
      </fieldset>}
      {typed && how === 'amount' && <>
        <label>{t('bc.rightAmount')}<input inputMode="decimal" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus={!!posting} /></label>
        {same ? <p className="error small" role="alert">{t('err.SAME_AMOUNT')}</p> : more ? <p className="error small" role="alert">{t('err.RAISE_NOT_ALLOWED')}</p> : amount.trim() && !right ? <p className="error small" role="alert">{t('chg.badAmount')}</p> : null}
      </>}
      {p && !typed && <p className="small">{t(p.type === 'DISCOUNT' ? 'bc.offDiscount' : 'bc.offOnly')}</p>}
      {discounted && <p className="small">{t('bc.discountToo')}</p>}
      <label>{t('bc.reason')}<input value={reason} maxLength={300} onChange={(e) => setReason(e.target.value)} /></label>
      <ErrorLine code={problem?.code} detail={problem?.detail} />
      <div className="actions"><button className="primary" disabled={busy || !ready} onClick={() => void go()}>{t(!direct ? 'bc.send' : typed && how === 'amount' ? 'bc.fixGo' : 'bc.offGo')}</button><button onClick={onClose}>{t('common.cancel')}</button></div>
    </Sheet>
  );
}

/** What is wrong and what it should be: "PKR 5,000 → PKR 500", or "PKR 5,000 → off the bill". */
function Change({ c }: { c: BillCorrection }) {
  const { t } = useT();
  return <span className="bc-change"><s dir="ltr">{money(c.line.amount)}</s> <span aria-hidden="true" className="bc-to">→</span> <strong>{c.right ? <span dir="ltr">{money(c.right)}</span> : t('bc.off')}</strong></span>;
}

/** The corrections asked for on a bill, or in every branch this person covers: where each stands, and what may be done about it here. */
export function CorrectionList({ items, onChanged, everywhere }: { items: BillCorrection[]; onChanged: () => void; /** on the finance page: say the guest, the room and the branch too */ everywhere?: boolean }) {
  return <ul className="plain stack">{items.map((c) => <Row key={c.id} c={c} onChanged={onChanged} everywhere={everywhere} />)}</ul>;
}

function Row({ c, onChanged, everywhere }: { c: BillCorrection; onChanged: () => void; everywhere?: boolean }) {
  const { t, locale } = useT(); const { can } = useAuth(); const withStepUp = useStepUp();
  const { busy, problem, run } = useAction();
  const [mode, setMode] = useState<'' | 'reject' | 'withdraw'>(''); const [note, setNote] = useState('');
  const act = async (path: string, body: unknown = {}) => { if (await run(() => withStepUp(() => api('POST', `/v1/bill-corrections/${c.id}/${path}`, body)))) { setMode(''); onChanged(); } };
  const open = isOpenCorrection(c); const decide = open && !c.mine && can('refund.approve');
  return (
    <li className={everywhere ? 'card stack rq-card' : 'card inner small stack rq-row'}>
      <div className="row between"><span><strong dir="ltr">{c.no}</strong> · {c.line.description}{everywhere ? ` · ${c.branch.name}` : ''}</span><Change c={c} /></div>
      {everywhere && <span>{[c.guest, c.confirmationNo ?? c.folioNo, c.rooms ? t('bc.room', { n: c.rooms }) : null].filter(Boolean).join(' · ')}</span>}
      <div className="row between"><Badge tone={c.status === 'DONE' ? 'clean' : open ? 'warn' : 'neutral'}>{t(`bc.s.${c.status}`)}</Badge><span className="muted small">{t('rq.askedBy', { n: c.requestedBy ?? '—', date: shortDate(c.requestedAt.slice(0, 10), locale) })}</span></div>
      <span className="rq-reason">“{c.reason}”</span>
      {everywhere && <span className="muted small">{t('bc.addedBy', { n: c.line.addedBy ?? '—', date: shortDate(c.line.date, locale) })}</span>}
      {c.status === 'REJECTED' && <p className="warnbox small" role="note">{t('rq.turnedDown', { n: c.decidedBy ?? '—', note: c.decisionNote ?? '' })}</p>}
      {c.status === 'DONE' && c.decidedBy && <span className="muted small">{t('bc.doneBy', { n: c.decidedBy })}</span>}
      {open && !c.billOpen && <p className="warnbox small" role="note">{t('bc.billClosed')}</p>}
      {open && !decide && <span className="muted small">{t('bc.waiting')}</span>}
      {decide && mode === '' && <div className="row"><button className="primary" disabled={busy || !c.billOpen} onClick={() => void act('approve')}>{t('bc.approve')}</button><button disabled={busy} onClick={() => setMode('reject')}>{t('rq.turnDown')}</button></div>}
      {decide && mode === 'reject' && <div className="row">
        <input className="tv-note" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('tv.why')} aria-label={t('tv.why')} />
        <button className="danger" disabled={busy || note.trim().length < 3} onClick={() => void act('reject', { note: note.trim() })}>{t('rq.turnDownNow')}</button>
        <button disabled={busy} onClick={() => setMode('')}>{t('common.cancel')}</button></div>}
      {open && c.mine && <div className="row">{mode !== 'withdraw' ? <button className="link" disabled={busy} onClick={() => setMode('withdraw')}>{t('rq.withdraw')}</button>
        : <><button className="danger" disabled={busy} onClick={() => void act('withdraw')}>{t('rq.withdrawNow')}</button><button disabled={busy} onClick={() => setMode('')}>{t('common.cancel')}</button></>}</div>}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </li>
  );
}
