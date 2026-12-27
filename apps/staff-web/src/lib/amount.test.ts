import { describe, expect, it } from 'vitest';
import { lineTotal, readAmount, readQuantity } from './amount.js';

describe('amounts as they are typed', () => {
  it('reads commas, spaces and Urdu digits', () => {
    expect(readAmount('5,000')).toBe('5000');
    expect(readAmount(' 2500.50 ')).toBe('2500.50');
    expect(readAmount('1,25,000')).toBe('125000');
    expect(readAmount('۵۰۰')).toBe('500');
    expect(readAmount('٥٠٠')).toBe('500');
  });
  it('takes nothing that is not an amount above zero', () => {
    for (const x of ['', '0', '0.00', '-5', '5.005', 'abc', '5k', '1e3', '1.2.3']) expect(readAmount(x), x).toBeNull();
  });
  it('never turns a quantity it cannot read into one', () => {
    expect(readQuantity('2')).toBe(2); expect(readQuantity('1.5')).toBe(1.5); expect(readQuantity('۳')).toBe(3);
    for (const x of ['', '0', 'two', '2x', '-1', '1,5', '1.2345']) expect(readQuantity(x), x).toBeNull();
  });
  it('adds up as the server does', () => {
    expect(lineTotal('250', 2)).toBe('500.00');
    expect(lineTotal('99.99', 1.5)).toBe('149.99');
    expect(lineTotal('0.01', 0.5)).toBe('0.01');
    expect(lineTotal('999999999.99', 1)).toBe('999999999.99');
  });
});
