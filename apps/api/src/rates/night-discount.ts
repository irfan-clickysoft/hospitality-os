/** Basis points (1% = 100) for a percentage given to two decimals. */
export const toBp = (pct: number) => Math.round(pct * 100);

/** The discount on each night when nights carry their own percentage: each night's price × its own percentage, rounded down to the paisa. */
export function perNightDiscounts(totals: bigint[], bps: number[]): bigint[] {
  return totals.map((t, k) => (t * BigInt(bps[k] ?? 0)) / 10000n);
}

/** One percentage per night of the stay, from a whole-stay default and any per-date overrides. */
export function nightBpFor(dates: string[], defaultPct: number, overrides: Array<{ date: string; pct: number }>): number[] {
  const by = new Map(overrides.map((o) => [o.date, o.pct]));
  return dates.map((d) => toBp(by.get(d) ?? defaultPct));
}

export interface PricedNight { date: string; gross: bigint; cut: bigint }
/** What part of a night's price is taken off, in percent to two decimals. */
export const cutPct = (n: { gross: bigint; cut: bigint }) => (n.gross > 0n ? Number((n.cut * 10000n) / n.gross) / 100 : 0);

/**
 * What is taken off each night of a stay whose dates, room or guests change. A night that stays has the share off it had, so at the same price it costs exactly what it did.
 * A night added before or after the stay gets the share of the night next to it (a night given free is not that: it was given once). A stay moved to other dates altogether takes its shares along, first night to first night.
 */
export function carriedCuts(before: readonly PricedNight[], after: ReadonlyArray<{ date: string; gross: bigint }>): bigint[] {
  const first = before[0]; if (!first) return after.map(() => 0n);
  const on = new Map(before.map((n) => [n.date, n])); const moved = !after.some((n) => on.has(n.date));
  const paid = before.filter((n) => n.cut < n.gross); const next = paid.length ? paid : before;
  return after.map((n, k) => {
    const like = (moved ? before[k] : on.get(n.date)) ?? (!moved && n.date < first.date ? next[0]! : next.at(-1)!);
    return like.gross > 0n ? (n.gross * like.cut) / like.gross : 0n;
  });
}

/** The biggest share off that is given to more nights than had it before: what someone changing the stay gives away by it. 0 when nothing is. */
export function givenAgain(before: readonly PricedNight[], after: readonly PricedNight[]): number {
  const down = (xs: readonly PricedNight[]) => xs.map(cutPct).sort((a, b) => b - a); const had = down(before);
  return Math.max(0, ...down(after).filter((p, k) => p > (had[k] ?? 0) + 0.01));          // a share worked out again can differ by a hundredth
}
