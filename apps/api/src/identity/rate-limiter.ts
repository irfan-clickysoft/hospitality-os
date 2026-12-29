import { Injectable } from '@nestjs/common';

/** Keys kept at most; past this, the keys used least recently are forgotten first. */
export const LIMITER_MAX_KEYS = 100_000;
const SWEEP_EVERY_MS = 10_000;

/**
 * In-process sliding-window limiter — a first line of defence only. Production adds WAF rate rules and a shared (Redis) limiter,
 * because this one is per-instance. Account lockout (database-backed) is the authoritative brute-force control.
 *
 * Each key keeps its own window, so a caller with a short window never clears another's longer one. Keys whose window has passed are swept
 * at most once every 10 seconds, so no single call pays for a sweep under a flood of new keys; and the map never holds more than
 * LIMITER_MAX_KEYS keys: the least recently used go first, while a key that is being refused stays, since every call moves it to the end.
 */
@Injectable()
export class RateLimiter {
  private readonly hits = new Map<string, { windowMs: number; times: number[] }>();
  private lastSweep = 0;
  /** Returns true if the call is allowed (and records it). */
  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const recent = (this.hits.get(key)?.times ?? []).filter((t) => now - t < windowMs);
    this.hits.delete(key);                                    // set again below, at the end: the map stays in order of last use
    const ok = recent.length < limit;
    if (ok) recent.push(now);
    this.hits.set(key, { windowMs, times: recent });
    if (this.hits.size > LIMITER_MAX_KEYS / 2 && now - this.lastSweep >= SWEEP_EVERY_MS) this.sweep(now);
    while (this.hits.size > LIMITER_MAX_KEYS) this.hits.delete(this.hits.keys().next().value as string);
    return ok;
  }
  /** How many keys are kept (for tests). */
  get size(): number { return this.hits.size; }
  private sweep(now: number): void {
    this.lastSweep = now;
    for (const [k, v] of this.hits) if (v.times.every((t) => now - t >= v.windowMs)) this.hits.delete(k);
  }
}
