import { describe, expect, it } from 'vitest';
import { brandColor, cssText, wideTable } from './print.js';

describe('printed reports', () => {
  it('puts the branch and report names in the page foot as a safe CSS string', () => {
    expect(cssText('Sunset BnB Creek · Daily manager flash')).toBe('"Sunset BnB Creek · Daily manager flash"');
    expect(cssText('The "Grand" \\ Hotel')).toBe('"The \\"Grand\\" \\\\ Hotel"');
    expect(cssText('two\nlines')).toBe('"two lines"');
    expect(cssText('</style><script>')).not.toContain('<');
  });
  it('uses the branch colour only when it is a colour', () => {
    expect(brandColor('#0b63c9')).toBe('#0b63c9');
    expect(brandColor('#abc')).toBe('#abc');
    for (const bad of [null, undefined, '', 'red', '#12345', '#0b63c9; } body { display: none', 'url(x)']) expect(brandColor(bad)).toBe('#1d4e5f');
  });
  it('turns the paper sideways for a table of more than six columns', () => {
    expect(wideTable(6)).toBe(false);
    expect(wideTable(7)).toBe(true);
  });
});
