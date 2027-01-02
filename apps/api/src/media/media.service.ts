import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

export const MAX_IMAGE = 8 * 1024 * 1024;
export const MAX_VIDEO = 40 * 1024 * 1024;
export const MAX_PER_ROOM_TYPE = 12;
/** The widths a picture can be asked for in: a phone, a tablet or a wide phone, a computer. */
export const WIDTHS = [480, 960, 1600];
/** The side of a person's picture made small for a list, sharp on a phone's screen too. */
const FACE = 128;
const faceName = (fileName: string) => `.face-${fileName.split('.')[0]}.webp`;
const TYPES = { jpg: { type: 'image/jpeg', kind: 'IMAGE' }, png: { type: 'image/png', kind: 'IMAGE' }, webp: { type: 'image/webp', kind: 'IMAGE' }, mp4: { type: 'video/mp4', kind: 'VIDEO' }, webm: { type: 'video/webm', kind: 'VIDEO' } } as const;
type Ext = keyof typeof TYPES;

/** What the file really is, from its first bytes — the name and the browser's claim are not trusted. */
export function sniff(b: Buffer): Ext | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  if (b.toString('latin1', 4, 8) === 'ftyp') return 'mp4';
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  return null;
}

const dir = () => process.env.MEDIA_DIR ?? join(process.cwd(), 'data', 'media');
/** Absolute address of the public file route, for emails. Falls back to a relative path. */
const smallName = (fileName: string, w: number) => `.w${w}-${fileName.split('.')[0]}.webp`;
export const mediaUrl = (tenantId: string, fileName: string, base = process.env.PUBLIC_BASE_URL ?? '') => `${base.replace(/\/$/, '')}/v1/media/${tenantId}/${fileName}`;

