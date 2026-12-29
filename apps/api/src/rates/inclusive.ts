import type { NightPrice } from '@hos/rates';
import { netFromGross, ratesFor, taxOn, type TaxVersionRule } from '../tax/engine.js';
import { nightParts, type PackageSnap } from './package-split.js';

/**
 * Phase 2, work package D1, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): a rate plan priced with tax included (15.25).
 * Each night's price is turned into the amount before tax that, posted the way the night audit posts it (the room less its package parts, each part, the
 * extras) with the tax of each, comes back to the price. Everything after a quote (the booking, the night audit, the bill) keeps working on amounts before
 * tax, and the guest pays the price. Pure: the rates in force are passed in.
 */
export function netNights(nights: readonly NightPrice[], rules: readonly TaxVersionRule[], stay: { adults: number; children: number; arrival: string; residency: 'RESIDENT' | 'NON_RESIDENT' },
  snap: PackageSnap | null | undefined): NightPrice[] {
  if (!rules.length) return [...nights];
  return nights.map((n) => {
    const ctx = (txnCode: string) => ({ txnCode, date: n.date, residency: stay.residency });
    const parts = nightParts(snap, stay, { date: n.date, roomMinor: n.roomMinor, discountMinor: 0n });
    const carved = parts.reduce((a, p) => a + p.amount, 0n);
    const partTax = parts.reduce((a, p) => a + ratesFor(rules, ctx(p.txnCode)).reduce((b, bp) => b + taxOn(p.amount, bp), 0n), 0n);
    const roomBps = ratesFor(rules, ctx('ROOM'));
    const left = n.roomMinor - carved - partTax;                     // what is left of the room's price for the room itself and its tax
    const room = left > 0n ? netFromGross(left, roomBps) + carved : netFromGross(n.roomMinor, roomBps);
    const extrasGross = n.totalMinor - n.roomMinor;
    const extras = netFromGross(extrasGross, ratesFor(rules, ctx('ROOM_EXTRAS')));
    const [a, c, b, m] = share([n.extraAdultMinor, n.extraChildMinor, n.extraBedMinor, n.mealMinor], extras);
    return { ...n, roomMinor: room, extraAdultMinor: a!, extraChildMinor: c!, extraBedMinor: b!, mealMinor: m!, totalMinor: room + extras };
  });
}

/** Splits `total` in the proportions of `parts`, the rounding left to the largest, so the shares add up exactly. */
function share(parts: readonly bigint[], total: bigint): bigint[] {
  const sum = parts.reduce((x, y) => x + y, 0n);
  if (sum <= 0n) return parts.map(() => 0n);
  const out = parts.map((p) => (p * total) / sum);
  const big = parts.indexOf(parts.reduce((x, y) => (y > x ? y : x), 0n));
  out[big] = out[big]! + total - out.reduce((x, y) => x + y, 0n);
  return out;
}
