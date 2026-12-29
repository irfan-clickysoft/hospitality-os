import type { Locale } from '../../i18n/index.js';
import type { policyLines } from '../../desk/policy.js';
import type { HouseRule } from '../../lib/house-rules.js';
import type { PreState } from '../PreCheckin.js';
import type { ProblemsState } from '../Problems.js';
import type { RoomServiceState } from '../RoomService.js';

export interface Amt { amount: string; currency: string }
export interface Media { kind: 'IMAGE' | 'VIDEO'; url: string; caption: string | null }
export interface Room {
  id: string; roomType: { name: string; description: string | null; bedConfig: string | null; sizeSqm: string | null; maxOccupancy: number }; adults: number; children: number; arrival: string; departure: string; status: string;
  policy?: Parameters<typeof policyLines>[1]; roomNumber: string | null; floor: string | null; about: string | null; amenities: Array<{ en: string; ur: string | null; category: string }>; media: Media[];
}
export type Pricing = { billedTo: 'COMPANY'; company: string | null } | {
  billedTo: 'GUEST'; currency: string;
  /** the total in the guest's own currency, at the rate they were told when they booked (D6); the bill stays in `currency` */
  inCurrency?: { currency: string; rate: string; base: string; date: string; total: string; balance: string } | null;
  rooms: Array<{ ratePlan: string | null; mealPlan: string | null; includes?: string[]; excludes?: string[]; periods: Array<{ from: string; to: string; nights: number; rate: Amt; amount: Amt }>; subtotal: Amt; discount: Amt | null; total: Amt }>;
  roomTotal: Amt;
  /** extras booked with the stay (Phase 2, D1): an airport pick-up, a cake, late check-out */
  extras?: Array<{ name: string; kind: string; on: string; time: string | null; quantity: number; transfer?: { direction: 'ARRIVAL' | 'DEPARTURE'; flight: string | null; place: string | null }; amount: Amt }>; extrasTotal?: Amt;
  taxes: Array<{ name: string; ratePercent: number; amount: Amt }>; taxTotal: Amt; total: Amt; other: Amt | null; paid: Amt; checking: Amt | null; balance: Amt;
  deposit: { required: Amt; outstanding: Amt | null; received: boolean; dueBy: string | null; /** Held until it arrives: the booking lapses at dueBy without it. */ lapses?: boolean } | null;
};
export type PayState = 'RECEIVED' | 'CHECKING' | 'NOT_RECEIVED' | 'PAID_BACK' | 'PAYING_BACK' | 'NOT_ACCEPTED';
export interface PayItem {
  id: string; type: 'PAYMENT' | 'SLIP'; state: PayState; amount: Amt | null; on: string; method: string; reference: string | null; receiptNo: string | null;
  bank: { name: string; last4: string | null } | null; fromBank: string | null; reason: string | null; slips: Array<{ id: string; pdf: boolean }>;
}
/** The advance the hotel asked for online; or money of the guest's that has arrived and is being looked at. */
export type OnlinePay = { state: 'CHECKING' } | { state: 'DUE'; amount: Amt; payBy: string; zone: string; via: string; started: boolean; lastTryFailed: boolean; /** What the payment company insists on and the booking does not have. */ missing?: Array<'email' | 'phone'> };
export interface Payments { items: PayItem[]; checking: Amt | null; left: Amt }
export interface Closed { fee: Amt | null; paid: Amt; owed: Amt | null; refund: Amt | null }

export type ChangeKind = 'CHANGE_DATES' | 'ADD_ROOM' | 'REMOVE_ROOM' | 'CANCEL_BOOKING';
export const CHANGE_KINDS: readonly string[] = ['CHANGE_DATES', 'ADD_ROOM', 'REMOVE_ROOM', 'CANCEL_BOOKING'] satisfies ChangeKind[];
export type Ask = { kind: 'CHANGE_DATES'; arrival: string; departure: string; roomIds?: string[] } | { kind: 'ADD_ROOM'; roomTypeId: string; adults: number; children: number } | { kind: 'REMOVE_ROOM'; roomId: string } | { kind: 'CANCEL_BOOKING'; reason: string };
export interface Side { rooms: number; arrival: string | null; departure: string | null; nights: number; total: Amt; paid: Amt; balance: Amt }
export interface Figures { before: Side; after: Side; difference: Amt; fee: Amt | null; refund: Amt | null; anotherRoom: boolean }
export interface CanChange { dates: boolean; stayLonger: boolean; addRoom: boolean; removeRoom: boolean; cancel: boolean; blocked: 'BOOKED_ELSEWHERE' | 'COMPANY' | 'GROUP' | 'CLOSED' | null }

