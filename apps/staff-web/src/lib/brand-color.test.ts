import { describe, expect, it } from 'vitest';
import { brandShades, contrast, tints } from './brand-color.js';

describe('a hotel’s colour on the guest page', () => {
  it('can always be read, whatever colour the hotel picked', () => {
    for (const c of ['#0b63c9', '#f4a259', '#ffcc00', '#ffffff', '#000000', '#e11d48', '#7fc8a9', '#808080', '#0a6c74', '#1d4e5f']) {
      const s = brandShades(c);
      expect(contrast(s.solid, s.onSolid), c).toBeGreaterThanOrEqual(4.5); expect(contrast(s.text, '#ffffff'), c).toBeGreaterThanOrEqual(4.5); expect(contrast(s.textDark, '#151c23'), c).toBeGreaterThanOrEqual(4.5);
      expect(contrast(s.text, tints(s.solid).light), c).toBeGreaterThanOrEqual(4.5); expect(contrast(s.textDark, tints(s.solid).dark), c).toBeGreaterThanOrEqual(4.5);
    }
  });
  it('is left alone when it can be read already, and falls back when there is none', () => {
    expect(brandShades('#0b63c9').solid).toBe('#0b63c9'); expect(brandShades(null).solid).toBe('#0b63c9'); expect(brandShades('blue').solid).toBe('#0b63c9');
  });
});
