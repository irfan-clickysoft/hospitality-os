import { describe, expect, it } from 'vitest';
import type { NightPrice } from '@hos/rates';
import { taxOn, type TaxVersionRule } from '../tax/engine.js';
import { netNights } from './inclusive.js';
import { nightParts, type PackageSnap } from './package-split.js';

// Fictional test rates: 16% on rooms, 5% on food.
const rules: TaxVersionRule[] = [
  { id: 'r', code: 'ROOMTAX', rateBp: 1600, appliesTo: ['ROOM', 'ROOM_EXTRAS'], residency: null, effectiveFrom: '2026-01-01', effectiveTo: null },
  { id: 'f', code: 'FOODTAX', rateBp: 500, appliesTo: ['FNB'], residency: null, effectiveFrom: '2026-01-01', effectiveTo: null },
];
const night = (room: bigint, extras = 0n): NightPrice => ({ date: '2026-11-05', source: 'BASE', roomMinor: room, extraAdultMinor: extras, extraChildMinor: 0n, extraBedMinor: 0n, mealMinor: 0n, totalMinor: room + extras });
const stay = { adults: 2, children: 0, arrival: '2026-11-05', residency: 'RESIDENT' as const };
const rate = (code: string) => rules.filter((r) => r.appliesTo.includes(code)).map((r) => r.rateBp);
/** What the night audit would post for the night, with its tax: room less parts, each part, the extras. */
function billed(n: NightPrice, snap: PackageSnap | null): bigint {
  const parts = nightParts(snap, stay, { date: n.date, roomMinor: n.roomMinor, discountMinor: 0n });
  const lines = [...parts.map((p) => [p.txnCode, p.amount] as const), ['ROOM', n.roomMinor - parts.reduce((a, p) => a + p.amount, 0n)] as const, ['ROOM_EXTRAS', n.totalMinor - n.roomMinor] as const];
  return lines.reduce((a, [code, amt]) => a + amt + rate(code).reduce((b, bp) => b + taxOn(amt, bp), 0n), 0n);
}
const breakfast: PackageSnap = { packages: [{ id: 'p', code: 'BB', name: 'Bed and breakfast', exclusions: [] }],
  parts: [{ packageId: 'p', packageName: 'Bed and breakfast', partId: 'b', name: 'Breakfast', txnCode: 'FNB', priceMinor: '120000', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' }] };

describe('a night priced with tax included', () => {
  it('becomes the amount before tax that the bill brings back to the price', () => {
    const [n] = netNights([night(1200000n)], rules, stay, null);
    expect(n).toMatchObject({ roomMinor: 1034483n, totalMinor: 1034483n });
    expect(billed(n!, null)).toBe(1200000n);
  });
  it('keeps the breakfast it includes at its own price, taxed as food, and the room takes the rest', () => {
    const [n] = netNights([night(1500000n)], rules, stay, breakfast);
    // 2 breakfasts at 1,200 (5% food tax: 120) leave 12,480 for the room with its 16%
    expect(n!.roomMinor).toBe(1075862n + 240000n);
    expect(billed(n!, breakfast)).toBe(1500000n);
  });
  it('splits the extras the same way, in the proportions of their parts', () => {
    const [n] = netNights([{ ...night(1200000n, 300000n), extraAdultMinor: 200000n, mealMinor: 100000n }], rules, stay, null);
    expect(n!.totalMinor - n!.roomMinor).toBe(258621n);
    expect(n!.extraAdultMinor + n!.mealMinor).toBe(258621n);
    expect(billed(n!, null)).toBe(1500000n);
  });
  it('never comes to more than the price, whatever the price', () => {
    for (let g = 500000n; g < 520000n; g += 37n) {
      const [n] = netNights([night(g, 30001n)], rules, stay, breakfast);
      const b = billed(n!, breakfast);
      expect(b <= g + 30001n && g + 30001n - b <= 2n).toBe(true);
    }
  });
  it('is left alone without tax rates', () => { expect(netNights([night(1200000n)], [], stay, null)[0]!.totalMinor).toBe(1200000n); });
});
