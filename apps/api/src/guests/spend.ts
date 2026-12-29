/**
 * What a guest spent, the same everywhere it is counted: the profile's "stays and spending" (A4) and the loyalty points earned on spend (D9).
 * Charges, discounts, adjustments and their reversals count; money paid, deposits, and amounts moved between bills do not.
 */
export const SPEND: Record<string, string> = { ROOM: 'ROOM', ROOM_EXTRAS: 'ROOM', ROOM_DISCOUNT: 'ROOM', FNB: 'FOOD', FNB_DIGITAL: 'FOOD', LAUNDRY: 'LAUNDRY', TRANSPORT_OWNED: 'TRANSPORT', TRANSPORT_THIRDPARTY: 'TRANSPORT', HALL: 'HALL' };
// money moved, not spent, and tax: the same codes the night audit and the management report leave out of revenue (a paid-out is cash handed out for the guest)
export const NOT_SPEND = ['DEPOSIT', 'DEPOSIT_APPLIED', 'GROUP_TRANSFER', 'GROUP_TRANSFER_IN', 'GROUP_TRANSFER_OUT', 'GROUP_TRANSFER_BACK', 'BRANCH_TRANSFER_IN', 'BRANCH_TRANSFER_OUT', 'AR_TRANSFER', 'OTA_TRANSFER', 'TAX', 'PAID_OUT'];
/** The codes of the room itself: the night, its extras and its discount. */
export const ROOM_CODES = Object.keys(SPEND).filter((k) => SPEND[k] === 'ROOM');
