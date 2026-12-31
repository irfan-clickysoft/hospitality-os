/** The booking page's small rules, apart from the screens so they can be tested on their own. */
import type { Booked, Offer, Search } from './api.js';

/** /book/<business>/<branch>, as the server reads it (PageAddress). Anything else is no page. */
export function addressOf(pathname: string): { business: string; branch: string } | null {
  const m = /^\/book\/([A-Za-z0-9][A-Za-z0-9-]{1,62})\/([A-Za-z0-9_-]{1,20})\/?$/.exec(pathname);
  return m ? { business: m[1]!.toLowerCase(), branch: m[2]!.toLowerCase() } : null;
}

/** /book/<business>: the page of all the business's branches whose page is on (step 7). /book/stop-offers is the link that stops offers, not a business. */
export function businessOf(pathname: string): string | null {
  const m = /^\/book\/([A-Za-z0-9][A-Za-z0-9-]{1,62})\/?$/.exec(pathname);
  const b = m?.[1]!.toLowerCase();
  return b && b !== 'stop-offers' ? b : null;
}

/**
 * On a hotel's own address, such as book.creekhotel.pk, the server names its business in <meta name="hos-business"> (page-html.ts):
 * its pages there are / (all branches), /<branch> and /stop-offers. Elsewhere they are under /book/.
 */
export const hotelOf = (doc: Pick<Document, 'querySelector'> = document): string | null => {
  const b = doc.querySelector('meta[name="hos-business"]')?.getAttribute('content') ?? '';
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(b) ? b : null;
};

/** Which page an address is: a branch's, all branches', the one that stops offers, or none. */
export type PageAt = { kind: 'branch'; business: string; branch: string } | { kind: 'business'; business: string } | { kind: 'stop' } | { kind: 'none' };
export function pageAt(pathname: string, hotel: string | null): PageAt {
  const path = pathname.replace(/\/+$/, '') || '/';
  if (path === (hotel ? '/stop-offers' : '/book/stop-offers')) return { kind: 'stop' };
  if (hotel) {
    if (path === '/') return { kind: 'business', business: hotel };
    const m = /^\/([A-Za-z0-9_-]{1,20})$/.exec(path);
    return m ? { kind: 'branch', business: hotel, branch: m[1]!.toLowerCase() } : { kind: 'none' };
  }
  const a = addressOf(pathname); if (a) return { kind: 'branch', ...a };
  const b = businessOf(pathname); return b ? { kind: 'business', business: b } : { kind: 'none' };
}
/** A branch's page, and the page of all branches, as links on the page: short on a hotel's own address. */
export const branchHref = (business: string, code: string, hotel: string | null = null) => (hotel ? `/${code.toLowerCase()}` : `/book/${business}/${code.toLowerCase()}`);
export const businessHref = (business: string, hotel: string | null = null) => (hotel ? '/' : `/book/${business}`);

/** What a link may carry for the first search: the hotel's website button sends the dates and guests the guest chose there. */
const SEARCH_KEYS = ['arrival', 'departure', 'adults', 'children', 'abroad'] as const;
const isDay = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) && new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);
/**
 * The search in a link (?arrival=2027-01-10&departure=2027-01-12&adults=2&children=1), or null when it has none or its dates are not dates.
 * A check-out not after the check-in becomes one night; a number of guests out of range, the usual two adults and no children.
 */
export function askedSearch(query: string): Search | null {
  const q = new URLSearchParams(query); const arrival = q.get('arrival') ?? ''; const departure = q.get('departure') ?? '';
  if (!isDay(arrival)) return null;
  const count = (k: string, lo: number, hi: number, d: number) => { const v = Number(q.get(k) ?? d); return Number.isInteger(v) && v >= lo && v <= hi ? v : d; };
  return { arrival, departure: isDay(departure) && departure > arrival ? departure : addDays(arrival, 1), adults: count('adults', 1, 20, 2), children: count('children', 0, 20, 0), abroad: q.get('abroad') === '1' };
}
/** The link's search taken out of the address, once used: a reload or a shared link then starts from what the guest last chose. `lang` and `preview` stay. */
export function withoutSearch(query: string): string {
  const q = new URLSearchParams(query); for (const k of SEARCH_KEYS) q.delete(k);
  const s = q.toString(); return s ? `?${s}` : '';
}
/** A link's guests, no more than the largest room takes: the guest then sees those rooms, and may choose two of them. */
export const withinRooms = (s: Search, rooms: Array<{ maxAdults: number; maxChildren: number }>): Search =>
  ({ ...s, adults: Math.min(s.adults, Math.max(1, ...rooms.map((r) => r.maxAdults))), children: Math.min(s.children, Math.max(0, ...rooms.map((r) => r.maxChildren))) });
