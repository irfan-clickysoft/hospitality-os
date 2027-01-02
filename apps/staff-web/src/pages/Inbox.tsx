import { useT } from '../i18n/index.js';
import type { Key } from '../i18n/en.js';
import { api } from '../api/client.js';
import { useAction } from '../lib/action.js';
import { money } from '../lib/format.js';
import { useAuth } from '../state.js';
import { Banner, LevelBadge, type Level } from '../ui/ds.js';
import { Icon } from '../ui/icons.js';
import { Empty, ErrorLine } from '../ui/kit.js';
import { useInbox, type InboxItem } from '../shell/context.js';
import { Link, useRoute, useSetQuery } from '../shell/router.js';
import { LAUNDRY_TARGET, LEAVE_TARGET, LINEN_TARGET, UTILITY_TARGET, payrollTarget, pettyTarget, purchaseTarget, incentiveTarget } from '../lib/petty-link.js';
import { CHANGE_KINDS } from './guest/types.js';
import { bookingLink } from '../lib/booking-link.js';
import { Waiting } from '../ui/Waiting.js';

const TARGET: Record<string, string> = { OVERSOLD: '/reservations?tab=oversold', SALES_FOLLOW_UPS: '/sales?tab=followups', CONTRACTS_TO_RENEW: '/sales?tab=contracts', REFUND_TO_APPROVE: '/finance?tab=refunds', BILL_FIX_TO_APPROVE: '/finance?tab=refunds', REFUND_TO_SEND: '/finance?tab=refunds', NO_SHOW_CANDIDATES: '/reservations?tab=bookings', COMPLIANCE_TASKS: '/tasks?tab=compliance', CHARGE_REVIEWS: '/tasks?tab=compliance', PAYMENT_TO_VERIFY: '/reservations?tab=cashier', RATE_TO_APPROVE: '/admin?tab=seasons', CALLBACK_REQUEST: '/reservations?tab=callbacks', ROOM_CLOSING: '/housekeeping', ROOM_REOPENING: '/housekeeping', RATE_APPROVED: '/admin?tab=seasons', RATE_REJECTED: '/admin?tab=seasons', QUOTATION_ACCEPTED: '/reservations?tab=quotes', QUOTATION_DECLINED: '/reservations?tab=quotes', WORK_ORDER_MINE: '/tasks?tab=maintenance', WORK_ORDER_URGENT: '/tasks?tab=maintenance', AUDIT_STOPPED: '/reports?tab=nightaudit', AUDIT_MISSED: '/reports?tab=nightaudit', AUDIT_DUE: '/reports?tab=nightaudit', AUDIT_WAITING: '/reports?tab=nightaudit', DRAWER_BEFORE_AUDIT: '/reservations?tab=cashier', INCOME_AUDIT_DUE: '/reports?tab=incomeaudit', ROOM_SERVICE_ORDER: '/tasks?tab=kitchen', FOOD_TO_APPROVE: '/tasks?tab=kitchen' };
/** A guest's change to their own booking is answered where its price is shown, not on the booking. */
const CHANGES = new Set(CHANGE_KINDS.map((k) => `GUEST_REQUEST_${k}`));
export const inboxTarget = (i: InboxItem): string => (i.kind.startsWith('PETTY_') ? pettyTarget(i) : i.kind.startsWith('PAYROLL_') ? payrollTarget(i) : i.kind === 'LEAVE_TO_APPROVE' ? LEAVE_TARGET : i.kind === 'LINEN_BATCH_LATE' ? LINEN_TARGET : i.kind.startsWith('LAUNDRY_') ? LAUNDRY_TARGET : i.kind.startsWith('UTILITY_') ? UTILITY_TARGET : i.kind.startsWith('PURCHASE_') ? purchaseTarget(i) : i.kind.startsWith('INCENTIVE_') ? incentiveTarget(i) : CHANGES.has(i.kind) ? `/reservations?tab=requests&id=${i.id.split(':')[1]}` : i.kind === 'PAYMENT_TO_VERIFY' ? '/reservations?tab=cashier' : i.kind.startsWith('GUEST_PROBLEM') || i.kind === 'CASE_WORK_DONE' ? `/tasks?tab=cases&id=${i.id.split(':')[1]}` : i.kind.startsWith('FEEDBACK_') ? `/feedback?id=${i.id.split(':')[1]}${i.kind === 'FEEDBACK_NEW' ? '&tab=queue' : ''}` : i.reservationId ? (i.kind === 'REFUND_TO_PAY' || i.kind === 'REFUND_TURNED_DOWN' || i.kind === 'BILL_FIX_TURNED_DOWN' || i.kind === 'ONLINE_PAYMENT_REVIEW' || i.kind.startsWith('DEPOSIT_TO_') ? `/reservations/${i.reservationId}?tab=bill` : bookingLink(i.reservationId, i.lineId, i.kind === 'BALANCE_DUE' || i.kind === 'OVERDUE_DEPARTURE' ? '/check-out' : '')) : TARGET[i.kind] ?? '/today');

