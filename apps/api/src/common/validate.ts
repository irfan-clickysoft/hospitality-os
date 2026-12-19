import { BadRequestException } from '@nestjs/common';
import { z, type ZodObject, type ZodOptional, type ZodRawShape, type ZodType } from 'zod';

/** Parses untrusted input with a Zod schema; failures become a uniform 400 listing every problem. */
export function parse<T>(schema: ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
  return r.data;
}

/**
 * The schema for changing some fields of a record: every field optional, and a field that was not sent stays out of the result.
 * Zod's own `.partial()` still fills in each field's default, so a change that sends only `{ active: false }` would also put every defaulted field back to its default.
 */
export function patchOf<T extends ZodRawShape>(s: ZodObject<T>): ZodObject<{ [K in keyof T]: ZodOptional<T[K]> }> {
  return z.object(Object.fromEntries(Object.entries(s.shape).map(([k, v]) => [k, ((v instanceof z.ZodDefault ? v.removeDefault() : v) as ZodType).optional()]))) as never;
}
