import { describe, expect, it } from 'vitest';
import { carriedCuts, cutPct, givenAgain, type PricedNight } from '../src/rates/night-discount.js';

const stay = (...n: Array<[string, number, number]>): PricedNight[] => n.map(([d, gross, cut]) => ({ date: `2026-11-${d}`, gross: BigInt(gross), cut: BigInt(cut) }));
const at = (...n: Array<[string, number]>) => n.map(([d, gross]) => ({ date: `2026-11-${d}`, gross: BigInt(gross) }));
const cuts = (b: PricedNight[], a: ReturnType<typeof at>) => carriedCuts(b, a).map(Number);

describe('the discount of a stay that is changed', () => {
  const b = stay(['10', 1000, 400], ['11', 1000, 100]);
  it('a night that stays keeps its own; one added before or after has the share of the night beside it', () => {
    expect(cuts(b, at(['09', 2000], ['10', 1000], ['11', 1000], ['12', 3000]))).toEqual([800, 400, 100, 300]);
    expect(cuts(b, at(['11', 1000], ['12', 1000]))).toEqual([100, 100]);
  });
  it('a stay moved to other dates takes its shares along, and nights beyond them have the last one', () => { expect(cuts(b, at(['20', 1000], ['21', 1000], ['22', 1000]))).toEqual([400, 100, 100]); });
  it('a free night is not carried on, unless every night is free', () => {
    expect(cuts(stay(['10', 1000, 0], ['11', 1000, 1000]), at(['10', 1000], ['11', 1000], ['12', 1000]))).toEqual([0, 1000, 0]);
    expect(cuts(stay(['10', 1000, 1000]), at(['10', 1000], ['11', 1000]))).toEqual([1000, 1000]);
  });
  it('a stay without a discount, or without a price, has none to carry', () => { expect(cuts(stay(['10', 1000, 0]), at(['10', 1000], ['11', 1000]))).toEqual([0, 0]); expect(cuts(stay(['10', 0, 0]), at(['11', 1000]))).toEqual([0]); expect(cuts([], at(['11', 1000]))).toEqual([0]); });

  it('what is given again is the biggest share that more nights have than before', () => {
    const again = (n: ReturnType<typeof at>) => givenAgain(b, n.map((x, k) => ({ ...x, cut: carriedCuts(b, n)[k]! })));
    expect(again(at(['10', 1000], ['11', 1000]))).toBe(0);
    expect(again(at(['20', 1000], ['21', 1000]))).toBe(0);                                     // the same two nights, elsewhere
    expect(again(at(['10', 1000]))).toBe(0);
    expect(again(at(['10', 1000], ['11', 1000], ['12', 1000]))).toBe(10);                      // a third night at 10%
    expect(again(at(['09', 1000], ['10', 1000]))).toBe(40);                                    // still two nights, but both at 40% now
    expect(cutPct({ gross: 0n, cut: 0n })).toBe(0);
  });
});
