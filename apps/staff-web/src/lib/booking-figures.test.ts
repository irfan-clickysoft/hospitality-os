import { describe, expect, it } from 'vitest';
import { hotelToday, lastDays, share } from './booking-figures.js';

describe('the booking page figures (step 9)', () => {
  it('count days by the hotel\'s own date, not the browser\'s', () => {
    const lateUtc = new Date(Date.UTC(2026, 11, 26, 20, 30));          // 26 December 20:30 UTC is already the 27th in Karachi
    expect(hotelToday('Asia/Karachi', lateUtc)).toBe('2026-12-27');
    expect(hotelToday('UTC', lateUtc)).toBe('2026-12-26');
  });
  it('take the last days with today, across a month\'s end', () => {
    expect(lastDays(14, 'Asia/Karachi', new Date(Date.UTC(2026, 11, 5, 6)))).toEqual({ from: '2026-11-22', to: '2026-12-05' });
    expect(lastDays(1, 'Asia/Karachi', new Date(Date.UTC(2026, 11, 5, 6)))).toEqual({ from: '2026-12-05', to: '2026-12-05' });
  });
  it('show a share, or a dash with nothing to divide by', () => {
    expect(share(57.1)).toBe('57.1%'); expect(share(0)).toBe('0%'); expect(share(null)).toBe('—');
  });
});
