import { describe, expect, it } from 'vitest';
import { cancelReading } from './cancel-payment.js';

describe('what the drawer count says about a payment to cancel', () => {
  it('the drawer was short by exactly this payment: the cash was never there', () => expect(cancelReading('-36000.00', '0.00')).toBe('fits'));
  it('the drawer was right with this payment in it: the cash was there', () => expect(cancelReading('0.00', '36000.00')).toBe('doubt'));
  it('the drawer already held too much, and would hold more still', () => expect(cancelReading('100.00', '36100.00')).toBe('doubt'));
  it('closer than before, but not exact: the count proves nothing either way', () => expect(cancelReading('-36500.00', '-500.00')).toBeNull());
  it('as far out on the other side: proves nothing', () => expect(cancelReading('-500.00', '500.00')).toBeNull());
});
