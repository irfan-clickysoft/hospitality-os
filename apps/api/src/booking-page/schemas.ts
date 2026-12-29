import { z } from 'zod';
import { patchOf } from '../common/validate.js';
import { businessDate, uuid } from '../property-setup/schemas.js';

export const STATES = ['OFF', 'TEST', 'ON', 'PAUSED'] as const;
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 18:00');
const words = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable();

/** A branch's booking page settings, as the manager sets them (docs/booking-page.md, step 1). */
const fields = z.object({
  state: z.enum(STATES),
  hiddenPlanIds: z.array(uuid).max(100),
  holdMinutes: z.number().int().min(5).max(30),
  payAtHotel: z.boolean(),
  bankTransfer: z.boolean(),
  transferHours: z.number().int().min(2).max(72),
  transferMinDays: z.number().int().min(1).max(30),
  sameDayUntil: time.nullable(),
  maxRooms: z.number().int().min(1).max(10),
  maxNights: z.number().int().min(1).max(60),
  unpaidSharePct: z.number().int().min(1).max(100),     // bookings with nothing paid, and open holds: at most this share of a room type's rooms a night (T2)
  welcome: words(600), welcomeUr: words(600),
  directBenefit: words(160), directBenefitUr: words(160),
});
/** Change some settings. `version` is the one read (0 while the branch has never saved any), so two managers cannot overwrite each other. */
export const ChangeSettings = patchOf(fields).extend({ version: z.number().int().min(0) }).strict();
export type ChangeSettingsT = z.output<typeof ChangeSettings>;

const flag = z.enum(['0', '1', 'true', 'false']).transform((v) => v === '1' || v === 'true');
/** One room's guests and the dates: what a visitor searches with. */
export const OfferSearch = z.object({
  arrival: businessDate, departure: businessDate,
  adults: z.coerce.number().int().min(1).max(10).default(2),
  children: z.coerce.number().int().min(0).max(10).default(0),
  abroad: flag.default(false),                      // a guest who is not from the hotel's own country: priced as a non-resident
}).strict();
export type OfferSearchT = z.output<typeof OfferSearch>;

/** A business's address and a branch's code, as they appear in /book/<business>/<branch>. */
export const PageAddress = z.object({ business: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/), branch: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/) });
