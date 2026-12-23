import { z } from 'zod';

export const SaveMerchant = z.object({
  provider: z.enum(['PAYFAST']).default('PAYFAST'), environment: z.enum(['SANDBOX', 'LIVE']), merchantId: z.string().trim().min(1).max(80),
  /** Left out to keep the key already saved. */
  securedKey: z.string().trim().min(4).max(500).optional(),
  active: z.boolean().default(true),
}).strict();
/** No amount: the advance the booking still needs. */
export const CreateRequest = z.object({ amount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'an amount like 12000 or 12000.50').optional(), expiresInHours: z.number().int().min(1).max(336).optional() }).strict();
export const Reviewed = z.object({ note: z.string().trim().min(3).max(500) }).strict();