/** The shared inbox: everything that is waiting on someone, drawn from the records themselves, so an item disappears the moment its cause is fixed. */
export function Inbox() {
  const { t } = useT(); const { property } = useAuth(); const { busy, problem, run } = useAction();
  const inbox = useInbox(); const route = useRoute(); const setQuery = useSetQuery();
  const filter = (['BLOCKER', 'ACTION', 'INFO'] as const).find((l) => l === route.query.get('level')) ?? null;
  const d = inbox.data;
  const shown = (d?.items ?? []).filter((i) => !filter || i.level === filter);
  // a rejected payment that needs nothing more (it was entered twice, or it is settled): whoever is told of it may say so
  const clear = async (i: InboxItem) => { if (await run(() => api('POST', `/v1/properties/${property!.id}/payments/${i.id.split(':')[1]}/rejection/clear`))) inbox.reload(); };
  // a new web booking: someone at the desk has looked at it, so it leaves the inbox (docs/booking-page.md, step 6)
  const seen = async (i: InboxItem) => { if (await run(async () => { await api('POST', `/v1/properties/${property!.id}/booking-page/web-bookings/${i.id.split(':')[1]}/seen`); return true; })) inbox.reload(); };
  const count = (l: Level) => (d?.items ?? []).filter((i) => i.level === l).length;
  return (
    <section aria-labelledby="h-inbox">
      <div className="page-head"><h1 id="h-inbox">{t('nav.inbox')}</h1><button onClick={inbox.reload}>{t('common.refresh')}</button></div>
      {inbox.offline && <Banner level="ACTION" title={t('state.staleTitle')}>{t('state.staleText')}</Banner>}
      {!d ? <Waiting on={inbox} rows={4} /> : (<>
        <div className="chips" role="group" aria-label={t('inbox.filter')}>
          <button className={`chip${!filter ? ' on' : ''}`} aria-pressed={!filter} onClick={() => setQuery({ level: null })}>{t('inbox.all', { n: d.summary.total })}</button>
          {(['BLOCKER', 'ACTION', 'INFO'] as const).map((l) => <button key={l} className={`chip${filter === l ? ' on' : ''}`} aria-pressed={filter === l} onClick={() => setQuery({ level: l })}>{t(`lvl.${l}` as Key)} · {count(l)}</button>)}
        </div>
        {shown.length === 0 ? <Empty text={t('inbox.clear')} /> : (
          <ul className="plain queue" aria-label={t('nav.inbox')}>{shown.map((i) => (
            <li key={i.id} className="rowwrap">
              <Link to={inboxTarget(i)} className="qrow">
                <span className="q-main"><strong>{t(`ib.${i.kind}` as Key, { guest: i.guest ?? '', room: i.roomNumber ?? '', n: i.count ?? 0, title: i.title ?? '' })}</strong>
                  <span className="muted small">{[i.guest, i.roomNumber ? `${t('d.room')} ${i.roomNumber}` : '', i.amount ? money(i.amount) : ''].filter(Boolean).join(' · ')}</span></span>
                <span className="q-badges"><LevelBadge level={i.level}>{t(`lvl.${i.level}` as Key)}</LevelBadge></span>
                <span className="q-next"><Icon name="chevron" size={18} /></span>
              </Link>
              {i.kind === 'PAYMENT_REJECTED' && <button disabled={busy} onClick={() => void clear(i)}>{t('rj.clear')}</button>}
              {i.kind.startsWith('WEB_BOOKING') && <button disabled={busy} onClick={() => void seen(i)}>{t('ib.seen')}</button>}
            </li>))}</ul>)}
        <ErrorLine code={problem?.code} detail={problem?.detail} />
      </>)}
    </section>
  );
}
