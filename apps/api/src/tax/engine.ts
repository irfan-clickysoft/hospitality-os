/**
 * Pure tax arithmetic. The engine carries no rates: it applies whatever approved, effective-dated versions it is given.
 * The ledger always posts an amount before tax with its tax beside it. A price that includes tax (a rate plan priced that way, Phase 2 D1) is first turned
 * into the amount before tax that, with its tax added the same way, comes back to the price (netFromGross).
 */
export interface TaxVersionRule {
  id: string; code: string; rateBp: number; appliesTo: readonly string[]; residency: 'RESIDENT' | 'NON_RESIDENT' | null; effectiveFrom: string; effectiveTo: string | null;
}
export interface TaxContext { txnCode: string; date: string; residency: 'RESIDENT' | 'NON_RESIDENT' }
export interface TaxLine { versionId: string; code: string; rateBp: number; taxableMinor: bigint; taxMinor: bigint }

/** The transaction code a posting is taxed as (a room discount reduces the room's taxable value). */
export const taxAs = (txnCode: string): string => (txnCode === 'ROOM_DISCOUNT' ? 'ROOM' : txnCode);

export const applies = (v: TaxVersionRule, c: TaxContext): boolean =>
  v.appliesTo.includes(c.txnCode) && v.effectiveFrom <= c.date && (v.effectiveTo === null || c.date <= v.effectiveTo) && (v.residency === null || v.residency === c.residency);

/** Half away from zero at the paisa, symmetric for negative amounts, so a charge and an equal discount always cancel exactly. */
export function taxOn(netMinor: bigint, rateBp: number): bigint {
  const abs = netMinor < 0n ? -netMinor : netMinor;
  const t = (abs * BigInt(rateBp) + 5000n) / 10000n;
  return netMinor < 0n ? -t : t;
}
/** The taxes on an amount. `exempt` names tax codes a guest's exemption certificate covers on that day: they are not charged. */
export function computeTax(versions: readonly TaxVersionRule[], ctx: TaxContext, netMinor: bigint, exempt?: (code: string) => boolean): TaxLine[] {
  if (netMinor === 0n) return [];
  return versions.filter((v) => applies(v, ctx) && !exempt?.(v.code)).map((v) => ({ versionId: v.id, code: v.code, rateBp: v.rateBp, taxableMinor: netMinor, taxMinor: taxOn(netMinor, v.rateBp) }));
}

/** The rates in force for a transaction code on a day, for a guest's residency. */
export const ratesFor = (versions: readonly TaxVersionRule[], ctx: TaxContext): number[] => versions.filter((v) => applies(v, ctx)).map((v) => v.rateBp);

/**
 * The amount before tax inside a price that includes tax: the amount that, with each rate's tax rounded on its own as the ledger rounds it, comes to the
 * price exactly. When no amount comes exactly (rare, with several rates), the largest that stays under it, so the guest never pays more than the price.
 */
export function netFromGross(grossMinor: bigint, rateBps: readonly number[]): bigint {
  if (grossMinor <= 0n || !rateBps.length) return grossMinor;
  const total = (n: bigint) => n + rateBps.reduce((a, bp) => a + taxOn(n, bp), 0n);
  const sum = BigInt(rateBps.reduce((a, b) => a + b, 0));
  const guess = (grossMinor * 10000n + (10000n + sum) / 2n) / (10000n + sum);
  let best = 0n;
  for (let n = guess - 3n; n <= guess + 3n; n++) {
    if (n < 0n) continue;
    const t = total(n);
    if (t === grossMinor) return n;
    if (t < grossMinor && n > best) best = n;
  }
  return best;
}
