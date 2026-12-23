import { describe, expect, it } from 'vitest';
import { bookingLink } from './booking-link.js';
import { inboxTarget } from '../pages/Inbox.js';

describe('links to one room of a booking', () => {
  it('names the room when there is one, on the page and in check-in and check-out', () => {
    expect(bookingLink('r1')).toBe('/reservations/r1');
    expect(bookingLink('r1', 'l2')).toBe('/reservations/r1?line=l2');
    expect(bookingLink('r1', 'l2', '/check-out')).toBe('/reservations/r1/check-out?line=l2');
  });
  it('an inbox item about one room opens that room', () => {
    const item = (kind: string, lineId?: string) => ({ id: `${kind}:x`, kind, level: 'ACTION' as const, at: null, reservationId: 'r1', ...(lineId ? { lineId } : {}) });
    expect(inboxTarget(item('OVERDUE_DEPARTURE', 'l2'))).toBe('/reservations/r1/check-out?line=l2');
    expect(inboxTarget(item('NO_ROOM', 'l3'))).toBe('/reservations/r1?line=l3');
    expect(inboxTarget(item('BALANCE_DUE'))).toBe('/reservations/r1/check-out');
    expect(inboxTarget(item('REFUND_TO_PAY'))).toBe('/reservations/r1?tab=bill');
    for (const k of ['ONLINE_PAYMENT_REVIEW', 'DEPOSIT_TO_SEND', 'DEPOSIT_TO_REMIND']) expect(inboxTarget(item(k))).toBe('/reservations/r1?tab=bill');
  });
});
