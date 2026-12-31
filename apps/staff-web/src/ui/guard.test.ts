import { describe, expect, it } from 'vitest';
import { isStaleChunk, mayReload } from './Guard.js';

describe('telling an out-of-date app from a broken screen', () => {
  it('a part of the app missing after an update (Chrome, Safari, Firefox)', () => {
    expect(isStaleChunk(new TypeError('Failed to fetch dynamically imported module: https://stay360.sunsetbb.com/assets/PropertyAdmin-CNAX2v08.js'))).toBe(true);
    expect(isStaleChunk(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleChunk(new TypeError('error loading dynamically imported module: https://stay360.sunsetbb.com/assets/Rates-a1.js'))).toBe(true);
    expect(isStaleChunk(new TypeError("'text/html' is not a valid JavaScript MIME type for module script 'https://stay360.sunsetbb.com/assets/PropertyAdmin-Bqw4CP3G.js'."))).toBe(true);
  });
  it('reloads by itself once, not for ever', () => {
    const kept = new Map<string, string>(); const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } };
    expect(mayReload(1_000_000, store)).toBe(true); expect(mayReload(1_005_000, store)).toBe(false); expect(mayReload(1_100_000, store)).toBe(true);
    expect(mayReload(1_000_000, null)).toBe(false);
  });
  it('an ordinary mistake in a screen', () => {
    expect(isStaleChunk(new TypeError('s.data.map is not a function'))).toBe(false);
    expect(isStaleChunk(new TypeError("Cannot read properties of null (reading 'status')"))).toBe(false);
  });
});
