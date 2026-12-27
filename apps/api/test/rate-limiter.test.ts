import { describe, expect, it } from 'vitest';
import { LIMITER_MAX_KEYS, RateLimiter } from '../src/identity/rate-limiter.js';

// The limiter every public address shares (docs/booking-page-security.md, T7): one caller's short window never clears another's long one, a
// flood of new keys cannot reset a counter that is refusing, and the map stays bounded.
describe('the rate limiter', () => {
  it('counts within the window and lets the call through again once the window has passed', () => {
    const l = new RateLimiter();
    expect([1, 2, 3].map((k) => l.allow('a', 3, 600_000, k))).toEqual([true, true, true]);
    expect(l.allow('a', 3, 600_000, 1000)).toBe(false);
    expect(l.allow('a', 3, 600_000, 600_002)).toBe(true);
  });

  it("keeps a 10-minute counter when the map is swept by a caller with a 1-minute window", () => {
    const l = new RateLimiter(); const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) l.allow('login:someone', 3, 600_000, t0);
    expect(l.allow('login:someone', 3, 600_000, t0)).toBe(false);
    for (let i = 0; i < LIMITER_MAX_KEYS / 2 + 10; i++) l.allow(`mcp:${i}`, 60, 60_000, t0 + 1);
    l.allow('mcp:sweep', 60, 60_000, t0 + 120_000);                         // a sweep two minutes on: the 1-minute keys go, the 10-minute one stays
    expect(l.size).toBeLessThan(LIMITER_MAX_KEYS / 2);
    expect(l.allow('login:someone', 3, 600_000, t0 + 120_001)).toBe(false);
  });

  it('never holds more than its bound, forgetting the keys used least recently, never one being refused right now', () => {
    const l = new RateLimiter(); const t0 = 5_000_000;
    for (let i = 0; i < 2; i++) l.allow('busy', 2, 600_000, t0);
    for (let i = 0; i < LIMITER_MAX_KEYS + 500; i++) { l.allow(`new:${i}`, 5, 600_000, t0); if (i % 1000 === 0) expect(l.allow('busy', 2, 600_000, t0)).toBe(false); }
    expect(l.size).toBeLessThanOrEqual(LIMITER_MAX_KEYS);
    expect(l.allow('busy', 2, 600_000, t0)).toBe(false);
  });
});
