import { describe, expect, it } from 'vitest';
import { nightParts, nightTaxLines, partCount, readSnap, withoutArrivalParts, type PackageSnap } from './package-split.js';

const part = (o: Partial<PackageSnap['parts'][number]>): PackageSnap['parts'][number] =>
  ({ packageId: 'p1', packageName: 'Bed and breakfast', partId: Math.random().toString(36), name: 'Breakfast', txnCode: 'FNB', priceMinor: '150000', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT', ...o });
const snap = (...parts: PackageSnap['parts']): PackageSnap => ({ packages: [{ id: 'p1', code: 'BB', name: 'Bed and breakfast', exclusions: [] }], parts });
const stay = { adults: 2, children: 1, arrival: '2026-11-05' };
const night = (date: string, room: number, discount = 0) => ({ date, roomMinor: BigInt(room), discountMinor: BigInt(discount) });

describe('package split (D1)', () => {
  it('counts a part per room, adult, child or person', () => {
    expect([partCount('PER_ROOM', 2, 1), partCount('PER_ADULT', 2, 1), partCount('PER_CHILD', 2, 1), partCount('PER_PERSON', 2, 1)]).toEqual([1, 2, 1, 3]);
  });

  it('carves each part out of the room, one entry per charge code, and leaves nights without packages alone', () => {
    expect(nightParts(null, stay, night('2026-11-05', 1_200_000))).toEqual([]);
    const s = snap(part({}), part({ name: 'Dinner', priceMinor: '200000' }), part({ name: 'Transfer', txnCode: 'TRANSPORT_OWNED', priceMinor: '300000', basis: 'PER_ROOM', rhythm: 'ARRIVAL_NIGHT' }));
    expect(nightParts(s, stay, night('2026-11-05', 1_200_000))).toEqual([
      { txnCode: 'FNB', amount: 700_000n, names: ['Breakfast', 'Dinner'] }, { txnCode: 'TRANSPORT_OWNED', amount: 300_000n, names: ['Transfer'] }]);
    // the transfer comes on the arrival night only
    expect(nightParts(s, stay, night('2026-11-06', 1_200_000))).toEqual([{ txnCode: 'FNB', amount: 700_000n, names: ['Breakfast', 'Dinner'] }]);
  });

  it('never takes more than the room less its discount: the later parts get what is left', () => {
    const s = snap(part({ priceMinor: '500000' }), part({ name: 'Transfer', txnCode: 'TRANSPORT_OWNED', priceMinor: '300000', basis: 'PER_ROOM' }));
    expect(nightParts(s, stay, night('2026-11-05', 1_200_000, 300_000))).toEqual([{ txnCode: 'FNB', amount: 900_000n, names: ['Breakfast'] }]);
    expect(nightParts(s, stay, night('2026-11-05', 1_200_000, 1_200_000))).toEqual([]);
    expect(nightParts(snap(part({ priceMinor: '0' })), stay, night('2026-11-05', 1_200_000))).toEqual([]);   // an inclusion without a price posts nothing
  });

  it('gives the tax lines the ledger will post: room less parts, each part, extras and the discount as room', () => {
    const parts = nightParts(snap(part({})), stay, night('2026-11-05', 1_200_000, 100_000));
    expect(nightTaxLines(parts, { roomMinor: 1_200_000n, extrasMinor: 300_000n, discountMinor: 100_000n })).toEqual([
      { txnCode: 'ROOM', netMinor: 900_000n }, { txnCode: 'FNB', netMinor: 300_000n }, { txnCode: 'ROOM_EXTRAS', netMinor: 300_000n }, { txnCode: 'ROOM', netMinor: -100_000n }]);
  });

  it('leaves the arrival-night parts out of a stay that continues another, and a package that had nothing else', () => {
    const transfer = part({ name: 'Transfer', txnCode: 'TRANSPORT_OWNED', priceMinor: '300000', basis: 'PER_ROOM', rhythm: 'ARRIVAL_NIGHT' });
    const s = snap(part({}), transfer);
    const kept = withoutArrivalParts(s)!;
    expect(kept.parts.map((x) => x.name)).toEqual(['Breakfast']);
    expect(nightParts(kept, stay, night('2026-11-05', 1_200_000))).toEqual([{ txnCode: 'FNB', amount: 300_000n, names: ['Breakfast'] }]);   // even on the line's own first night
    const both: PackageSnap = { packages: [...s.packages, { id: 'p2', code: 'PICK', name: 'Pick-up', exclusions: [] }, { id: 'p3', code: 'WIFI', name: 'Wi-Fi', exclusions: [] }],
      parts: [part({}), { ...transfer, packageId: 'p2' }] };
    expect(withoutArrivalParts(both)!.packages.map((x) => x.code)).toEqual(['BB', 'WIFI']);                 // a package with no parts at all stays listed
    expect(withoutArrivalParts(snap(transfer))).toBeNull();
    expect(withoutArrivalParts(snap(part({})))).toEqual(snap(part({ partId: expect.any(String) as never })));
    expect(withoutArrivalParts(null)).toBeNull();
  });

  it('reads a stored copy from JSON text or an object, and ignores anything else', () => {
    const s = snap(part({}));
    expect(readSnap(JSON.stringify(s))).toEqual(s);
    expect(readSnap(s)).toEqual(s);
    expect(readSnap(null)).toBeNull();
    expect(readSnap({ foo: 1 })).toBeNull();
  });
});
