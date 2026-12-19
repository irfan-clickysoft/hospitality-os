import { describe, expect, it } from 'vitest';
import { sameAmount, sameDesk } from './cash.js';

describe('cashier drawer helpers', () => {
  it('compares a typed amount with what the last drawer left, to the paisa', () => {
    expect(sameAmount('15938', { amount: '15938.00' })).toBe(true);
    expect(sameAmount('15,938', { amount: '15938.00' })).toBe(true);
    expect(sameAmount('', { amount: '0.00' })).toBe(true);
    expect(sameAmount('0', { amount: '15938.00' })).toBe(false);
    expect(sameAmount('15938.5', { amount: '15938.00' })).toBe(false);
    expect(sameAmount('abc', { amount: '0.00' })).toBe(false);
  });
  it('treats desk names the same whatever the case or spaces at the ends', () => {
    expect(sameDesk(' Front desk ', 'front DESK')).toBe(true);
    expect(sameDesk('Front desk', 'Night desk')).toBe(false);
  });
});
