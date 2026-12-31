import { ApiError, api } from '../api/client.js';

/** What the public booking page API answers (apps/api/src/booking-page). Amounts are decimal strings in the branch's currency. */
export interface Photo { kind: 'IMAGE' | 'VIDEO'; url: string; caption: string | null }
export interface Bilingual { en: string | null; ur: string | null }
export interface Policy { cancellation: string; noShow: string; deposit: string; /** The same in Urdu. */ ur?: { cancellation: string; noShow: string; deposit: string } }
export interface BranchPage {
  business: { name: string; address: string };
  branch: { code: string; name: string; city: string | null; address: string | null; phone: string | null; landline: string | null; whatsapp: string | null; mapsUrl: string | null;
    checkInTime: string; checkOutTime: string; currency: string; /** The hotel's own country. */ country?: string; color: string | null; logoUrl: string | null; photos: Photo[] };
  welcome: Bilingual; directBenefit: Bilingual | null;
  features: Array<{ name: string; nameUr: string | null; description: string | null; capacity: number | null; hours: string | null; media: Photo[] }>;
  rooms: Array<{ id: string; name: string; description: string | null; beds: string | null; sizeSqm: number | null; maxAdults: number; maxChildren: number; maxGuests: number;
    amenities: Array<{ en: string; ur: string | null; category: string | null }>; media: Photo[] }>;
  rules: { list: string[]; text: string | null }; terms: string | null; policy: Policy | null;
  booking: { firstDate: string; lastDate: string; maxRooms: number; maxNights: number; holdMinutes: number; sameDayUntil: string | null; payAtHotel: boolean;
    bankTransfer: { payWithinHours: number; onlyIfArrivalInDays: number } | null };
}
export interface Search { arrival: string; departure: string; adults: number; children: number; abroad: boolean }
export interface Offer {
  roomType: { id: string; name: string }; price: { name: string; meals: string }; roomsLeft: number; fewLeft: boolean;
  perNight: Array<{ date: string; amount: string }>; beforeTax: string; taxes: Array<{ name: string; percent: number; amount: string }>; tax: string; total: string;
  deposit: string | null; policy: Policy; pay: { atHotel: boolean; bankTransfer: boolean }; priceToken: string;
}
export interface Offers extends Search { nights: number; currency: string; offers: Offer[]; unavailable: { code: string; message: string } | null }
export interface Guest { fullName: string; phone: string; email: string; nationality: string; requests?: string; arrivalTime?: string; offers: boolean }
export interface Hold {
  token?: string; status: 'ACTIVE' | 'EXPIRED' | 'RELEASED' | 'CONVERTED' | 'CALL_BACK'; expiresAt: string; secondsLeft: number; currency: string;
  rooms: Array<{ roomType: { id: string; name: string }; price: { name: string; meals: string }; arrival: string; departure: string; adults: number; children: number; beforeTax: string; deposit: string | null }>;
  guest: (Omit<Guest, 'requests' | 'arrivalTime'> & { requests: string | null; arrivalTime: string | null }) | null;
  offersWords: { en: string; ur: string };
}
export interface Summary {
  currency: string; rooms: Array<{ lineNo: number; beforeTax: string; tax: string; total: string; taxes: Array<{ name: string; percent: number; amount: string }> }>;
  beforeTax: string; tax: string; total: string; priceChanged: { heldBeforeTax: string; message: string } | null;
  pay: { atHotel: { advance: string | null; payBy: string | null } | null; bankTransfer: { amount: string | null; /** When the transfer must arrive: the booking lapses then. */ payBy: string; payWithinHours: number; confirmedWhenPaid: boolean } | null };
}
export interface CallUs { status: 'CALL_US'; reference: string | null; phoneEnding: string | null; hotelPhone: string | null; message: string; replayed?: boolean }
export interface Booked {
  status: 'CONFIRMED' | 'AWAITING_TRANSFER' | string; confirmationNo: string; currency: string; replayed?: boolean;
  rooms: Array<{ roomType: string; arrival: string; departure: string; adults: number; children: number; beforeTax: string }>;
  advance: { amount: string; payBy: string | null; confirmsBooking: boolean;
    transferTo: { bank: string; branch: string | null; title: string; accountNumber: string | null; iban: string | null; reference: string } | null } | null;
  guestPage: string | null;
}
export type Pay = 'AT_HOTEL' | 'TRANSFER';

/**
 * What a page address of a business that is there answers when it takes no bookings (code NOT_ONLINE): the hotel's name, how to call its
 * branches (at a branch's address, that branch alone), and whether another branch takes bookings. Any other address only says NOT_FOUND.
 */
