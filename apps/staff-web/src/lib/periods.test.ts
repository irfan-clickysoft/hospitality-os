import { describe, expect, it } from 'vitest';
import { rangeFor } from './periods.js';

describe('owner page periods', () => {
  it('counts from the business date, with weeks from Monday and whole calendar months', () => {
    const bd = '2026-12-10';                                                 // a Thursday
    expect(rangeFor('today', bd)).toEqual({ from: '2026-12-10', to: '2026-12-10' });
    expect(rangeFor('yesterday', bd)).toEqual({ from: '2026-12-09', to: '2026-12-09' });
    expect(rangeFor('thisWeek', bd)).toEqual({ from: '2026-12-07', to: '2026-12-10' });
    expect(rangeFor('lastWeek', bd)).toEqual({ from: '2026-11-30', to: '2026-12-06' });
    expect(rangeFor('thisMonth', bd)).toEqual({ from: '2026-12-01', to: '2026-12-10' });
    expect(rangeFor('lastMonth', bd)).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(rangeFor('custom', bd, { from: '2026-10-01', to: '2026-10-15' })).toEqual({ from: '2026-10-01', to: '2026-10-15' });
  });
  it('handles a Sunday, a Monday and January', () => {
    expect(rangeFor('thisWeek', '2026-12-13')).toEqual({ from: '2026-12-07', to: '2026-12-13' });   // Sunday ends the week
    expect(rangeFor('thisWeek', '2026-12-14')).toEqual({ from: '2026-12-14', to: '2026-12-14' });   // Monday starts it
    expect(rangeFor('lastMonth', '2027-01-05')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
  });
});
