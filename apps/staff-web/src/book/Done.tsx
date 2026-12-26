import { useId } from 'react';
import { GIcon } from '../pages/guest/icons.js';
import type { Booked, BranchPage, CallUs } from './api.js';
import { guestPageHref, nightsBetween } from './flow.js';
import { useWords } from './locale.js';
import { CallButtons } from './Search.js';
import { Amount, Copy, Note, rich, StepHeading, useDates } from './ui.js';

/** Booked: the number to keep, the stay, how to pay the advance (the account in full, with the number to quote), and the guest's own page. */
export function BookedView({ booked }: { booked: Booked }) {
  const { t } = useWords(); const d = useDates(); const id = useId(); const a = booked.advance; const cur = booked.currency; const waiting = booked.status === 'AWAITING_TRANSFER';
  const first = booked.rooms[0];
  return (
    <section className="bp-card bp-done" aria-labelledby={`${id}-h`}>
      <p className={`bp-status ${waiting ? 'warn' : 'ok'}`}><GIcon name={waiting ? 'hourglass' : 'tick'} size={22} /></p>
      <StepHeading id={`${id}-h`}>{t(waiting ? 'waiting' : 'booked')}</StepHeading>
      <div className="bp-number"><small>{t('number')}</small><strong dir="ltr">{booked.confirmationNo}</strong><Copy text={booked.confirmationNo} label={t('number')} /></div>
      <p className="bp-muted">{t('keep')}</p>
      {first && <p className="bp-stay-dates"><GIcon name="calendar" size={20} /><span><strong>{d.range(first.arrival, first.departure)}</strong>
        <small>{t(nightsBetween(first.arrival, first.departure) === 1 ? 'nights1' : 'nightsN', { n: nightsBetween(first.arrival, first.departure) })}</small></span></p>}
      <ul className="bp-lines">{booked.rooms.map((r, k) => <li key={k}><GIcon name="bed" size={20} /><span><strong>{r.roomType}</strong><small>{t(r.adults + r.children === 1 ? 'guests1' : 'guestsN', { n: r.adults + r.children })}</small></span></li>)}</ul>
      {a && (
        <div className="bp-advance">
          <h3>{t('payNow')}</h3>
          <p>{a.payBy ? rich(t('payBy', { when: d.when(a.payBy) }), { amount: <Amount a={a.amount} cur={cur} /> }) : rich(t('payByNoDate'), { amount: <Amount a={a.amount} cur={cur} /> })}</p>
          {a.confirmsBooking && <Note tone="warn" icon="hourglass">{t('confirmsWhenPaid')}</Note>}
          {a.transferTo ? <>
            <h3>{t('transferTo')}</h3>
            <dl className="bp-account">
              <div><dt>{t('bank')}</dt><dd>{a.transferTo.bank}{a.transferTo.branch && <small>{t('bankBranch')}: {a.transferTo.branch}</small>}</dd></div>
              <div><dt>{t('accountTitle')}</dt><dd>{a.transferTo.title}</dd></div>
              {a.transferTo.accountNumber && <div><dt>{t('accountNumber')}</dt><dd><bdi dir="ltr" className="bp-mono">{a.transferTo.accountNumber}</bdi><Copy text={a.transferTo.accountNumber.replace(/\s/g, '')} label={t('accountNumber')} /></dd></div>}
              {a.transferTo.iban && <div><dt>{t('iban')}</dt><dd><bdi dir="ltr" className="bp-mono">{a.transferTo.iban.replace(/(.{4})/g, '$1 ').trim()}</bdi><Copy text={a.transferTo.iban} label={t('iban')} /></dd></div>}
              <div><dt>{t('reference')}</dt><dd><bdi dir="ltr" className="bp-mono">{a.transferTo.reference}</bdi><Copy text={a.transferTo.reference} label={t('reference')} /></dd></div>
            </dl>
            <p className="bp-muted">{t('putReference', { no: booked.confirmationNo })}</p>
          </> : <p className="bp-muted">{t('noAccount')}</p>}
        </div>)}
      {booked.guestPage && <a className="bp-primary bp-big bp-go" href={guestPageHref(booked.guestPage)}><span><strong>{t('openPage')}</strong><small>{t('openPageHint')}</small></span><GIcon name="right" size={22} /></a>}
    </section>
  );
}

/** The page could not book this by itself (B-10): the same words whatever the reason, the call-back on its way, and the hotel's number. */
export function CallUsView({ page, call }: { page: BranchPage; call: CallUs }) {
  const { t } = useWords(); const id = useId();
  return (
    <section className="bp-card bp-done" aria-labelledby={`${id}-h`}>
      <p className="bp-status"><GIcon name="call" size={22} /></p>
      <StepHeading id={`${id}-h`}>{t('callTitle')}</StepHeading>
      <p>{call.phoneEnding ? t('callText', { digits: call.phoneEnding }) : t('callTextNoNumber')}</p>
      {call.reference && <p className="bp-muted">{t('callRef', { ref: call.reference })}</p>}
      <p>{t('callAlso')}</p>
      <CallButtons page={page} />
    </section>
  );
}

/** The hold ran out: the room is back on sale. One press searches again with the same dates and guests. */
export function EndedView({ onAgain }: { onAgain: () => void }) {
  const { t } = useWords(); const id = useId();
  return (
    <section className="bp-card bp-done" aria-labelledby={`${id}-h`}>
      <p className="bp-status warn"><GIcon name="hourglass" size={22} /></p>
      <StepHeading id={`${id}-h`}>{t('ended')}</StepHeading>
      <button type="button" className="bp-primary" onClick={onAgain}>{t('searchAgain')}</button>
    </section>
  );
}
