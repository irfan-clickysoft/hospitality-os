import { useState } from 'react';
import { api } from '../api/client.js';
import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { useAction } from '../lib/action.js';
import { money, shortDate } from '../lib/format.js';
import { StepUpSlot, useStepUp } from '../lib/stepup.js';
import { useLive } from '../state.js';
import { AccountPicker } from '../desk/AccountPicker.js';
import { CancelEffect } from '../desk/CancelEffect.js';
import { statusText } from '../desk/RefundRequests.js';
import { CorrectionList } from '../desk/BillCorrections.js';
import type { BillCorrection, RefundRequest } from '../desk/types.js';
import { Badge, Chip, ErrorLine } from '../ui/kit.js';
import { Waiting } from '../ui/Waiting.js';

/**
 * Finance → Refunds: every refund and void the desks have asked for, in the branches this person covers.
 * Approving a void makes it at once; an approved cash refund is paid out at the desk; an approved transfer is sent by finance and recorded here with its reference.
 */
export function Refunds() {
  const { t } = useT();
  const [view, setView] = useState<'open' | 'closed'>('open');
  const live = useLive<{ items: RefundRequest[] }>(`/v1/refund-requests?status=${view}`, 30_000);
  const items = live.data?.items;
  // wrong lines the desks asked to have corrected: the same people answer them
  const fixes = useLive<{ items: BillCorrection[] }>(`/v1/bill-corrections?status=${view}`, 30_000);
  const groups = view === 'open' && items ? [
    { id: 'approve', title: t('rq.g.approve'), items: items.filter((q) => q.status === 'REQUESTED') },
    { id: 'send', title: t('rq.g.send'), items: items.filter((q) => q.status === 'APPROVED' && q.method !== 'CASH') },
    { id: 'desk', title: t('rq.g.desk'), items: items.filter((q) => q.status === 'APPROVED' && q.method === 'CASH') },
  ].filter((g) => g.items.length > 0) : [];
  return (
    <section className="stack">
      <h2>{t('rq.title')}</h2>
      <p className="muted">{t('rq.help')}</p>
      <div className="chips" role="group" aria-label={t('rq.title')}>
        <Chip active={view === 'open'} onClick={() => setView('open')}>{t('rq.open')}</Chip>
        <Chip active={view === 'closed'} onClick={() => setView('closed')}>{t('rq.history')}</Chip>
      </div>
      {fixes.data && fixes.data.items.length > 0 && <section className="stack" aria-labelledby="h-fixes">
        <h3 id="h-fixes">{t(view === 'open' ? 'bc.toApprove' : 'bc.history')} ({fixes.data.items.length})</h3>
        <CorrectionList everywhere items={fixes.data.items} onChanged={fixes.reload} />
        {items && items.length > 0 && view === 'closed' && <h3>{t('rq.historyTitle')}</h3>}
      </section>}
      {!items ? <Waiting on={live} />
        : items.length === 0 ? (fixes.data?.items.length ? null : <p className="okbox">{view === 'open' ? t('rq.none') : t('rq.noHistory')}</p>)
        : view === 'open' ? groups.map((g) => (
          <section key={g.id} className="stack" aria-labelledby={`rq-${g.id}`}>
            <h3 id={`rq-${g.id}`}>{g.title} ({g.items.length})</h3>
            <ul className="plain stack">{g.items.map((q) => <Card key={q.id} q={q} onDone={live.reload} />)}</ul>
          </section>))
        : <ul className="plain stack">{items.map((q) => <Card key={q.id} q={q} onDone={live.reload} />)}</ul>}
      <StepUpSlot />
    </section>
  );
}

