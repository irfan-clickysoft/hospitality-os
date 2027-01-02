import { z } from 'zod';
import { SourceCode } from '../reservations/sources.js';
import { normalizePhone } from '../guests/phone.js';

export const SaveMerchant = z.object({
  provider: z.enum(['PAYFAST']).default('PAYFAST'), environment: z.enum(['SANDBOX', 'LIVE']), merchantId: z.string().trim().min(1).max(80),
  /** Left out to keep the key already saved. */
  securedKey: z.string().trim().min(4).max(500).optional(),
  active: z.boolean().default(true),
}).strict();
/** No amount: the advance the booking still needs. */
export const CreateRequest = z.object({ amount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'an amount like 12000 or 12000.50').optional(), expiresInHours: z.number().int().min(1).max(336).optional() }).strict();
/** What the guest adds before paying, where the booking has none and the gateway insists. */
export const PayContact = z.object({
  email: z.string().trim().email().max(254).optional(),
  phone: z.string().max(40).transform((v, ctx) => normalizePhone(v) ?? (ctx.addIssue({ code: 'custom', message: 'a phone number' }), z.NEVER)).optional(),
}).strict();
export const Reviewed = z.object({ note: z.string().trim().min(3).max(500) }).strict();
/** Where a booking can come from for its guest to be asked by itself. Not walk-ins (they are at the desk) and not company bookings (the company pays). */
export const ASKABLE = SourceCode.refine((s) => !['WALK_IN', 'CORPORATE', 'CRS'].includes(s), 'a source whose guests pay themselves');
export const SaveRule = z.object({
  active: z.boolean(), sources: z.array(ASKABLE).max(60), email: z.boolean(), remindHours: z.number().int().min(1).max(72).nullable(),
  /** Needed to add an OTA: its terms may forbid asking its guests for money directly, so somebody has to have read them. */
  otaTermsRead: z.boolean().default(false),
}).strict().refine((r) => !r.active || r.sources.length > 0, { message: 'Choose at least one kind of booking', path: ['sources'] });
export const Told = z.object({ how: z.enum(['WHATSAPP', 'EMAIL', 'OTHER']), reminder: z.boolean().default(false) }).strict();
