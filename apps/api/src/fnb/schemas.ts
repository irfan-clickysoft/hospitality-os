import { z } from 'zod';
import { patchOf } from '../common/validate.js';
import { money } from '../folio/schemas.js';
import { uuid } from '../property-setup/schemas.js';

export const CreateItem = z.object({ category: z.string().trim().min(2).max(60), name: z.string().trim().min(2).max(120), nameUr: z.string().trim().max(120).nullish(), price: money, sortOrder: z.number().int().min(0).max(9999).default(0) });
export const UpdateItem = patchOf(CreateItem).extend({ active: z.boolean().optional(), version: z.number().int() });
/** One dish from the menu, as the guest wants it. */
export const MenuLine = z.object({ menuItemId: uuid, quantity: z.number().int().min(1).max(99).default(1), note: z.string().trim().max(160).nullish(), variantId: uuid.nullish(), modifierOptionIds: z.array(uuid).max(30).default([]), removed: z.array(z.string().trim().min(1).max(80)).max(30).default([]) });
const offName = z.string().trim().min(2).max(120);
/** A dish from the menu, or (from the kitchen only) something that is not on it, with its name and price. */
const Line = MenuLine.extend({ menuItemId: uuid.nullish(), name: offName.nullish(), price: money.nullish() })
  .refine((l) => (l.menuItemId ? !l.name && !l.price : !!l.name && !!l.price), { message: 'Choose a dish from the menu, or give the name and the price of something that is not on it', path: ['menuItemId'] });
export const CreateOrder = z.object({
  reservationRoomId: uuid, payDigitally: z.boolean().default(false), note: z.string().trim().max(300).nullish(),
  lines: z.array(Line).min(1).max(40),
});
/** Something the guest already had that is not on the menu: on the bill at once, or once it is approved. */
export const Charge = z.object({ reservationRoomId: uuid, name: offName, price: money.refine((v) => Number(v) > 0, 'The price must be more than zero'), quantity: z.number().int().min(1).max(99).default(1), payDigitally: z.boolean().default(false), note: z.string().trim().max(300).nullish() });
export const Cancel = z.object({ reason: z.string().trim().min(3).max(300) });
/** What became of an order that is still open when the guest leaves. */
export const AtCheckOut = z.discriminatedUnion('had', [z.object({ had: z.literal(true) }), z.object({ had: z.literal(false), reason: Cancel.shape.reason })]);
export const QueueQuery = z.object({ status: z.enum(['OPEN', 'DELIVERED', 'CANCELLED', 'ALL']).default('OPEN'), limit: z.coerce.number().int().min(1).max(200).default(100) });
export const MenuQuery = z.object({ all: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
