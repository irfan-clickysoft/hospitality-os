import { describe, expect, it } from 'vitest';
import { sameName } from '../src/guests/match.js';
import { isoDate } from '../src/reservations/rooming-list.js';

describe('sameName', () => {
  it.each([['Abigail Russell', 'abigail  RUSSELL'], ['Russell, Abigail', 'Abigail Russell'], ['Dr. Abigail M. Russell', 'Abigail Russell'], ['Abigail M Russell', 'Abigail Marie Russell'], ['Abigail Marie Russell', 'Abigail M Russell'],
    ['Bilal K', 'Bilal Known'], ['Ali Raza', 'Muhammad Ali Raza'], ['José García', 'Jose Garcia'], ['Sean O’Brien', 'Sean OBrien'], ['Ali', 'Ali Raza'], ['علی رضا', 'علی رضا']])('%s is %s', (a, b) => { expect(sameName(a, b)).toBe(true); expect(sameName(b, a)).toBe(true); });
  it.each([['Daniel Vasquez', 'Abigail Russell'], ['Bob Smith', 'Ann Smith'], ['J Smith', 'John Smith'], ['John Smith Jr', 'John Smith'], ['Khan', 'Ahmed Khan'], ['', 'Ann'], ['Mr', 'Mrs']])('%s is not %s', (a, b) => { expect(sameName(a, b)).toBe(false); expect(sameName(b, a)).toBe(false); });
});
describe('dates on a rooming list', () => {
  it('are month first in the United States and day first elsewhere, and an impossible one is refused, not turned round', () => {
    expect([isoDate('12/11/2026', 'US'), isoDate('12/11/2026', 'PK'), isoDate('2026-12-11', 'US')]).toEqual(['2026-12-11', '2026-11-12', '2026-12-11']);
    expect([isoDate('13/12/2026', 'US'), isoDate('12/13/2026', 'PK'), isoDate('2/30/2026', 'US')]).toEqual([null, null, null]);
  });
});
