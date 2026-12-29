import { describe, expect, it } from 'vitest';
import type { PackageSnap, PartSnap } from './package-split.js';
import { dueParts } from './package-use.js';

const part = (name: string, o: Partial<PartSnap> = {}): PartSnap => ({ packageId: 'pk', packageName: 'Half board', partId: name, name, txnCode: 'FNB', priceMinor: '150000', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT', ...o });
const snap: PackageSnap = { packages: [{ id: 'pk', code: 'HB', name: 'Half board', exclusions: [] }], parts: [
  part('Breakfast', { usedOn: 'NEXT_DAY' }), part('Dinner', { usedOn: 'SAME_DAY' }),
  part('Transfer', { basis: 'PER_ROOM', rhythm: 'ARRIVAL_NIGHT', usedOn: 'SAME_DAY' }), part('Wi-Fi', { priceMinor: '0', basis: 'PER_ROOM', usedOn: 'NOT_COUNTED' }),
  part('Old part', { basis: 'PER_CHILD' }), part('Old free part', { priceMinor: '0', basis: 'PER_ROOM' }),
] };
const stay = { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, children: 1 };
const on = (day: string) => dueParts(snap, stay, day).map((d) => [d.name, d.due, d.night]);

describe('what a room is due on a day', () => {
  it('serves breakfast the morning after each night and dinner on the night itself', () => {
    expect(on('2026-11-05')).toEqual([['Dinner', 2, '2026-11-05'], ['Transfer', 1, '2026-11-05'], ['Old part', 1, '2026-11-05']]);
    expect(on('2026-11-06')).toEqual([['Breakfast', 2, '2026-11-05'], ['Dinner', 2, '2026-11-06'], ['Old part', 1, '2026-11-06']]);
    expect(on('2026-11-07')).toEqual([['Breakfast', 2, '2026-11-06']]);                       // breakfast on the morning the guest leaves, no dinner
    expect(on('2026-11-08')).toEqual([]);
    expect(on('2026-11-04')).toEqual([]);
  });
  it('keys each by its night, so a day is marked once', () => {
    expect(dueParts(snap, stay, '2026-11-06').map((d) => d.key)).toEqual(['p:Breakfast:2026-11-05', 'p:Dinner:2026-11-06', 'p:Old part:2026-11-06']);
  });
  it('leaves out parts for nobody (no children) and lines without packages', () => {
    expect(dueParts(snap, { ...stay, children: 0 }, '2026-11-05').map((d) => d.name)).toEqual(['Dinner', 'Transfer']);
    expect(dueParts(null, stay, '2026-11-05')).toEqual([]);
  });
});