export interface Req {
  id: string; kind: string; neededOn: string | null; neededTime: string | null; flightNo: string | null; passengers: number | null; note: string | null; status: string; staffNote: string | null; createdAt: string;
  change: { ask: Ask; shown: Figures; askedAt: string; applied?: Figures } | null;
}
export interface StayInfo {
  callNumber: string | null; landline: string | null; whatsapp: string | null; address: string | null; mealTimes: string | null; parking: string | null; goodToKnow: string | null;
  wifi: Array<{ label: string | null; network: string; password: string | null }> | null; wifiAtCheckIn: boolean;
}
/** A common area or feature of the branch: a library, a meeting room for ten, parking. */
export interface Feature { id: string; name: string; nameUr: string | null; description: string | null; capacity: number | null; hours: string | null; media: Media[] }
export interface Slip { id: string; status: string; claimed: Amt | null; reference: string | null; rejectReason: string | null; submittedAt: string }
/** Phase 2, D3: checking in or out on this page, where the branch offers it; `why` says what is missing while it is not ready. */
export type SelfWhy = 'NOT_YET' | 'DETAILS' | 'DETAILS_CHECK' | 'ROOM' | 'PAY' | 'DESK';
export interface SelfStep { ready: boolean; why: SelfWhy | null; on?: string; from?: string; owed?: Amt }
export interface SelfService { checkIn: SelfStep | null; checkOut: SelfStep | null }
export interface OfferItem { id: string; lineId: string; kind: 'UPGRADE' | 'LATE_CHECKOUT' | 'EXTRA'; name: string; description: string | null; price: Amt; per: 'NIGHT' | 'STAY'; nights: number; total: Amt; withTax: boolean;
  day: string; untilTime: string | null; roomType: { name: string; description: string | null } | null; taken: boolean; open: boolean; why: string | null }
export interface Offers { items: OfferItem[] }
/** Phase 2, D3: what the page asks the guest about themselves (where the branch asks), and what it tells them before they leave. */
export interface About { options: Array<{ id: string; category: string; name: string; nameUr: string | null }>; chosen: string[]; occasions: Array<{ id?: string; kind: 'BIRTHDAY' | 'ANNIVERSARY' | 'OTHER'; month: number; day: number; note: string | null }> }
export interface Departure { date: string; time: string; text: string | null }
export interface Page {
  account: { code: string; business: string } | null; stay: StayInfo; preCheckin: PreState | null; roomService: RoomServiceState | null; problems: ProblemsState | null;
  property: { name: string; locale?: Locale | null; city: string | null; mapsUrl: string | null; checkInTime: string; checkOutTime: string; terms: string | null; color: string | null; logoUrl: string | null; footer: string | null; photos: Media[] }; features: Feature[];
  rules: { list: HouseRule[]; text: string | null; file: { pdf: boolean } | null }; change: CanChange;
  booking: { confirmationNo: string; status: string; guestName: string; arrival: string | null; departure: string | null; canRequest: boolean; specialRequests: string | null };
  feedback: { canGive: boolean; given: boolean }; pricing: Pricing | null; payments: Payments | null; onlinePayment: OnlinePay | null; closed: Closed | null; rooms: Room[]; requests: Req[];
  /** The branch's accounts by their last four digits; the one Finance chose for guests' transfers comes first, in full. */
  payInto: Array<{ id: string; bankName: string; title: string | null; last4: string | null; forTransfers?: true; accountNumber?: string | null; iban?: string | null }>; slips: Slip[];
  about?: About | null; departure?: Departure | null; selfService?: SelfService | null; offers?: Offers | null; loyalty?: Loyalty | null;
}

/** Phase 2, D9: the business's loyalty programme: the guest's membership, or joining where the business offers it here. */
export interface Loyalty {
  name: string; nameUr: string | null; terms: string | null; termsUr: string | null; canJoin: boolean;
  member: { memberNo: string; points: number; tier: { name: string; nameUr: string | null; benefits: Array<{ en: string; ur: string | null }> } } | null;
  earn?: Array<{ name: string; nameUr: string | null }>;                                         // how points are earned at this branch (D9 slice 2)
  rewards?: Array<{ name: string; nameUr: string | null; description: string | null; descriptionUr: string | null; points: number }>;   // what points can be spent on at this branch (D9 slice 3)
}