/** A search a page can take: its check-in within the dates the page sells. */
export const fits = (s: Search | null | undefined, b: { firstDate: string; lastDate: string }): s is Search => !!s && s.arrival >= b.firstDate && s.arrival <= b.lastDate;

export const addDays = (d: string, n: number): string => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
export const nightsBetween = (a: string, b: string): number => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The first search the page offers: the first date it takes, for one night, two adults. */
export const firstSearch = (firstDate: string): Search => ({ arrival: firstDate, departure: addDays(firstDate, 1), adults: 2, children: 0, abroad: false });

/** Why a search cannot be sent as it is, or null. */
export function searchProblem(s: Search, maxNights: number): 'badDates' | 'tooLong' | null {
  if (!s.arrival || !s.departure || s.departure <= s.arrival) return 'badDates';
  if (nightsBetween(s.arrival, s.departure) > maxNights) return 'tooLong';
  return null;
}

/** "14:05": minutes and seconds left on the hold. */
export function clockText(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
/** A screen reader hears the time left only now and then, not every second: at whole minutes from 5 down, and once under a minute. */
export function announcement(seconds: number): { minutes: number } | 'ending' | null {
  const s = Math.ceil(seconds);
  if (s <= 0) return null;
  if (s === 59) return 'ending';
  if (s % 60 === 0 && s / 60 <= 5) return { minutes: s / 60 };
  return null;
}

/** The offers grouped by room, cheapest first in each, rooms in the order of their cheapest price. */
export function byRoom(offers: Offer[]): Array<{ roomTypeId: string; name: string; offers: Offer[] }> {
  const out: Array<{ roomTypeId: string; name: string; offers: Offer[] }> = [];
  for (const o of offers) {
    const g = out.find((x) => x.roomTypeId === o.roomType.id);
    if (g) g.offers.push(o); else out.push({ roomTypeId: o.roomType.id, name: o.roomType.name, offers: [o] });
  }
  return out;
}
/** How many rooms of one price may be chosen: as many as are left, and no more than one booking may take. */
export const roomChoices = (o: Offer, maxRooms: number): number[] => Array.from({ length: Math.max(1, Math.min(o.roomsLeft, maxRooms)) }, (_, i) => i + 1);
/** One price token for each room: the same price twice holds two rooms of it. */
export const holdTokens = (o: Offer, rooms: number): string[] => Array.from({ length: rooms }, () => o.priceToken);

/** The mobile number as the server reads it: 7 to 15 digits once spaces and dashes are gone. */
export function phoneOk(raw: string): boolean {
  if (!/^[+(\d][\d\s\-()+]{5,24}$/.test(raw.trim())) return false;
  let d = raw.replace(/[^\d+]/g, ''); d = d.startsWith('+') ? d.slice(1) : d; d = d.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^0\d{10}$/.test(d)) d = `92${d.slice(1)}`;
  return d.length >= 7 && d.length <= 15;
}
export const emailOk = (raw: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(raw.trim());

/** The numbers a guest can ring: the mobile, else the landline. With `both`, the landline as well, where it is another number than the mobile. */
export function callNumbers(b: { phone: string | null; landline: string | null }, both = false): string[] {
  const dial = (n: string) => n.replace(/[^\d+]/g, ''); const first = b.phone ?? b.landline;
  if (!first) return [];
  return both && b.phone && b.landline && dial(b.landline) !== dial(b.phone) ? [b.phone, b.landline] : [first];
}

/** Where the guest's own booking page is, from the answer's link (#/b/<token>): the staff app's page, at the site's root. */
/** The guest's own booking page, in the staff app: the API gives it in full once the booking page has an address of its own (site.ts there). */
export const guestPageHref = (link: string): string => (/^https?:\/\//.test(link) ? link : `/${link.startsWith('#') ? link : `#${link}`}`);

/**
 * What the page keeps in this browser tab, so a reload or a slip of the thumb does not lose the hold or the booking:
 * the hold's token while it lasts, then the booking's answer. Nothing is kept once the tab is closed.
 */
export interface Kept { hold?: string; search?: Search; booked?: Booked; /** The page of all branches was opened in this tab: a branch's page offers the way back. */ seen?: boolean }
/** Where the page of all branches keeps its last search, beside each branch's: no branch code has a star. */
export const ALL = '*';
const keyOf = (business: string, branch: string) => `hos.book.${business}.${branch}`;
export function kept(business: string, branch: string): Kept {
  try { const v = sessionStorage.getItem(keyOf(business, branch)); return v ? (JSON.parse(v) as Kept) : {}; } catch { return {}; }
}
export function keep(business: string, branch: string, k: Kept): void {
  try { if (k.hold || k.booked || k.search || k.seen) sessionStorage.setItem(keyOf(business, branch), JSON.stringify(k)); else sessionStorage.removeItem(keyOf(business, branch)); } catch { /* private mode: the page still works, a reload starts again */ }
}