@Injectable()
export class MediaService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private dto(tenantId: string, m: { id: string; kind: string; file_name: string; content_type: string; size_bytes: string; caption: string | null; sort_order: number }) {
    return { id: m.id, kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), contentType: m.content_type, sizeBytes: Number(m.size_bytes), caption: m.caption, sortOrder: m.sort_order };
  }

  async list(propertyId: string, roomTypeId: string) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('room_type_media').selectAll().where('property_id', '=', propertyId).where('room_type_id', '=', roomTypeId).orderBy('sort_order').orderBy('created_at').execute();
      return { items: rows.map((m) => this.dto(tenantId, m)) };
    });
  }

  async add(propertyId: string, roomTypeId: string, data: Buffer, caption: string | null) {
    const tenantId = currentTenant().tenantId;
    const ext = sniff(data);
    if (!ext) throw new BadRequestException({ code: 'MEDIA_TYPE_UNSUPPORTED', message: 'Use a JPG, PNG or WebP picture, or an MP4 or WebM video' });
    const { type, kind } = TYPES[ext];
    if (data.length > (kind === 'IMAGE' ? MAX_IMAGE : MAX_VIDEO)) throw new PayloadTooLargeException({ code: 'MEDIA_TOO_LARGE', message: kind === 'IMAGE' ? 'Pictures can be up to 8 MB' : 'Videos can be up to 40 MB' });
    const fileName = `${randomBytes(16).toString('hex')}.${ext}`;
    const folder = join(dir(), tenantId);
    // The row is written first so the room-type check and the count limit are enforced; the file is removed again if the transaction fails.
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, fileName), data, { flag: 'wx' });
    try {
      return await this.tdb.tx(async (trx) => {
        const rt = await trx.selectFrom('room_type').select('id').where('id', '=', roomTypeId).where('property_id', '=', propertyId).executeTakeFirst();
        if (!rt) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room type not found' });
        const have = await trx.selectFrom('room_type_media').select(({ fn }) => fn.countAll<string>().as('n')).where('room_type_id', '=', roomTypeId).executeTakeFirstOrThrow();
        if (Number(have.n) >= MAX_PER_ROOM_TYPE) throw new ConflictException({ code: 'MEDIA_LIMIT', message: `A room type can have up to ${MAX_PER_ROOM_TYPE} pictures and videos` });
        const last = await trx.selectFrom('room_type_media').select(({ fn }) => fn.max('sort_order').as('m')).where('room_type_id', '=', roomTypeId).executeTakeFirst();
        const row = await trx.insertInto('room_type_media').values({
          tenant_id: tenantId, property_id: propertyId, room_type_id: roomTypeId, kind, file_name: fileName, content_type: type, size_bytes: String(data.length),
          caption: caption?.trim() ? caption.trim().slice(0, 160) : null, sort_order: (last?.m ?? -1) + 1, uploaded_by: currentTenant().actorId!,
        }).returningAll().executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'room_type.media_add', resourceType: 'room_type', resourceId: roomTypeId, propertyId, after: { mediaId: row.id, kind, sizeBytes: data.length } });
        return this.dto(tenantId, row);
      });
    } catch (e) { await rm(join(folder, fileName), { force: true }); throw e; }
  }

  async update(propertyId: string, roomTypeId: string, id: string, i: { caption?: string | null; makeFirst?: boolean }) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('room_type_media').selectAll().where('id', '=', id).where('property_id', '=', propertyId).where('room_type_id', '=', roomTypeId).forUpdate().executeTakeFirst();
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Picture not found' });
      if (i.caption !== undefined) await trx.updateTable('room_type_media').set({ caption: i.caption?.trim() ? i.caption.trim().slice(0, 160) : null }).where('id', '=', id).execute();
      if (i.makeFirst) {
        const all = await trx.selectFrom('room_type_media').select('id').where('room_type_id', '=', roomTypeId).orderBy('sort_order').orderBy('created_at').execute();
        const order = [id, ...all.map((r) => r.id).filter((x) => x !== id)];
        for (const [n, mid] of order.entries()) await trx.updateTable('room_type_media').set({ sort_order: n }).where('id', '=', mid).execute();
      }
      await this.audit.record(trx, { action: 'room_type.media_update', resourceType: 'room_type', resourceId: roomTypeId, propertyId, after: { mediaId: id, ...i } });
      return this.dto(tenantId, (await trx.selectFrom('room_type_media').selectAll().where('id', '=', id).executeTakeFirstOrThrow()));
    });
  }

  async remove(propertyId: string, roomTypeId: string, id: string) {
    const tenantId = currentTenant().tenantId;
    const gone = await this.tdb.tx(async (trx) => {
      const m = await trx.deleteFrom('room_type_media').where('id', '=', id).where('property_id', '=', propertyId).where('room_type_id', '=', roomTypeId).returning('file_name').executeTakeFirst();
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Picture not found' });
      await this.audit.record(trx, { action: 'room_type.media_remove', resourceType: 'room_type', resourceId: roomTypeId, propertyId, after: { mediaId: id } });
      return m.file_name;
    });
    await this.drop(tenantId, gone);
  }

  /** Public read of one file: the name is 128 random bits, so possession of the link is the permission (the same way an emailed picture works). */
  /**
   * A picture made smaller for the screen it is shown on: phones take kilobytes instead of megabytes. Made on first use and kept beside the original (its name starts with a dot, so it is never
   * mistaken for an upload). Only the widths in WIDTHS exist, so nobody can fill the disk by asking for others. If it cannot be made, the original is served.
   */
  private async sized(tenantId: string, fileName: string, path: string, w: number) {
    const out = join(dir(), tenantId, smallName(fileName, w));
    const had = await stat(out).catch(() => null);
    if (had?.isFile()) return { path: out, size: had.size };
    try {
      const { default: sharp } = await import('sharp');
      const data = await sharp(path, { limitInputPixels: 60_000_000 }).rotate().resize({ width: w, withoutEnlargement: true }).webp({ quality: 78 }).toBuffer();
      const tmp = `${out}.${randomBytes(6).toString('hex')}`; await writeFile(tmp, data); await rename(tmp, out);
      return { path: out, size: data.length };
    } catch { return null; }
  }
  /** Removes a public file and the smaller copies made from it. */
  private async drop(tenantId: string, fileName: string) { for (const n of [fileName, ...WIDTHS.map((w) => smallName(fileName, w))]) await rm(join(dir(), tenantId, n), { force: true }); }
  async open(tenantId: string, fileName: string, width?: string) {
    if (!/^[0-9a-f-]{36}$/.test(tenantId) || !/^[0-9a-f]{32}\.(jpg|png|webp|mp4|webm)$/.test(fileName)) throw new NotFoundException();
    const path = join(dir(), tenantId, fileName);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) throw new NotFoundException();
    const ext = fileName.split('.')[1] as Ext;
    if (width && TYPES[ext].kind === 'IMAGE' && WIDTHS.includes(Number(width))) {
      const small = await this.sized(tenantId, fileName, path, Number(width));
      if (small) return { size: small.size, type: 'image/webp', stream: (range?: { start: number; end: number }) => createReadStream(small.path, range) };
    }
    return { size: st.size, type: TYPES[ext].type, stream: (range?: { start: number; end: number }) => createReadStream(path, range) };
  }

  /** Stores a picture or video for something shown to guests (a menu item): checked by its bytes, kept under an unguessable name, served by the public media route. */
  async storePublic(data: Buffer): Promise<{ fileName: string; kind: 'IMAGE' | 'VIDEO'; contentType: string; size: number }> {
    const ext = sniff(data);
    if (!ext) throw new BadRequestException({ code: 'MEDIA_TYPE_UNSUPPORTED', message: 'Use a JPG, PNG or WebP picture, or an MP4 or WebM video' });
    const { type, kind } = TYPES[ext];
    if (data.length > (kind === 'IMAGE' ? MAX_IMAGE : MAX_VIDEO)) throw new PayloadTooLargeException({ code: 'MEDIA_TOO_LARGE', message: kind === 'IMAGE' ? 'Pictures can be up to 8 MB' : 'Videos can be up to 40 MB' });
    const fileName = `${randomBytes(16).toString('hex')}.${ext}`;
    const folder = join(dir(), currentTenant().tenantId);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, fileName), data, { flag: 'wx' });
    return { fileName, kind, contentType: type, size: data.length };
  }
  async removePublic(fileName: string) { if (/^[0-9a-f]{32}\.(jpg|png|webp|mp4|webm)$/.test(fileName)) await this.drop(currentTenant().tenantId, fileName); }
  /** A picture that only signed-in staff may fetch (an account's QR code): same checks as room pictures, but kept out of the public folder and the public route. */
  async savePrivateImage(data: Buffer, maxBytes = 2 * 1024 * 1024): Promise<string> {
    const ext = sniff(data);
    if (!ext || TYPES[ext].kind !== 'IMAGE') throw new BadRequestException({ code: 'MEDIA_TYPE_UNSUPPORTED', message: 'Use a JPG, PNG or WebP picture' });
    if (data.length > maxBytes) throw new PayloadTooLargeException({ code: 'MEDIA_TOO_LARGE', message: `The picture can be up to ${Math.round(maxBytes / 1024 / 1024)} MB` });
    const fileName = `${randomBytes(16).toString('hex')}.${ext}`;
    const folder = join(dir(), currentTenant().tenantId, 'private');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, fileName), data, { flag: 'wx' });
    return fileName;
  }
  async readPrivate(fileName: string) {
    if (!/^[0-9a-f]{32}\.(jpg|png|webp)$/.test(fileName)) throw new NotFoundException();
    const data = await readFile(join(dir(), currentTenant().tenantId, 'private', fileName)).catch(() => null);
    if (!data) throw new NotFoundException();
    return { data, type: TYPES[fileName.split('.')[1] as Ext].type };
  }

  /** A bill or other private paper: a PDF, JPG, PNG or WebP of up to 10 MB, kept under a name nobody can guess in a folder the public route never serves. Opened only through a route that checks who is asking. */
  async storePrivate(data: Buffer, what = 'bill'): Promise<{ fileName: string; contentType: string; size: number }> {
    const pdf = data.length > 5 && data.toString('latin1', 0, 5) === '%PDF-';
    const ext = pdf ? 'pdf' : sniff(data);
    if (!ext || ext === 'mp4' || ext === 'webm') throw new BadRequestException({ code: 'MEDIA_TYPE_UNSUPPORTED', message: `Use a PDF, or a JPG, PNG or WebP picture of the ${what}` });
    if (data.length > 10 * 1024 * 1024) throw new PayloadTooLargeException({ code: 'MEDIA_TOO_LARGE', message: `The ${what} can be up to 10 MB` });
    const fileName = `${randomBytes(16).toString('hex')}.${ext}`;
    const folder = join(dir(), currentTenant().tenantId, 'private');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, fileName), data, { flag: 'wx' });
    return { fileName, contentType: ext === 'pdf' ? 'application/pdf' : TYPES[ext].type, size: data.length };
  }
  async openPrivate(fileName: string, small = false) {
    if (!/^[0-9a-f]{32}\.(pdf|jpg|png|webp)$/.test(fileName)) throw new NotFoundException();
    const path = join(dir(), currentTenant().tenantId, 'private', fileName);
    const st = await stat(path).catch(() => null);
    if (!st?.isFile()) throw new NotFoundException();
    const ext = fileName.split('.')[1]!;
    if (small && ext !== 'pdf') { const f = await this.face(path, join(dir(), currentTenant().tenantId, 'private', faceName(fileName))); if (f) return { size: f.length, type: 'image/webp', stream: () => Readable.from([f]) }; }
    return { size: st.size, type: ext === 'pdf' ? 'application/pdf' : TYPES[ext as Ext].type, stream: () => createReadStream(path) };
  }
  /** A small square copy of a private picture, made on first use and kept beside it. Null when it cannot be made: the picture itself is sent. */
  private async face(path: string, out: string): Promise<Buffer | null> {
    const had = await readFile(out).catch(() => null); if (had) return had;
    try {
      const { default: sharp } = await import('sharp');
      const data = await sharp(path, { limitInputPixels: 60_000_000 }).rotate().resize({ width: FACE, height: FACE, fit: 'cover' }).webp({ quality: 78 }).toBuffer();
      const tmp = `${out}.${randomBytes(6).toString('hex')}`; await writeFile(tmp, data); await rename(tmp, out);
      if (!(await stat(path).catch(() => null))) await rm(out, { force: true });      // the picture was removed meanwhile: no copy of it stays
      return data;
    } catch { return null; }
  }
  /** Removes a private file and the small copy made from it: the file first, so a copy being made just then sees that it is gone. */
  async removePrivate(fileName: string | null) {
    if (!fileName || !/^[0-9a-f]{32}\.(pdf|jpg|png|webp)$/.test(fileName)) return;
    for (const n of [fileName, faceName(fileName)]) await rm(join(dir(), currentTenant().tenantId, 'private', n), { force: true });
  }
}
