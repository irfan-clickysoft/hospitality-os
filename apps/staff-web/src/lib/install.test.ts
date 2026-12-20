import { describe, expect, it } from 'vitest';
import { platformOf } from './install.js';
import { scriptOf } from './update.js';

describe('which install steps to show', () => {
  it('iPhone and iPad (which says Macintosh but has a touch screen)', () => {
    expect(platformOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Mobile/15E148 Safari/604.1', 5)).toBe('ios');
    expect(platformOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1', 5)).toBe('ios');
    expect(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15', 5)).toBe('ios');
  });
  it('Android phones', () => {
    expect(platformOf('Mozilla/5.0 (Linux; Android 14; SM-A155F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36', 5)).toBe('android');
  });
  it('a computer, a Mac with no touch screen included', () => {
    expect(platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 0)).toBe('computer');
    expect(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36', 0)).toBe('computer');
  });
});

describe('spotting a new version', () => {
  it('reads the main script from a built page', () => {
    expect(scriptOf('<!doctype html><head><script type="module" crossorigin src="/assets/index-3f9a1c.js"></script><link rel="stylesheet" href="/assets/index-aa.css"></head>')).toBe('/assets/index-3f9a1c.js');
  });
  it('finds nothing in a page without one', () => {
    expect(scriptOf('<html><body>Bad gateway</body></html>')).toBeNull();
  });
});
