/**
 * Phase 2, work package D1 (docs/opera-gap-analysis/03-phase-2-plan.md): how a night's room price is split into the package parts its rate includes.
 * Pure arithmetic, shared by the night audit (which posts the split) and every place that shows tax before it is posted (quotes, the guest page, what a
 * booking still owes), so the figures shown are the ones the bill will carry.
 */
export type PartBasis = 'PER_ROOM' | 'PER_ADULT' | 'PER_CHILD' | 'PER_PERSON';
export type PartRhythm = 'EACH_NIGHT' | 'ARRIVAL_NIGHT';
/** When a part is used, for counting it (slice 3): the day of its night, the next morning (breakfast), or not counted. */
export type UsedOn = 'SAME_DAY' | 'NEXT_DAY' | 'NOT_COUNTED';

/** One part of an included package, as a booking line keeps it from the day it was booked. Amounts are strings of minor units (JSON has no bigint). */
export interface PartSnap { packageId: string; packageName: string; partId: string; name: string; txnCode: string; priceMinor: string; basis: PartBasis; rhythm: PartRhythm; usedOn?: UsedOn }
/** What a booking line's rate included when it was booked. */
export interface PackageSnap { packages: Array<{ id: string; code: string; name: string; exclusions: string[] }>; parts: PartSnap[] }

export interface NightPart { txnCode: string; amount: bigint; names: string[] }

/** How many of a part a room gets in a night. */
export function partCount(basis: PartBasis, adults: number, children: number): number {
  switch (basis) {
    case 'PER_ADULT': return adults;
    case 'PER_CHILD': return children;
    case 'PER_PERSON': return adults + children;
    default: return 1;
  }
}

/**
 * The parts carved out of one night's room price, one entry per charge code (the ledger keeps one entry per night and code). The parts never take more
 * than the room less the night's discount, so the room's own line never falls below zero; when they would, the later parts get what is left.
 */
export function nightParts(snap: PackageSnap | null | undefined, stay: { adults: number; children: number; arrival: string }, night: { date: string; roomMinor: bigint; discountMinor: bigint }): NightPart[] {
  if (!snap?.parts.length) return [];
  let left = night.roomMinor - night.discountMinor;
  const byCode = new Map<string, NightPart>();
  for (const p of snap.parts) {
    if (p.rhythm === 'ARRIVAL_NIGHT' && night.date !== stay.arrival) continue;
    const want = BigInt(p.priceMinor) * BigInt(partCount(p.basis, stay.adults, stay.children));
    if (want <= 0n || left <= 0n) continue;
    const take = want > left ? left : want;
    left -= take;
    const had = byCode.get(p.txnCode);
    if (had) { had.amount += take; if (!had.names.includes(p.name)) had.names.push(p.name); } else byCode.set(p.txnCode, { txnCode: p.txnCode, amount: take, names: [p.name] });
  }
  return [...byCode.values()];
}

/** The lines tax is worked out on for one night, the way the ledger posts them: the room less its parts, each part, the extras, and the discount (taxed as room). */
export function nightTaxLines(parts: readonly NightPart[], night: { roomMinor: bigint; extrasMinor: bigint; discountMinor: bigint }): Array<{ txnCode: string; netMinor: bigint }> {
  const carved = parts.reduce((a, p) => a + p.amount, 0n);
  return [{ txnCode: 'ROOM', netMinor: night.roomMinor - carved }, ...parts.map((p) => ({ txnCode: p.txnCode, netMinor: p.amount })),
    { txnCode: 'ROOM_EXTRAS', netMinor: night.extrasMinor }, { txnCode: 'ROOM', netMinor: -night.discountMinor }];
}

/**
 * What a line that continues another stay keeps (a guest staying on after their group): the guest has already arrived, so the parts given only on the
 * arrival night (an airport pick-up) are left out; the night's price is unchanged and that share stays with the room.
 */
export function withoutArrivalParts(snap: PackageSnap | null): PackageSnap | null {
  if (!snap) return null;
  const parts = snap.parts.filter((p) => p.rhythm !== 'ARRIVAL_NIGHT');
  if (parts.length === snap.parts.length) return snap;
  // a package that gave nothing but arrival-night parts gives this line nothing, so it is not listed as included either
  const packages = snap.packages.filter((k) => parts.some((p) => p.packageId === k.id) || !snap.parts.some((p) => p.packageId === k.id));
  return packages.length ? { packages, parts } : null;
}

/** Reads a stored snapshot, tolerating null and the shapes JSON gives back. */
export function readSnap(v: unknown): PackageSnap | null {
  if (!v) return null;
  const o = (typeof v === 'string' ? JSON.parse(v) : v) as Partial<PackageSnap>;
  return Array.isArray(o.parts) && Array.isArray(o.packages) ? (o as PackageSnap) : null;
}
