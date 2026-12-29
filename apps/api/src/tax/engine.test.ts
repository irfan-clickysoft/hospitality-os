import { describe, expect, it } from 'vitest';
import { computeTax, netFromGross, ratesFor, taxAs, taxOn, type TaxVersionRule } from './engine.js';

// Fictional test rates — the product ships with none. They exist only to prove the arithmetic.
const v = (o: Partial<TaxVersionRule> & { id: string; code: string; rateBp: number }): TaxVersionRule => ({ appliesTo: ['ROOM', 'ROOM_EXTRAS'], residency: null, effectiveFrom: '2026-01-01', effectiveTo: null, ...o });
const ctx = { txnCode: 'ROOM', date: '2026-11-05', residency: 'RESIDENT' as const };

describe('tax arithmetic', () => {
  it('rounds half away from zero at the paisa', () => {
    expect(taxOn(1000n, 1250)).toBe(125n); expect(taxOn(1n, 5000)).toBe(1n); expect(taxOn(1n, 4999)).toBe(0n); expect(taxOn(333n, 1000)).toBe(33n); expect(taxOn(335n, 1000)).toBe(34n);
  });
  it('is symmetric: a charge and an equal discount cancel exactly, whatever the rounding', () => {
    for (const net of [1n, 333n, 335n, 1234567n, 99999n]) for (const bp of [1, 250, 1250, 1600, 4999]) expect(taxOn(net, bp) + taxOn(-net, bp)).toBe(0n);
  });
  it('applies every matching version and records the taxable value, even at a zero rate', () => {
    const lines = computeTax([v({ id: 'a', code: 'ACCOM', rateBp: 1000 }), v({ id: 'b', code: 'LEVY', rateBp: 200 }), v({ id: 'z', code: 'ZERO', rateBp: 0 })], ctx, 1500000n);
    expect(lines.map((l) => [l.code, l.taxMinor, l.taxableMinor])).toEqual([['ACCOM', 150000n, 1500000n], ['LEVY', 30000n, 1500000n], ['ZERO', 0n, 1500000n]]);
  });
  it('respects transaction codes, effective dates (both ends included), residency and nothing-to-tax', () => {
    const rule = v({ id: 'a', code: 'ACCOM', rateBp: 1000, effectiveFrom: '2026-11-05', effectiveTo: '2026-11-30', residency: 'NON_RESIDENT' });
    expect(computeTax([rule], { ...ctx, residency: 'NON_RESIDENT' }, 100n)).toHaveLength(1);
    expect(computeTax([rule], ctx, 100n)).toHaveLength(0);                                                  // residents are not in scope of this version
    expect(computeTax([rule], { ...ctx, residency: 'NON_RESIDENT', date: '2026-11-04' }, 100n)).toHaveLength(0);
    expect(computeTax([rule], { ...ctx, residency: 'NON_RESIDENT', date: '2026-11-30' }, 100n)).toHaveLength(1);
    expect(computeTax([rule], { ...ctx, residency: 'NON_RESIDENT', date: '2026-12-01' }, 100n)).toHaveLength(0);
    expect(computeTax([rule], { ...ctx, residency: 'NON_RESIDENT', txnCode: 'FNB' }, 100n)).toHaveLength(0);
    expect(computeTax([v({ id: 'a', code: 'A', rateBp: 1000 })], ctx, 0n)).toEqual([]);
  });
  it('taxes a room discount as room', () => { expect(taxAs('ROOM_DISCOUNT')).toBe('ROOM'); expect(taxAs('FNB')).toBe('FNB'); });
  it('leaves out the codes an exemption certificate covers', () => {
    const vs = [v({ id: 'a', code: 'SRB', rateBp: 1600 }), v({ id: 'b', code: 'LEVY', rateBp: 200 })];
    expect(computeTax(vs, ctx, 10000n, (c) => c === 'SRB').map((l) => l.code)).toEqual(['LEVY']);
    expect(ratesFor(vs, ctx)).toEqual([1600, 200]);
  });
});

describe('a price that includes tax', () => {
  const back = (gross: bigint, bps: number[]): [bigint, bigint] => { const n = netFromGross(gross, bps); return [n, n + bps.reduce((a, bp) => a + taxOn(n, bp), 0n)]; };
  it('finds the amount before tax that comes back to the price', () => {
    expect(back(1160000n, [1600])).toEqual([1000000n, 1160000n]);
    expect(back(1200000n, [1600])).toEqual([1034483n, 1200000n]);        // 10,344.83 + 1,655.17 = 12,000.00
    expect(back(845000n, [1600])).toEqual([728448n, 845000n]);
    expect(back(999n, [500])).toEqual([951n, 999n]);
  });
  it('rounds each rate on its own, as the ledger does', () => {
    for (const g of [1n, 7n, 99n, 1000n, 123457n, 1200000n, 3333333n]) { const [, total] = back(g, [1600, 200]); expect(total <= g && g - total <= 1n).toBe(true); }
  });
  it('never comes to more than the price, and leaves a price without tax alone', () => {
    for (let g = 1n; g < 3000n; g += 7n) { const [, total] = back(g, [1300, 700, 100]); expect(total <= g).toBe(true); }
    expect(netFromGross(5000n, [])).toBe(5000n); expect(netFromGross(0n, [1600])).toBe(0n);
  });
});
