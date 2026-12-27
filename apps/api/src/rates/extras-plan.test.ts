import { describe, expect, it } from 'vitest';
import { chargeDays, chargeNight } from './extras-plan.js';

describe('the night an extra is charged with', () => {
  it('is its own night, the last night for the day the guest leaves, and the first night for a day before the stay', () => {
    expect(chargeNight('2026-11-06', '2026-11-05', '2026-11-08')).toBe('2026-11-06');
    expect(chargeNight('2026-11-08', '2026-11-05', '2026-11-08')).toBe('2026-11-07');
    expect(chargeNight('2026-11-04', '2026-11-05', '2026-11-08')).toBe('2026-11-05');
  });
});

describe('the nights a fixed charge charges', () => {
  const nights = ['2026-11-05', '2026-11-06', '2026-11-07'];
  it('charges a nightly charge from its first night to its last, or to the end of the stay', () => {
    expect(chargeDays({ frequency: 'NIGHTLY', start_date: '2026-11-06', end_date: null }, nights)).toEqual(['2026-11-06', '2026-11-07']);
    expect(chargeDays({ frequency: 'NIGHTLY', start_date: '2026-11-05', end_date: '2026-11-06' }, nights)).toEqual(['2026-11-05', '2026-11-06']);
  });
  it('charges a one-off charge once, on its night, and never loses it when the stay is moved', () => {
    expect(chargeDays({ frequency: 'ONCE', start_date: '2026-11-06', end_date: null }, nights)).toEqual(['2026-11-06']);
    expect(chargeDays({ frequency: 'ONCE', start_date: '2026-11-01', end_date: null }, nights)).toEqual(['2026-11-05']);           // the stay now starts later
    expect(chargeDays({ frequency: 'ONCE', start_date: '2026-11-09', end_date: null }, nights, '2026-11-07')).toEqual(['2026-11-07']); // the stay was shortened
    expect(chargeDays({ frequency: 'ONCE', start_date: '2026-11-07', end_date: null }, nights.slice(0, 2), '2026-11-07')).toEqual([]);  // its night has not come yet
    expect(chargeDays({ frequency: 'ONCE', start_date: '2026-11-06', end_date: null }, [])).toEqual([]);
  });
});
