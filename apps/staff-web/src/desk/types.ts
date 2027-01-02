export interface Amount { amount: string; currency: string }
export interface ListItem {
  reservationId: string; lineId: string; confirmationNo: string; status: string; reservationStatus: string; guest: { fullName: string; phone: string | null; vip: boolean };
  roomType?: { id: string; code: string; name: string }; arrival: string; departure: string; nights: number; adults: number; children: number; assignedRoom: string | null; agent?: { id: string; name: string } | null; source: string; atRisk: boolean;
  externalRef: string | null; total: Amount; deposit: { required: Amount; paid: Amount };
}
export interface Line {
  id: string; lineNo: number; status: string; roomType: { id: string; code: string; name: string }; ratePlan: { id: string; code: string; name: string }; arrival: string; departure: string; nights: number; adults: number; children: number; extraBeds: number; bedWish?: 'TWIN' | 'DOUBLE' | null; dayUse?: { from: string; to: string } | null;
  total: Amount; assignedRoom: { id: string; number: string } | null; allowedActions: string[]; version: number; nightPrices: Array<{ date: string; total: string; gross?: string; discount?: string }>;
  /** a group guest's booking of their own that carries on after the group (stayOn), or the group booking this one carries on from (continues) */
  stayOn?: LineLink | null; continues?: LineLink | null;
  /** what the rate includes, as it was booked (Phase 2, D1) */
  packages?: Array<{ name: string; exclusions: string[]; parts: Array<{ name: string; price: string; basis: string; rhythm: string }> }>;
}
export interface LineLink { reservationId: string; lineId: string; confirmationNo: string; status: string; arrival: string; departure: string }
export interface BookingAlert { id: string; moment: 'CHECK_IN' | 'CHECK_OUT'; message: string; createdAt: string; createdBy: string | null; doneAt: string | null; doneBy: string | null; removedAt: string | null; state: 'OPEN' | 'DONE' | 'REMOVED' }
export interface ReservationDetail {
  id: string; confirmationNo: string; status: string; source: string; channel: string; externalRef: string | null; companyId: string | null; residency: string; version: number;
  guest: { id: string; fullName: string; phone: string | null; email: string | null; nationality: string | null; vip: boolean };
  guarantee: { type: string; atRisk: boolean; deadline: string | null; depositRequired: Amount; depositPaid: Amount };
  optionExpiresAt: string | null; penalty: { amount: Amount; reason: string | null; waived: boolean; waivedAmount?: Amount; charged?: Amount; /** what is still charged for it on the bill, with tax */ onBill?: Amount }; notes: { internal: string | null; guest: string | null; specialRequests: string | null }; expectedArrival?: string | null; totalExTax: Amount; lines: Line[];
  /** the repeat stays it belongs to, and whether the desk keeps its check-out from running by itself (track J) */
  seriesId?: string | null; noAutoCheckOut?: boolean;
  /** the group this booking was made for, if any */
  group?: { id: string; code: string; name: string } | null;
  /** the market segment's code, and its name in both languages (null for an older booking that never had one) */
  marketSegment?: string | null; segment?: { code: string; name: string; nameUr: string | null } | null;
  /** the company the booking is for, by name */
  company?: { id: string; name: string } | null;
  /** the commission agent who brought the guest, if any */
  agent?: { id: string; name: string } | null;
  /** alerts still waiting: each pops up at check-in or at check-out until someone marks it done */
  alerts?: BookingAlert[];
  history: Array<{ at: string; action: string; from: string | null; to: string | null; reason: string | null; details?: { reservationId?: string; confirmationNo?: string; propertyId?: string; branch?: string; deposit?: string | null } | null }>;
}
export interface Posting { id: string; /** the room of the booking it is for; none for a charge on the booking as a whole */ lineId?: string | null; type: string; txnCode: string; description: string | null; amount: Amount; businessDate: string; reversed: boolean; paymentId: string | null; sourceType: string; /** what a line moved from another bill window began as; the same as sourceType otherwise */ origin?: string; parentId?: string | null; reversesId?: string | null; reason?: string | null }
export interface PaymentRow { id: string; kind: string; method: string; status: string; amount: Amount; /** paid in foreign cash (D6): what was handed over, the rate and the change given back */ foreign?: { currency: string; amount: Amount; rate: string; change: Amount } | null; /** finance rejected it and somebody still has to act: the same rule as the bell */ needsAction?: boolean; /** the guest paid it through a payment gateway: it can be refunded, not cancelled */ online?: boolean; reference: string | null; businessDate: string; refundOf: string | null; note?: string | null; voidReason?: string | null; voidedByName?: string | null; createdBy?: string; verifiedBy?: string | null; createdAt?: string; account?: { name: string; bankName: string | null; last4: string | null } | null }
export interface FolioView {
  reservationId: string; folio: { id: string; folioNo: string; status: string; closedAt?: string | null; balance: Amount } | null;
  projection: { unpostedDue: Amount; unpostedRemainingStay: Amount; balanceAfterDue: Amount; balanceAtEndOfStay: Amount; unpostedNights: number;
    /** what the bill is if every room still in the house leaves today: a guest leaving early is not charged for tonight */
    leavingTodayDue?: Amount; balanceLeavingToday?: Amount;
    /** each room still in the house by itself: what is on the bill for it, and the nights still to be added */
    rooms?: Array<{ lineId: string; charged: Amount; unpostedRemainingStay: Amount; leavingTodayDue: Amount;
      /** the day this guest leaves on if checked out now: a day after the business date while last night's audit has not been run. The choices are the days the guest may have left on, last first, with the nights each adds to the bill */
      leavesOn?: string; leaveChoices?: Array<{ date: string; nights: number; due: Amount }> }> };
  postings: Posting[]; payments: PaymentRow[];
  /** refunds and voids asked for on this bill (an older server sends none) */
  requests?: RefundRequest[];
  /** wrong lines the desk asked to have corrected (an older server sends none) */
  corrections?: BillCorrection[];
}
/** A wrong line on the bill that the desk asked to have corrected: a manager or finance approves it, and the bill changes then. */
export interface BillCorrection {
  id: string; no: string; status: 'REQUESTED' | 'DONE' | 'REJECTED' | 'CANCELLED'; reason: string;
  branch: { id: string; code: string; name: string }; reservationId: string | null; confirmationNo: string | null; folioId: string; folioNo: string; billOpen: boolean; guest: string | null; rooms: string | null;
  line: { id: string; description: string; amount: Amount; date: string; addedBy: string | null; addedAt: string; stands: boolean };
  /** the right amount; none when the line should not be on the bill at all */
  right: Amount | null;
  requestedBy: string | null; requestedAt: string; mine: boolean; decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
}
/** A refund or void the desk asked for: finance approves it before any money moves. */
export interface RefundRequest {
  id: string; no: string; kind: 'REFUND' | 'VOID'; status: 'REQUESTED' | 'APPROVED' | 'REJECTED' | 'CANCELLED' | 'DONE';
  amount: Amount; method: string | null; counterparty: string | null; reason: string;
  branch: { id: string; code: string; name: string }; reservationId: string | null; confirmationNo: string | null; folioId: string; folioNo: string; guest: string | null;
  payment: { id: string; method: string; amount: Amount; receiptNo: string | null; date: string };
  requestedBy: string | null; requestedAt: string; mine: boolean;
  decidedBy: string | null; decidedAt: string | null; decisionNote: string | null;
  doneBy: string | null; doneAt: string | null; reference: string | null; refundReceiptNo: string | null;
  /** finance's list only: what cancelling the payment would do now (a request to cancel that waits for an answer) */
  cancel?: CancelFacts;
}
/** What cancelling a payment would do now: whether it can be, whether the bill opens again, and the closed drawer its cash was counted in. */
export interface CancelFacts {
  can: boolean; why: 'NOT_VOIDABLE' | 'MOVED' | 'PAID_ONLINE' | 'HAS_REFUNDS' | 'REFUND_APPROVED' | 'SETTLED' | 'USE_REFUND' | 'OWN_DRAWER' | null; settledIn?: string | null; reopensBill: boolean; balanceAfter: Amount;
  drawer: { register: string; cashier: string; closedAt: string; reviewed: boolean; counted: Amount; difference: Amount; differenceAfter: Amount } | null;
}
export interface RackRoom {
  id: string; number: string; roomTypeId: string; floor: string | null; hkStatus: string; occupancy: string; readyToSell: boolean; arrivingToday: boolean; dueOutToday: boolean;
  /** who is checked in to the room now, even when their last night is over; `stays` holds the nights on screen */
  inHouse?: { reservationId: string; lineId: string; confirmationNo: string; guestName: string; departure: string } | null;
  stays: Array<{ lineId: string; reservationId: string; confirmationNo: string; guestName: string; vip: boolean; status: string; from: string; to: string; atRisk: boolean }>;
  blocks: Array<{ id: string; type: string; from: string; to: string; reason: string }>;
}
export interface RackData {
  businessDate: string; arrivalDate: string; from: string; to: string; days: string[];
  roomTypes: Array<{ id: string; code: string; name: string; availability: Array<{ date: string; sellable: number; reserved: number; held: number; available: number }> }>;
  rooms: RackRoom[]; unassigned: Array<{ lineId: string; reservationId: string; confirmationNo: string; roomTypeId: string; arrival: string; departure: string; status: string; guestName: string; atRisk: boolean }>;
  summary: { arrivals: { pending: number; checkedIn: number }; departures: { pending: number; checkedOut: number }; inHouse: number; overdueDepartures: number; noShowCandidates: number; atRisk: number;
    rooms: { total: number; occupied: number; vacantClean: number; vacantDirty: number; outOfOrder: number; outOfService: number } };
}
export const STATUS_TONE: Record<string, 'neutral' | 'clean' | 'cleaning' | 'dirty' | 'inspected' | 'warn'> = { OPTION: 'warn', CONFIRMED: 'inspected', CHECKED_IN: 'clean', CHECKED_OUT: 'neutral', CANCELLED: 'dirty', NO_SHOW: 'dirty' };
