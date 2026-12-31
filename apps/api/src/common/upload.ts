import { BadRequestException, PayloadTooLargeException } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

/** The most a stored document (a bill, a payment slip, an ID card) may be: what MediaService.storePrivate accepts. */
export const MAX_DOCUMENT = 10 * 1024 * 1024;

/**
 * Reads the one file of an upload, and its text fields, into memory: never more than `maxBytes`.
 * The file is read only when this is called, so a route that must check who is asking does that first (a guest's booking link, for one):
 * an upload nobody may make is then refused without its body ever being held.
 */
export async function readUpload(req: FastifyRequest, maxBytes = MAX_DOCUMENT): Promise<{ data: Buffer; fields: Record<string, string>; name: string }> {
  if (!req.isMultipart()) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the file as an upload' });
  const tooLarge = () => new PayloadTooLargeException({ code: 'MEDIA_TOO_LARGE', message: `The file can be up to ${Math.round(maxBytes / 1024 / 1024)} MB` });
  try {
    const part = await req.file({ limits: { fileSize: maxBytes, files: 1, fields: 10, fieldSize: 4096 } });
    if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'No file was sent' });
    const fields: Record<string, string> = {}; for (const [k, v] of Object.entries(part.fields ?? {})) { const x = v as { value?: unknown }; if (x && typeof x.value === 'string') fields[k] = x.value; }
    const data = await part.toBuffer();
    if (part.file.truncated) throw tooLarge();
    return { data, fields, name: part.filename };
  } catch (e) {
    if ((e as { code?: string })?.code === 'FST_REQ_FILE_TOO_LARGE') throw tooLarge();
    throw e;
  }
}
