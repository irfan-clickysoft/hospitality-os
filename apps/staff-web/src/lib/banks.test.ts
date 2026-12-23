import { describe, expect, it } from 'vitest';
import { BANKS, OTHER_BANK, sentFrom, WALLETS } from './banks.js';

describe('banks a guest can pay from', () => {
  const all: string[] = [...WALLETS, ...BANKS];
  it('starts with the wallets guests use most, and lists each name once', () => {
    expect(WALLETS.slice(0, 3)).toEqual(['Easypaisa', 'JazzCash', 'PayFast']);
    expect(new Set(all.map((x) => x.toLowerCase())).size).toBe(all.length);
  });
  it('lists the banks in alphabetical order, so a guest finds theirs', () => {
    expect([...BANKS]).toEqual([...BANKS].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' })));
  });
  it('fits what the server keeps (80 letters), and no name is the word for "another bank"', () => {
    expect(all.filter((x) => x.length > 80 || x === OTHER_BANK)).toEqual([]);
  });
  it('sends the bank picked, or the name typed for another one', () => {
    expect(sentFrom('Meezan Bank', 'left over')).toBe('Meezan Bank');
    expect(sentFrom('', '')).toBe('');
    expect(sentFrom(OTHER_BANK, '  Bank  of China ')).toBe('Bank of China');
    expect(sentFrom(OTHER_BANK, ' ')).toBeNull();
  });
});
