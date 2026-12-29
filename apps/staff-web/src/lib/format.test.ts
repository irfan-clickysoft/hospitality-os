import { describe, expect, it } from 'vitest';
import { addDays, branchNames, dayRange, isNegative, isZero, money, setHouseCurrency, nightsBetween, whatsappNumber, dateTime, deadlineText, wallInput, fromWallInput } from './format.js';
import { policyLines } from '../desk/policy.js';
import { translate, type Locale } from '../i18n/index.js';

describe('dates', () => {
  it('moves plain calendar days without touching time zones, across month and year ends', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01'); expect(addDays('2026-12-31', 1)).toBe('2027-01-01'); expect(addDays('2028-02-28', 1)).toBe('2028-02-29'); expect(addDays('2026-11-05', -7)).toBe('2026-10-29');
    expect(nightsBetween('2026-11-05', '2026-11-08')).toBe(3);
    expect(dayRange('2026-11-29', 3)).toEqual(['2026-11-29', '2026-11-30', '2026-12-01']);
  });
});
describe('money display', () => {
  it('shows whole rupees without paisa, keeps paisa when there are some, groups thousands, marks negatives', () => {
    expect(money({ amount: '12000.00', currency: 'PKR' })).toBe('PKR 12,000'); expect(money('1234567.50')).toBe('PKR 1,234,567.50'); expect(money({ amount: '-6000.00', currency: 'PKR' })).toBe('−PKR 6,000'); expect(money('0.00')).toBe('PKR 0');
    expect(isZero({ amount: '0.00' })).toBe(true); expect(isZero({ amount: '-0.00' })).toBe(true); expect(isNegative({ amount: '-5.00' })).toBe(true); expect(isNegative({ amount: '5.00' })).toBe(false);
  });
});
describe('the branch\'s currency', () => {
  it('shows an amount that does not say its currency in that of the branch on screen, and PKR when none is known', () => {
    setHouseCurrency('USD'); expect(money('389.00')).toBe('USD 389'); expect(money({ amount: '1250.50' })).toBe('USD 1,250.50'); expect(money({ amount: '5.00', currency: 'PKR' })).toBe('PKR 5');
    setHouseCurrency(undefined); expect(money('389.00')).toBe('PKR 389');
  });
});
describe('WhatsApp numbers', () => {
  it('turns Pakistani numbers in any common format into the international form wa.me needs, and refuses nonsense', () => {
    expect(whatsappNumber('0300 1234567')).toBe('923001234567'); expect(whatsappNumber('+92 300 1234567')).toBe('923001234567'); expect(whatsappNumber('0092-300-1234567')).toBeNull(); expect(whatsappNumber('923001234567')).toBe('923001234567');
    expect(whatsappNumber('+44 7700 900123')).toBe('447700900123'); expect(whatsappNumber('12')).toBeNull(); expect(whatsappNumber(null)).toBeNull();
  });
});
describe('cancellation policy sentences', () => {
  const t = (l: Locale) => (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(l, k, v);
  const policy = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'PERCENT', feeValue: 5000 }, depositRule: { type: 'FIXED', value: 500000 } };
  it('says each rule in plain words, in both languages', () => {
    expect(policyLines(t('en'), policy)).toEqual(['Free cancellation until 72 hours before arrival; after that 1 night(s).', 'No-show: 50%.', 'Deposit to guarantee: PKR 5,000.']);
    expect(policyLines(t('ur'), policy)[0]).toContain('72');
    expect(policyLines(t('en'), undefined)).toEqual([]);
  });
});

describe('branchNames (the branch picker on a phone)', () => {
  it('drops the words every branch shares', () => {
    expect(branchNames(['Sunset BnB Boulevard', 'Sunset BnB Creek', 'Sunset BnB Ramna'])).toEqual(['Boulevard', 'Creek', 'Ramna']);
  });
  it('keeps the names when nothing is shared, or when there is one branch', () => {
    expect(branchNames(['Boulevard Inn', 'Creek House'])).toEqual(['Boulevard Inn', 'Creek House']);
    expect(branchNames(['Sunset BnB Boulevard'])).toEqual(['Sunset BnB Boulevard']);
  });
  it('never leaves a branch without a name', () => {
    expect(branchNames(['Sunset BnB', 'Sunset BnB Creek'])).toEqual(['BnB', 'BnB Creek']);
    expect(branchNames(['Sunset', 'Sunset'])).toEqual(['Sunset', 'Sunset']);
  });
});

describe('moments on the hotel’s clock', () => {
  const plain = (x: string) => x.replace(/[\u2068\u2069\u202f]/g, (c) => (c === '\u202f' ? ' ' : ''));
  it('says the hotel’s time wherever the person is, also when that is already the next day', () => {
    expect(plain(dateTime('2026-12-22T23:54:00Z', 'en', 'Asia/Karachi'))).toBe('23 Dec, 04:54');
    expect(plain(dateTime('2026-12-22T19:05:00Z', 'en', 'Asia/Karachi'))).toBe('23 Dec, 00:05');            // midnight is 00, not 24
    expect(plain(dateTime('2026-12-22T23:54:00Z', 'ur', 'Asia/Karachi'))).toMatch(/^23 .+04:54$/);           // no AM or PM: it jumps to the wrong side in Urdu text
  });
  it('gives a guest a deadline nobody can take for the other half of the day', () => {
    expect(plain(deadlineText('2026-12-22T23:54:00Z', 'en', 'Asia/Karachi')).toLowerCase()).toBe('23 december, 4:54 am');
    expect(plain(deadlineText('2026-12-23T11:54:00Z', 'en', 'Asia/Karachi')).toLowerCase()).toBe('23 december, 4:54 pm');
    expect(plain(deadlineText('2026-12-22T23:54:00Z', 'ur', 'Asia/Karachi'))).toMatch(/^23 .+، .*4:54/);
  });
  it('reads a time typed into a form on the hotel’s clock, and fills the form the same way', () => {
    expect(fromWallInput('2026-12-28T06:00', 'Asia/Karachi')).toBe('2026-12-28T01:00:00.000Z');         // "by 6 tomorrow morning" is the hotel's 6
    expect(fromWallInput('2026-12-28T00:30', 'Asia/Karachi')).toBe('2026-12-27T19:30:00.000Z');         // just after midnight is still the day the person typed
    expect(wallInput(Date.parse('2026-12-27T19:30:00Z'), 'Asia/Karachi')).toBe('2026-12-28T00:30');
    expect(wallInput(Date.parse('2026-12-27T19:00:00Z'), 'Asia/Karachi')).toBe('2026-12-28T00:00');      // midnight is 00, not 24
    expect(fromWallInput('2026-07-01T09:00', 'Europe/London')).toBe('2026-07-01T08:00:00.000Z');         // summer time
    expect(fromWallInput('2026-12-01T09:00', 'Europe/London')).toBe('2026-12-01T09:00:00.000Z');
    expect(fromWallInput(wallInput(Date.parse('2026-03-29T01:30:00Z'), 'Europe/London'), 'Europe/London')).toBe('2026-03-29T01:30:00.000Z');
    expect(() => fromWallInput('tomorrow', 'Asia/Karachi')).toThrow();
  });
});
