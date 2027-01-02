import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { visitName, type BranchPage, type BusinessPage, type Offer } from './api.js';
import { limitsOf } from './Business.js';
import { addressOf, announcement, askedSearch, branchHref, businessHref, businessOf, byRoom, callNumbers, hotelOf, pageAt, clockText, emailOk, firstSearch, fits, guestPageHref, holdTokens, phoneOk, roomChoices, searchProblem, withinRooms, withoutSearch } from './flow.js';
import { firstLocale, say } from './locale.js';
import { en, troubleKey, ur } from './words.js';

const here = dirname(fileURLToPath(import.meta.url));
const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('the booking page’s words', () => {
  it('Urdu has exactly the English keys, each filled in, in Urdu, with the same {placeholders}', () => {
    expect(Object.keys(ur).sort()).toEqual(Object.keys(en).sort());
    for (const [k, v] of Object.entries(ur)) {
      const e = (en as Record<string, string>)[k]!;
      expect(v.trim(), k).not.toBe('');
      if (!['taxLine', 'roomsOf', 'iban'].includes(k)) expect(v, `${k} is still English`).not.toBe(e);
      expect(placeholders(v), k).toEqual(placeholders(e));
    }
  });
  it('every refusal the public routes can send has the guest’s own words, never the general "try again"', () => {
    const api = resolve(here, '../../../api/src/booking-page');
    const src = ['holds.ts', 'confirm.ts', 'booking-page.service.ts', 'booking-page.controller.ts'].map((f) => readFileSync(resolve(api, f), 'utf8')).join('\n');
    const codes = new Set([...src.matchAll(/fail\(\d{3}, '([A-Z_]+)'/g), ...src.matchAll(/code: '([A-Z_]+)'/g)].map((m) => m[1]!));
    // the staff's own settings screen, not the guest's page
    for (const staff of ['NO_WAY_TO_PAY', 'ACCOUNT_NOT_USABLE', 'BRANCH_NOT_LIVE', 'NO_PUBLIC_PRICE', 'NOT_A_PUBLIC_PRICE', 'VERSION_CONFLICT']) codes.delete(staff);
    for (const c of [...codes]) if (c.startsWith('WEB_')) codes.delete(c);   // Selling online items of the Setup check (step 6), not refusals
    codes.add('SOLD_OUT');
    expect(codes.size).toBeGreaterThan(15);
    const known = new Set(['NOT_FOUND', 'NOT_ONLINE']);         // no page, or one taking no bookings (their own screens), or a hold that has gone (the "ended" screen)
    for (const c of codes) if (!known.has(c)) expect(troubleKey(c), c).not.toBe('generic');
    expect(troubleKey('OFFLINE')).toBe('offline'); expect(troubleKey('RATE_LIMITED')).toBe('busy'); expect(troubleKey('HOLDS_TODAY')).toBe('e.HOLDS_TODAY'); expect(troubleKey('BOOKINGS_TODAY')).toBe('e.BOOKINGS_TODAY'); expect(troubleKey('SOMETHING_NEW')).toBe('generic');
  });
  it('fills in placeholders and keeps a missing one visible', () => {
    expect(say('en', 'nightsN', { n: 3 })).toBe('3 nights');
    expect(say('ur', 'nightsN', { n: 3 })).toBe('3 راتیں');
    expect(say('en', 'results')).toBe('Rooms for {dates}');
  });
  it('opens in Urdu from the link, the last choice, or the phone’s language, in that order', () => {
    expect(firstLocale('?lang=ur', 'en', ['en-GB'])).toBe('ur');
    expect(firstLocale('', 'ur', ['en-GB'])).toBe('ur');
    expect(firstLocale('', null, ['ur-PK', 'en'])).toBe('ur');
    expect(firstLocale('?lang=xx', null, ['en-US'])).toBe('en');
  });
});

describe('the page’s own download', () => {
  // the guest downloads only the booking page: none of the staff app's dictionary, styles or screens may be reached from its entry
  it('reaches nothing of the staff app', () => {
    const seen = new Set<string>(); const todo = [resolve(here, 'main.tsx')];
    while (todo.length) {
      const f = todo.pop()!; if (seen.has(f)) continue; seen.add(f);
      for (const m of readFileSync(f, 'utf8').matchAll(/^import [^'"]*['"](\.[^'"]+)['"]/gm)) {
        const p = resolve(dirname(f), m[1]!); const file = [p, p.replace(/\.js$/, '.ts'), p.replace(/\.js$/, '.tsx')].find((x) => existsSync(x) && !x.endsWith('.js'));
        if (file) todo.push(file); else if (p.endsWith('.css')) seen.add(p);
      }
    }
    const rel = [...seen].map((f) => f.slice(resolve(here, '..').length + 1)).sort();
    expect(rel.filter((f) => f.startsWith('i18n/') || f.startsWith('desk/') || f.startsWith('shell/') || f.startsWith('screens/') || f === 'state.tsx')).toEqual([]);
    expect(rel.filter((f) => f.endsWith('.css'))).toEqual(['book/book.css']);
    expect(rel.filter((f) => !f.startsWith('book/'))).toEqual(['api/client.ts', 'lib/brand-color.ts', 'lib/confirmation.ts', 'lib/countries.ts', 'lib/format.ts', 'lib/maps.ts', 'pages/guest/icons.tsx']);
  });
  // the server writes what a shared link shows into this file (apps/api/src/booking-page/page-html.ts, writeInto): these are the places it writes
  it('keeps the places the server writes into: the html tag, the title and the end of the head, once each', () => {
    const html = readFileSync(resolve(here, '../../book.html'), 'utf8');
    for (const mark of [/<html lang="en" dir="ltr">/g, /<title>[^<]*<\/title>/g, /<\/head>/g]) expect(html.match(mark), String(mark)).toHaveLength(1);
  });
});

const offer = (x: Partial<Offer> & { id: string; total: string }): Offer => ({
  roomType: { id: x.id, name: x.id }, price: { name: 'Standard', meals: 'BREAKFAST' }, roomsLeft: x.roomsLeft ?? 3, fewLeft: false, perNight: [], beforeTax: x.total, taxes: [], tax: '0.00', total: x.total,
  deposit: null, policy: { cancellation: '', noShow: '', deposit: '' }, pay: { atHotel: true, bankTransfer: false }, priceToken: x.priceToken ?? `tok-${x.id}-${x.total}`,
});

describe('the booking page’s rules', () => {
  it('reads /book/<business>/<branch>, and nothing else', () => {
    expect(addressOf('/book/sunset/creek')).toEqual({ business: 'sunset', branch: 'creek' });
    expect(addressOf('/book/Sunset/CREEK/')).toEqual({ business: 'sunset', branch: 'creek' });
    for (const bad of ['/book/sunset', '/book/sunset/creek/x', '/book/-x/creek', '/book/sunset/cr eek', '/booking/sunset/creek', '/']) expect(addressOf(bad), bad).toBeNull();
  });
  it('reads /book/<business> as the page of all its branches; the link that stops offers is not a business', () => {
    expect(businessOf('/book/Sunset')).toBe('sunset'); expect(businessOf('/book/sunset/')).toBe('sunset');
    for (const bad of ['/book/stop-offers', '/book/sunset/creek', '/book/-x', '/book/', '/']) expect(businessOf(bad), bad).toBeNull();
  });
  it('on a hotel’s own address, reads / as all branches, /<branch> as one, and /stop-offers; /book/ addresses are no page there', () => {
    expect(pageAt('/', 'creekhotel')).toEqual({ kind: 'business', business: 'creekhotel' });
    expect(pageAt('/Creek/', 'creekhotel')).toEqual({ kind: 'branch', business: 'creekhotel', branch: 'creek' });
    expect(pageAt('/stop-offers', 'creekhotel')).toEqual({ kind: 'stop' });
    for (const none of ['/book/creekhotel/creek', '/book/creekhotel', '/creek/x', '/cr eek', '/book/stop-offers']) expect(pageAt(none, 'creekhotel'), none).toEqual({ kind: 'none' });
    // on the system's own address, as before
    expect(pageAt('/book/sunset/creek', null)).toEqual({ kind: 'branch', business: 'sunset', branch: 'creek' });
    expect(pageAt('/book/sunset', null)).toEqual({ kind: 'business', business: 'sunset' });
    expect(pageAt('/book/stop-offers/', null)).toEqual({ kind: 'stop' });
    for (const none of ['/', '/creek', '/stop-offers']) expect(pageAt(none, null), none).toEqual({ kind: 'none' });
  });
  it('writes its own links short on a hotel’s own address, and under /book/ elsewhere', () => {
    expect(branchHref('creekhotel', 'CREEK', 'creekhotel')).toBe('/creek'); expect(businessHref('creekhotel', 'creekhotel')).toBe('/');
    expect(branchHref('sunset', 'CREEK', null)).toBe('/book/sunset/creek'); expect(businessHref('sunset', null)).toBe('/book/sunset');
  });
  it('knows a hotel’s own address only by the server’s mark, and only a business name in it', () => {
    const doc = (content: string | null) => ({ querySelector: () => (content === null ? null : { getAttribute: () => content }) }) as unknown as Pick<Document, 'querySelector'>;
    expect(hotelOf(doc('creekhotel'))).toBe('creekhotel');
    for (const bad of [null, '', 'Creek Hotel', '-x', '"><script>', 'a'.repeat(64)]) expect(hotelOf(doc(bad)), String(bad)).toBeNull();
  });
  it('takes the dates and guests a link brings (the hotel’s website button), and drops them from the address once used', () => {
    expect(askedSearch('?arrival=2027-01-10&departure=2027-01-12&adults=3&children=1')).toEqual({ arrival: '2027-01-10', departure: '2027-01-12', adults: 3, children: 1, abroad: false });
    // a check-out not after the check-in is one night; numbers out of range are the usual two adults and no children
    expect(askedSearch('?arrival=2027-01-10&departure=2027-01-10&adults=0&children=x&abroad=1')).toEqual({ arrival: '2027-01-10', departure: '2027-01-11', adults: 2, children: 0, abroad: true });
    expect(askedSearch('?arrival=2027-01-10')).toMatchObject({ departure: '2027-01-11', adults: 2 });
    for (const bad of ['', '?lang=ur', '?arrival=2027-02-30', '?arrival=10/01/2027', '?arrival=2027-1-10']) expect(askedSearch(bad), bad).toBeNull();
    expect(withoutSearch('?arrival=2027-01-10&departure=2027-01-12&adults=2&children=0&abroad=1&lang=ur')).toBe('?lang=ur');
    expect(withoutSearch('?arrival=2027-01-10&adults=2')).toBe('');
    expect(withinRooms(askedSearch('?arrival=2027-01-10&adults=6&children=3')!, [{ maxAdults: 2, maxChildren: 1 }, { maxAdults: 3, maxChildren: 0 }])).toMatchObject({ adults: 3, children: 1 });
    const page = { firstDate: '2026-12-27', lastDate: '2027-12-27' };
    expect([fits(askedSearch('?arrival=2026-12-26'), page), fits(askedSearch('?arrival=2026-12-27'), page), fits(askedSearch('?arrival=2027-12-28'), page), fits(null, page)]).toEqual([false, true, false, false]);
  });
  it('searches all branches within the widest of their limits', () => {
    const branch = (firstDate: string, lastDate: string, maxNights: number, maxAdults: number) => ({ booking: { firstDate, lastDate, maxNights, maxRooms: 4, holdMinutes: 15, sameDayUntil: '20:00', payAtHotel: true, bankTransfer: null }, rooms: [{ maxAdults, maxChildren: 1 }] }) as unknown as BranchPage;
    const l = limitsOf({ business: { name: 'Sunset', address: 'sunset' }, branches: [branch('2026-12-28', '2027-12-27', 14, 2), branch('2026-12-27', '2027-12-28', 30, 4)] } as BusinessPage);
    expect(l.booking).toMatchObject({ firstDate: '2026-12-27', lastDate: '2027-12-28', maxNights: 30, sameDayUntil: null });
    expect(l.rooms.map((r) => r.maxAdults)).toEqual([2, 4]);
  });
  it('starts with the first date the page takes, one night, two adults; and refuses dates the wrong way round or too long a stay', () => {
    expect(firstSearch('2026-12-30')).toEqual({ arrival: '2026-12-30', departure: '2026-12-31', adults: 2, children: 0, abroad: false });
    expect(searchProblem({ ...firstSearch('2026-12-30'), departure: '2026-12-30' }, 30)).toBe('badDates');
    expect(searchProblem({ ...firstSearch('2026-12-30'), departure: '2027-02-01' }, 30)).toBe('tooLong');
    expect(searchProblem(firstSearch('2026-12-30'), 30)).toBeNull();
  });
  it('counts the hold down in minutes and seconds, and speaks only at whole minutes from 5 and once under a minute', () => {
    expect(clockText(900)).toBe('15:00'); expect(clockText(61.2)).toBe('1:02'); expect(clockText(-3)).toBe('0:00');
    expect(announcement(300)).toEqual({ minutes: 5 }); expect(announcement(60)).toEqual({ minutes: 1 }); expect(announcement(59)).toBe('ending');
    expect(announcement(360)).toBeNull(); expect(announcement(299)).toBeNull(); expect(announcement(0)).toBeNull();
  });
  it('groups prices by room, keeping the cheapest-first order; offers as many rooms as are left, up to the page’s limit; one token a room', () => {
    const g = byRoom([offer({ id: 'std', total: '100.00' }), offer({ id: 'dlx', total: '150.00' }), offer({ id: 'std', total: '120.00' })]);
    expect(g.map((x) => [x.roomTypeId, x.offers.map((o) => o.total)])).toEqual([['std', ['100.00', '120.00']], ['dlx', ['150.00']]]);
    expect(roomChoices(offer({ id: 'a', total: '1', roomsLeft: 2 }), 3)).toEqual([1, 2]);
    expect(roomChoices(offer({ id: 'a', total: '1', roomsLeft: 9 }), 3)).toEqual([1, 2, 3]);
    expect(holdTokens(offer({ id: 'a', total: '1', priceToken: 'T' }), 2)).toEqual(['T', 'T']);
  });
  it('checks a mobile number as the server does', () => {
    for (const ok of ['0300 1234567', '(773) 555-0123', '+92 300 1234567', '0092-300-1234567', '+44 20 7946 0958']) expect(phoneOk(ok), ok).toBe(true);
    for (const bad of ['+12 345', 'abc', '', '12', '0300 12345678901234567']) expect(phoneOk(bad), bad).toBe(false);
    expect(emailOk('a@b.pk')).toBe(true); expect(emailOk('a@b')).toBe(false); expect(emailOk('a b@c.com')).toBe(false);
  });
  it('rings the mobile, or the landline where there is no mobile; the page that takes no bookings gets both, once each', () => {
    const mobile = '+92 333 7725555', landline = '+92 21 33391758';
    expect(callNumbers({ phone: mobile, landline })).toEqual([mobile]);
    expect(callNumbers({ phone: null, landline })).toEqual([landline]);
    expect(callNumbers({ phone: null, landline: null }, true)).toEqual([]);
    expect(callNumbers({ phone: mobile, landline }, true)).toEqual([mobile, landline]);
    expect(callNumbers({ phone: mobile, landline: null }, true)).toEqual([mobile]);
    expect(callNumbers({ phone: null, landline }, true)).toEqual([landline]);
    expect(callNumbers({ phone: mobile, landline: '+923337725555' }, true), 'the same number written another way').toEqual([mobile]);
  });
  it('sends the guest to their own booking page at the site’s root', () => {
    expect(guestPageHref('#/b/abc')).toBe('/#/b/abc');
    expect(guestPageHref('https://stay360.sunsetbb.com/#/b/abc')).toBe('https://stay360.sunsetbb.com/#/b/abc');   // from the page's own address
  });
});

describe('the name a browser gives itself for the day (step 9)', () => {
  const box = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); }, m }; };
  it('keeps one name all day, a new one the next day, and only letters the server accepts', () => {
    const b = box();
    const a = visitName(new Date(2026, 10, 2, 9), b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(visitName(new Date(2026, 10, 2, 23, 59), b)).toBe(a);
    const next = visitName(new Date(2026, 10, 3, 0, 1), b);
    expect(next).not.toBe(a); expect(next).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(JSON.parse(b.m.get('hos-visit')!)).toEqual({ day: '2026-11-3', id: next });
  });
  it('keeps a name for the open page where the browser keeps nothing', () => {
    const none = { getItem: () => { throw new Error('private'); }, setItem: () => { throw new Error('private'); } };
    const a = visitName(new Date(2026, 10, 4, 9), none);
    expect(visitName(new Date(2026, 10, 4, 10), none)).toBe(a);
    expect(visitName(new Date(2026, 10, 4, 10), null)).toBe(a);
  });
});
