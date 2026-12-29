import { describe, expect, it } from 'vitest';
import { CurrencyMismatchError, Money } from './money.js';

const pkr = (s: string) => Money.parse(s, 'PKR');

describe('Money', () => {
  it('parses and formats exactly', () => {
    expect(pkr('12500.50').minor).toBe(1250050n);
    expect(pkr('0.05').toDecimalString()).toBe('0.05');
    expect(pkr('-3.07').toDecimalString()).toBe('-3.07');
    expect(Money.parse('100', 'JPY').toDecimalString()).toBe('100');
    expect(Money.parse('1.234', 'KWD').minor).toBe(1234n);
    expect(() => pkr('1.234')).toThrow(/decimal places/);
    expect(() => pkr('abc')).toThrow();
  });
  it('has no floating-point drift (0.1 + 0.2)', () => {
    expect(pkr('0.10').add(pkr('0.20')).equals(pkr('0.30'))).toBe(true);
  });
  it('rejects cross-currency arithmetic', () => {
    expect(() => pkr('1').add(Money.parse('1', 'USD'))).toThrow(CurrencyMismatchError);
  });
  it('computes tax in basis points with explicit rounding (illustrative 15% / 8% fixture from the brief)', () => {
    // Model A: 15,000 @ 15% = 2,250
    expect(pkr('15000').percentBp(1500).toDecimalString()).toBe('2250.00');
    // Model B: room 11,000@15% + breakfast 2,000@8% + dinner 1,500@8% + laundry 500@15% = 2,005
    const tax = pkr('11000').percentBp(1500).add(pkr('2000').percentBp(800)).add(pkr('1500').percentBp(800)).add(pkr('500').percentBp(1500));
    expect(tax.toDecimalString()).toBe('2005.00');
  });
  it('rounding modes behave on exact halves', () => {
    const m = Money.ofMinor(5n, 'PKR'); // 0.05 * 1/2 -> 2.5 minor
    expect(m.mulRatio(1n, 2n, 'HALF_UP').minor).toBe(3n);
    expect(m.mulRatio(1n, 2n, 'HALF_EVEN').minor).toBe(2n);
    expect(Money.ofMinor(7n, 'PKR').mulRatio(1n, 2n, 'HALF_EVEN').minor).toBe(4n);
    expect(m.mulRatio(1n, 2n, 'DOWN').minor).toBe(2n);
    expect(m.mulRatio(1n, 2n, 'UP').minor).toBe(3n);
    expect(Money.ofMinor(-5n, 'PKR').mulRatio(1n, 2n, 'HALF_UP').minor).toBe(-3n);
  });
  it('allocate always sums exactly to the original (largest remainder)', () => {
    const parts = pkr('100.00').allocate([1, 1, 1]);
    expect(parts.map((p) => p.toDecimalString())).toEqual(['33.34', '33.33', '33.33']);
    expect(parts.reduce((a, b) => a.add(b), Money.zero('PKR')).toDecimalString()).toBe('100.00');
    // package allocation 15,000 by standalone prices 11000:2000:1500:500
    const split = pkr('15000').allocate([11000, 2000, 1500, 500]);
    expect(split.map((p) => p.toDecimalString())).toEqual(['11000.00', '2000.00', '1500.00', '500.00']);
  });
  it('allocate handles negatives and zero weights', () => {
    const parts = pkr('-10.00').allocate([1, 0, 2]);
    expect(parts.reduce((a, b) => a.add(b), Money.zero('PKR')).toDecimalString()).toBe('-10.00');
    expect(parts[1]!.isZero()).toBe(true);
    expect(() => pkr('1').allocate([0, 0])).toThrow();
  });
  it('allocation property: sum preserved for many random inputs', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
    for (let i = 0; i < 500; i++) {
      const total = Money.ofMinor(BigInt(rnd() % 10_000_000) - 5_000_000n, 'PKR');
      const n = 1 + (rnd() % 7);
      const weights = Array.from({ length: n }, () => rnd() % 1000);
      if (weights.every((w) => w === 0)) continue;
      const sum = total.allocate(weights).reduce((a, b) => a.add(b), Money.zero('PKR'));
      expect(sum.equals(total)).toBe(true);
    }
  });

  it('converts at a stated rate, exactly, rounded half up to the other currency (D6)', () => {
    expect(Money.ofMinor(1_200_000n, 'PKR').atRate('USD', '278.50').toJSON()).toEqual({ amount: '43.09', currency: 'USD' });       // 12,000 / 278.5 = 43.087…
    expect(Money.ofMinor(2_785_000n, 'PKR').atRate('USD', '278.5').toDecimalString()).toBe('100.00');
    expect(Money.ofMinor(1_000_000n, 'PKR').atRate('JPY', '1.873').toDecimalString()).toBe('5339');                                   // 10,000 / 1.873 = 5339.03
    expect(Money.ofMinor(10_000n, 'PKR').atRate('KWD', '905.123456').toDecimalString()).toBe('0.110');                                // 100 / 905.123456 = 0.11048 → 0.110
    expect(Money.ofMinor(150n, 'PKR').atRate('USD', '300').toDecimalString()).toBe('0.01');                                           // 1.50 / 300 = 0.005 → 0.01
    expect(() => Money.ofMinor(100n, 'PKR').atRate('USD', '0')).toThrow(RangeError);
    expect(() => Money.ofMinor(100n, 'PKR').atRate('USD', '1.1234567')).toThrow(RangeError);
    expect(() => Money.ofMinor(100n, 'PKR').atRate('XYZ', '2')).toThrow(RangeError);
    expect(Money.currencies()).toContain('AED');
  });
  it('turns foreign cash into the branch currency at the day\'s rate (D6)', () => {
    expect(Money.parse('100', 'USD').byRate('PKR', '278.50').toDecimalString()).toBe('27850.00');
    expect(Money.parse('0.01', 'USD').byRate('PKR', '278.555555').toDecimalString()).toBe('2.79');          // 2.78555 → 2.79
    expect(Money.parse('50', 'KWD').byRate('PKR', '905.123456').toDecimalString()).toBe('45256.17');         // 45256.1728
    expect(Money.parse('1000', 'JPY').byRate('PKR', '1.8').toDecimalString()).toBe('1800.00');
    expect(() => Money.parse('1', 'USD').byRate('PKR', '0')).toThrow(RangeError);
  });
});

