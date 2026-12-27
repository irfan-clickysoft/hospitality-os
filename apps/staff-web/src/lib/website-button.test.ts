import { describe, expect, it } from 'vitest';
import { websiteButton } from './website-button.js';

const base = { url: 'https://stay.example/book/sunset/creek', name: 'Sunset Creek', lang: 'en' as const, adults: 3, children: 2, color: '#0f4c5c' };
/** The fields' names in order, and each select's options as "n" or "n*" when chosen. */
const fields = (html: string) => [...html.matchAll(/<(input|select)[^>]*name="(\w+)"[^>]*>(.*?)(?:<\/select>|$)/gm)]
  .map((m) => [m[2], m[1] === 'select' ? [...m[3]!.matchAll(/<option( selected)?>(\d+)<\/option>/g)].map((o) => `${o[2]}${o[1] ? '*' : ''}`).join(' ') : /type="(\w+)"/.exec(m[0])![1]]);

describe('the button for a hotel’s own website', () => {
  it('is a plain form to the page: dates, the guests a room takes, and the button; nothing that runs', () => {
    const html = websiteButton(base);
    expect(html).not.toMatch(/<script|<iframe|javascript:|\son\w+=/i);
    expect(html).toContain('<form action="https://stay.example/book/sunset/creek" method="get" target="_top" lang="en" dir="ltr"');
    expect(fields(html)).toEqual([['arrival', 'date'], ['departure', 'date'], ['adults', '1 2* 3'], ['children', '0* 1 2']]);
    expect(html).toMatch(/<button type="submit" style="[^"]*background:#0f4c5c;color:#ffffff[^"]*">See prices and book<\/button>\n<\/form>$/);
    expect(html.split('\n')[0]).toBe('<!-- Booking button: Sunset Creek. Paste it where the button should be on your website; it needs nothing else. -->');
  });

  it('in Urdu reads right to left and opens the page in Urdu; with no room for children, asks only for adults', () => {
    const html = websiteButton({ ...base, lang: 'ur', adults: 1, children: 0 });
    expect(html).toContain('lang="ur" dir="rtl"');
    expect(fields(html)).toEqual([['arrival', 'date'], ['departure', 'date'], ['adults', '1*'], ['lang', 'hidden']]);
    expect(html).toContain('<input type="hidden" name="lang" value="ur">');
    expect(html).toContain('>قیمتیں دیکھیں اور بُک کریں</button>');
  });

  it('keeps a strange name or address from breaking out of its place', () => {
    const html = websiteButton({ ...base, name: 'A --> <b>B</b>', url: 'https://stay.example/book/x?"><script>' });
    expect(html.split('\n')[0]).toBe('<!-- Booking button: A - bB/b. Paste it where the button should be on your website; it needs nothing else. -->');
    expect(html).toContain('action="https://stay.example/book/x?&quot;&gt;&lt;script&gt;"');
    expect(html).not.toContain('<script>');
  });
});