export interface NotOnline {
  business: string;
  branches: Array<{ name: string; city: string | null; phone: string | null; landline: string | null; whatsapp: string | null }>;
  elsewhere: boolean;
}
/** The page of all a business's branches (step 7): each branch's page as its own address gives it, and one search's answer at each. */
export interface BusinessPage { business: { name: string; address: string }; branches: BranchPage[] }
export interface BusinessOffers extends Search {
  nights: number;
  /** In the order of `branches`. `problem`: why this branch cannot take the search (a date past its year ahead, say); the others still answer. */
  branches: Array<{ code: string; found: Offers | null; problem: { code: string; message: string } | null }>;
}
/**
 * A random name this browser gives itself for the day, sent with each search so the branch can count how many people searched, not who:
 * phones behind one address (one Wi-Fi, or a mobile network that shares addresses) count as many. A new one each day; kept only in this
 * browser. Where the browser keeps nothing, one for as long as the page is open.
 */
let named: { day: string; id: string } | null = null;
export function visitName(now = new Date(), store: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage === 'undefined' ? null : localStorage): string {
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  try { const v = JSON.parse(store?.getItem('hos-visit') ?? 'null') as { day?: string; id?: string } | null; if (v?.day === day && /^[A-Za-z0-9_-]{16,64}$/.test(v.id ?? '')) return v.id!; } catch { /* nothing kept, or not readable */ }
  if (named?.day !== day) {
    const b = new Uint8Array(18); crypto.getRandomValues(b);
    named = { day, id: btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') };
  }
  try { store?.setItem('hos-visit', JSON.stringify(named)); } catch { /* private browsing: kept for this page only */ }
  return named.id;
}
const seen = () => ({ 'x-visit': visitName() });
const searchQuery = (s: Search) => new URLSearchParams({ arrival: s.arrival, departure: s.departure, adults: String(s.adults), children: String(s.children), abroad: s.abroad ? '1' : '0' });
/** Under /v1/public-business/<business>: the branches and one search. Rooms are then held at the branch's own address, with pageApi. */
export function businessApi(business: string) {
  const base = `/v1/public-business/${encodeURIComponent(business)}`;
  return {
    page: () => api<BusinessPage>('GET', base),
    offers: (s: Search) => api<BusinessOffers>('GET', `${base}/offers?${searchQuery(s)}`, undefined, seen()),
  };
}

/** The page's calls, all under /v1/public/<business>/<branch>. None needs a sign-in. */
export function pageApi(business: string, branch: string) {
  const base = `/v1/public/${encodeURIComponent(business)}/${encodeURIComponent(branch)}`;
  const hold = (token: string) => `${base}/holds/${encodeURIComponent(token)}`;
  return {
    page: () => api<BranchPage>('GET', base),
    offers: (s: Search) => api<Offers>('GET', `${base}/offers?${searchQuery(s)}`, undefined, seen()),
    /** One room per token: the same price twice holds two rooms of it. */
    hold: (tokens: string[]) => api<Hold & { token: string }>('POST', `${base}/holds`, { rooms: tokens.map((priceToken) => ({ priceToken })) }),
    read: (token: string) => api<Hold>('GET', hold(token)),
    release: (token: string) => api<void>('DELETE', hold(token)),
    details: (token: string, g: Guest) => api<(Hold & { summary: Summary }) | CallUs>('PATCH', `${hold(token)}/guest`, g),
    confirm: (token: string, pay: Pay, total: string, language: 'en' | 'ur') => api<(Booked & { replayed: boolean }) | CallUs>('POST', `${hold(token)}/confirm`, { pay, total, language }),
  };
}
export type PageApi = ReturnType<typeof pageApi>;

/**
 * The page as the branch's manager previews it inside the staff app, whatever the page's state: the same page and search, from the manager's
 * own preview routes (they need the staff sign-in), and no booking. Choosing a room answers PREVIEW: a test booking is made on the staff screen.
 */
export function previewApi(propertyId: string): PageApi {
  const base = `/v1/properties/${encodeURIComponent(propertyId)}/booking-page/preview`;
  const off = (): Promise<never> => Promise.reject(new ApiError(409, 'PREVIEW', 'Nothing can be booked in a preview.'));
  return {
    page: () => api<BranchPage>('GET', base),
    offers: (s: Search) => api<Offers>('GET', `${base}/offers?${searchQuery(s)}`),
    hold: off, read: off, release: () => Promise.resolve(), details: off, confirm: off,
  };
}
/** The property a preview is for, from `?preview=<id>`; null on the guests' page. */
export function previewOf(search: string): string | null {
  const p = new URLSearchParams(search).get('preview');
  return p && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p) ? p : null;
}
export const isCallUs = (x: object): x is CallUs => (x as CallUs).status === 'CALL_US';

/** The link in a booking email that stops offers: one press takes back every yes to offers the guest gave that business. */
export const stopOffers = (token: string) => api<{ stopped: true; business: string }>('POST', '/v1/public-offers/stop', { token });