function Card({ q, onDone }: { q: RefundRequest; onDone: () => void }) {
  const { t, locale } = useT(); const withStepUp = useStepUp();
  const { busy, problem, run } = useAction();
  const [mode, setMode] = useState<'' | 'reject' | 'sent'>(''); const [note, setNote] = useState(''); const [ref, setRef] = useState(''); const [account, setAccount] = useState('');
  const act = async (path: string, body: unknown) => { if (await run(() => withStepUp(() => api('POST', `/v1/refund-requests/${q.id}/${path}`, body)))) { setMode(''); onDone(); } };
  const open = q.status === 'REQUESTED' || q.status === 'APPROVED';
  return (
    <li className="card stack rq-card">
      <div className="row between">
        <span><strong dir="ltr">{q.no}</strong> · {t(q.kind === 'VOID' ? 'rq.void' : 'rq.refund')} · {q.branch.name}</span>
        <strong className="big" dir="ltr">{money(q.amount)}</strong>
      </div>
      <span>{[q.guest, q.confirmationNo ?? q.folioNo].filter(Boolean).join(' · ')}</span>
      <span className="muted small">{t('rq.fromPaymentOn', { amount: money(q.payment.amount), method: t(`pay.m.${q.payment.method}` as Key), date: shortDate(q.payment.date, locale) })}{q.payment.receiptNo ? <> · <span dir="ltr">{q.payment.receiptNo}</span></> : null}</span>
      {q.kind === 'REFUND' && q.method && <span className="small">{t('rq.how')}: <strong>{t(`pay.m.${q.method}` as Key)}</strong>{q.counterparty ? <> · {t('rq.to', { n: q.counterparty })}</> : null}</span>}
      <span className="small rq-reason">“{q.reason}”</span>
      <span className="muted small">{t('rq.askedBy', { n: q.requestedBy ?? '—', date: shortDate(q.requestedAt.slice(0, 10), locale) })}{q.decidedBy && q.status !== 'CANCELLED' ? ` · ${q.status === 'REJECTED' ? t('rq.turnedDownBy', { n: q.decidedBy }) : t('rq.approvedBy', { n: q.decidedBy })}` : ''}</span>
      {q.decisionNote && q.status !== 'REQUESTED' && <span className="small">{q.decisionNote}</span>}
      {!open && <div className="row"><Badge tone={q.status === 'DONE' ? 'clean' : 'neutral'}>{statusText(q, t)}</Badge>{q.doneBy && <span className="muted small">{t('rq.doneBy', { n: q.doneBy })}</span>}{(q.reference || q.refundReceiptNo) && <span className="muted small" dir="ltr">{[q.refundReceiptNo, q.reference].filter(Boolean).join(' · ')}</span>}</div>}

      {q.status === 'REQUESTED' && q.cancel && <CancelEffect c={q.cancel} />}
      {open && (q.mine ? <p className="muted small">{t('rq.yours')}</p> : (
        <div className="stack">
          {q.status === 'APPROVED' && q.method === 'CASH' && <p className="muted small">{t('rq.deskPays')}</p>}
          {mode === '' && <div className="row">
            {q.status === 'REQUESTED' && <button className="primary" disabled={busy || q.cancel?.can === false} onClick={() => void act('approve', {})}>{q.kind === 'VOID' ? t('rq.approveVoid') : t('rq.approve')}</button>}
            {q.status === 'APPROVED' && q.method !== 'CASH' && <button className="primary" disabled={busy} onClick={() => setMode('sent')}>{t('rq.markSent')}</button>}
            <button disabled={busy} onClick={() => setMode('reject')}>{t('rq.turnDown')}</button>
          </div>}
          {mode === 'reject' && <div className="row">
            <input className="tv-note" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('tv.why')} aria-label={t('tv.why')} />
            <button className="danger" disabled={busy || note.trim().length < 3} onClick={() => void act('reject', { note: note.trim() })}>{t('rq.turnDownNow')}</button>
            <button disabled={busy} onClick={() => setMode('')}>{t('common.cancel')}</button>
          </div>}
          {mode === 'sent' && q.method && <div className="stack">
            <p className="small">{t('rq.sendTo', { amount: money(q.amount), n: q.counterparty ?? '—' })}</p>
            <AccountPicker method={q.method} value={account} onChange={setAccount} />
            <label>{t('rq.reference')}<input autoFocus value={ref} onChange={(e) => setRef(e.target.value)} dir="ltr" /></label>
            <div className="row">
              <button className="primary" disabled={busy || ref.trim().length < 3} onClick={() => void act('sent', { reference: ref.trim(), ...(account ? { paymentAccountId: account } : {}) })}>{t('rq.sentNow')}</button>
              <button disabled={busy} onClick={() => setMode('')}>{t('common.cancel')}</button>
            </div>
          </div>}
        </div>))}
      <ErrorLine code={problem?.code} detail={problem?.detail} />
    </li>
  );
}
