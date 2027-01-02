import { describe, expect, it } from 'vitest';
import { normalizePhone, phoneFromSheet } from '../src/guests/phone.js';

describe('normalizePhone', () => {
  it.each([
    ['0300-1234567', '923001234567'], ['03001234567', '923001234567'], ['+92 300 1234567', '923001234567'], ['0092 300 1234567', '923001234567'],
    ['(+92) 300-123-4567', '923001234567'], ['92 300 1234567', '923001234567'], ['+44 7700 900123', '447700900123'],
  ])('%s → %s', (raw, want) => { expect(normalizePhone(raw, 'PK')).toBe(want); });
  it.each([
    ['(312) 555-0142', '13125550142'], ['+1 312 555 0142', '13125550142'], ['1-312-555-0142', '13125550142'], ['011 44 7700 900123', '447700900123'], ['+44 7700 900123', '447700900123'],
    ['+92 300 1234567', '923001234567'], ['0300-1234567', '03001234567'], ['+65 9123 4567', '6591234567'],
  ])('in the United States %s → %s', (raw, want) => { expect(normalizePhone(raw, 'US')).toBe(want); });
  it('reads a number without a country code by the hotel’s own country', () => { expect(normalizePhone('07700 900123', 'GB')).toBe('447700900123'); expect(normalizePhone('(312) 555-0142', 'PK')).toBe('3125550142'); });
  it('puts back the zero a spreadsheet drops only where numbers start with one', () => { expect(phoneFromSheet('3001234567', 'PK')).toBe('03001234567'); expect(phoneFromSheet('3125550142', 'US')).toBe('3125550142'); });
  it('rejects junk and empty values', () => { for (const bad of [null, undefined, '', 'abc', '123', '1'.repeat(20)]) expect(normalizePhone(bad as string, 'PK')).toBeNull(); });
});
