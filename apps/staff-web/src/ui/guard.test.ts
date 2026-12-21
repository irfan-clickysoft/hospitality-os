import { describe, expect, it } from 'vitest';
import { isStaleChunk } from './Guard.js';

describe('telling an out-of-date app from a broken screen', () => {
  it('a part of the app missing after an update (Chrome, Safari, Firefox)', () => {
    expect(isStaleChunk(new TypeError('Failed to fetch dynamically imported module: https://stay360.sunsetbb.com/assets/PropertyAdmin-CNAX2v08.js'))).toBe(true);
    expect(isStaleChunk(new TypeError('Importing a module script failed.'))).toBe(true);
    expect(isStaleChunk(new TypeError('error loading dynamically imported module: https://stay360.sunsetbb.com/assets/Rates-a1.js'))).toBe(true);
  });
  it('an ordinary mistake in a screen', () => {
    expect(isStaleChunk(new TypeError('s.data.map is not a function'))).toBe(false);
    expect(isStaleChunk(new TypeError("Cannot read properties of null (reading 'status')"))).toBe(false);
  });
});
