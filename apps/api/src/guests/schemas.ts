import { z } from 'zod';
const phone = z.string().min(7).max(25).regex(/^[+(\d][\d\s\-()+]{5,24}$/, 'phone number');
const nationality = z.string().regex(/^[A-Za-z]{2}$/, 'two-letter country code like PK').transform((v) => v.toUpperCase());
const text = (max: number) => z.string().trim().max(max).nullish();
/** Where the guest lives. Every part is optional: region is the state, province or county. */
export const Address = z.object({ line: text(200), city: text(100), region: text(100), postalCode: text(20), country: nationality.nullish() }).strict();
export const CreateGuest = z.object({
  fullName: z.string().trim().min(2).max(160), phone: phone.nullish(), email: z.string().email().max(254).nullish(), nationality: nationality.nullish(),
  companyId: z.string().uuid().nullish(), designation: z.string().trim().min(2).max(80).nullish(), address: Address.nullish(),
  vip: z.boolean().default(false), notes: z.string().max(2000).nullish(), allowDuplicate: z.boolean().default(false),
});
export const UpdateGuest = z.object({
  fullName: z.string().trim().min(2).max(160).optional(), phone: phone.nullish(), email: z.string().email().max(254).nullish(), nationality: nationality.nullish(),
  vip: z.boolean().optional(), doNotRent: z.boolean().optional(), notes: z.string().max(2000).nullish(),
  /** The company the guest travels for, and their job there (Owner, CEO...). */
  companyId: z.string().uuid().nullish(), designation: z.string().trim().min(2).max(80).nullish(), address: Address.nullable().optional(), version: z.number().int(),
});
/** Local or foreign, seen from the hotel's own country (homeCountry()). A guest whose nationality is not known counts as local. */
export const residencyOf = (nationality: string | null | undefined, home: string): 'RESIDENT' | 'NON_RESIDENT' => (!nationality || nationality === home ? 'RESIDENT' : 'NON_RESIDENT');
