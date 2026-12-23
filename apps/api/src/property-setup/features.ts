import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseEnumPipe, ParseUUIDPipe, Patch, Post, Put, Req } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse, patchOf } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService, mediaUrl } from '../media/media.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const MAX_FEATURES = 40;
const MAX_PICTURES = 12;
const words = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable();

const Fields = z.object({
  name: z.string().trim().min(2).max(80), nameUr: words(80).default(null), description: words(600).default(null),
  capacity: z.number().int().min(1).max(2000).nullable().default(null), hours: words(80).default(null), shown: z.boolean().default(true),
}).strict();
const Change = patchOf(Fields).extend({ version: z.number().int() }).strict();
const Order = z.object({ ids: z.array(z.string().uuid()).max(MAX_FEATURES) }).strict();

/** What a picture is of: the branch itself, one of its common areas, or one room. */
export enum Of { branch = 'branch', feature = 'feature', room = 'room' }
const PatchPicture = z.object({ caption: z.string().max(160).nullable().optional(), makeFirst: z.boolean().optional() }).strict();

interface MediaRow { id: string; kind: 'IMAGE' | 'VIDEO'; file_name: string; content_type: string; size_bytes: string | bigint; caption: string | null; sort_order: number }
const picture = (tenantId: string, m: MediaRow) => ({ id: m.id, kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), contentType: m.content_type, sizeBytes: Number(m.size_bytes), caption: m.caption, sortOrder: m.sort_order });
export type PublicPicture = { kind: 'IMAGE' | 'VIDEO'; url: string; caption: string | null };

/** The branch's own pictures, its common areas with theirs, and those of the rooms given to the booking: what a guest's page shows. */
export async function forGuests(trx: Trx, propertyId: string, roomIds: string[]) {
  const tenantId = currentTenant().tenantId; const small = (m: MediaRow): PublicPicture => ({ kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), caption: m.caption });
  const features = await trx.selectFrom('property_feature').selectAll().where('property_id', '=', propertyId).where('shown', '=', true).orderBy('sort_order').orderBy('created_at').execute();
  const media = await trx.selectFrom('property_media').selectAll().where('property_id', '=', propertyId)
    .where((eb) => eb.or([eb('room_id', 'is', null), ...(roomIds.length ? [eb('room_id', 'in', roomIds)] : [])])).orderBy('sort_order').orderBy('created_at').execute();
  return {
    photos: media.filter((m) => !m.feature_id && !m.room_id).map(small),
    features: features.map((f) => ({ id: f.id, name: f.name, nameUr: f.name_ur, description: f.description, capacity: f.capacity, hours: f.hours, media: media.filter((m) => m.feature_id === f.id).map(small) })),
    ofRoom: (id: string) => media.filter((m) => m.room_id === id).map(small),
  };
}

@Injectable()
export class FeaturesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(MediaService) private readonly media: MediaService) {}

  private dto(f: { id: string; name: string; name_ur: string | null; description: string | null; capacity: number | null; hours: string | null; shown: boolean; version: number }) {
    return { id: f.id, name: f.name, nameUr: f.name_ur, description: f.description, capacity: f.capacity, hours: f.hours, shown: f.shown, version: f.version };
  }
  private async mustExist(trx: Trx, propertyId: string) {
    if (!(await trx.selectFrom('property').select('id').where('id', '=', propertyId).executeTakeFirst())) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
  }
  /** Two common areas of one branch cannot share a name; another branch may well have its own. */
  private named = (name: string) => (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw new ConflictException({ code: 'DUPLICATE', message: `This branch already has "${name}" on its list` });
    throw e;
  };

  async list(propertyId: string) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      await this.mustExist(trx, propertyId);
      const rows = await trx.selectFrom('property_feature').selectAll().where('property_id', '=', propertyId).orderBy('sort_order').orderBy('created_at').execute();
      const media = await trx.selectFrom('property_media').selectAll().where('property_id', '=', propertyId).where('feature_id', 'is not', null).orderBy('sort_order').orderBy('created_at').execute();
      return { items: rows.map((f) => ({ ...this.dto(f), media: media.filter((m) => m.feature_id === f.id).map((m) => picture(tenantId, m)) })) };
    });
  }

  async create(propertyId: string, i: z.output<typeof Fields>) {
    return this.tdb.tx(async (trx) => {
      await this.mustExist(trx, propertyId);
      const have = await trx.selectFrom('property_feature').select(({ fn }) => [fn.countAll<string>().as('n'), fn.max('sort_order').as('last')]).where('property_id', '=', propertyId).executeTakeFirstOrThrow();
      if (Number(have.n) >= MAX_FEATURES) throw new ConflictException({ code: 'LIMIT_REACHED', message: `A branch can list up to ${MAX_FEATURES} common areas and features` });
      const f = await trx.insertInto('property_feature').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, name: i.name, name_ur: i.nameUr, description: i.description, capacity: i.capacity, hours: i.hours, shown: i.shown,
        sort_order: (have.last ?? -1) + 1, created_by: currentTenant().actorId! }).returningAll().executeTakeFirstOrThrow().catch(this.named(i.name));
      await this.audit.record(trx, { action: 'property.feature_add', resourceType: 'property_feature', resourceId: f.id, propertyId, after: this.dto(f) });
      return this.dto(f);
    });
  }

  async update(propertyId: string, id: string, i: z.output<typeof Change>) {
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('property_feature').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
      if (!before) throw new NotFoundException({ code: 'NOT_FOUND', message: 'It is no longer on the list' });
      const set: Record<string, unknown> = { version: sql`version + 1` };
      for (const [k, col] of [['name', 'name'], ['nameUr', 'name_ur'], ['description', 'description'], ['capacity', 'capacity'], ['hours', 'hours'], ['shown', 'shown']] as const) if (i[k] !== undefined) set[col] = i[k];
      const after = await trx.updateTable('property_feature').set(set as never).where('id', '=', id).where('version', '=', i.version).returningAll().executeTakeFirst().catch(this.named(i.name ?? before.name));
      if (!after) throw new HttpException({ code: 'VERSION_CONFLICT', message: 'This record was changed by someone else. Reload and try again.' }, 412);
      await this.audit.record(trx, { action: 'property.feature_update', resourceType: 'property_feature', resourceId: id, propertyId, before: this.dto(before), after: this.dto(after) });
      return this.dto(after);
    });
  }

  async remove(propertyId: string, id: string) {
    const files = await this.tdb.tx(async (trx) => {
      const f = await trx.selectFrom('property_feature').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
      if (!f) throw new NotFoundException({ code: 'NOT_FOUND', message: 'It is no longer on the list' });
      const gone = await trx.deleteFrom('property_media').where('property_id', '=', propertyId).where('feature_id', '=', id).returning('file_name').execute();
      await trx.deleteFrom('property_feature').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'property.feature_remove', resourceType: 'property_feature', resourceId: id, propertyId, before: { ...this.dto(f), pictures: gone.length } });
      return gone.map((g) => g.file_name);
    });
    for (const f of files) await this.media.removePublic(f);
  }

  /** The order guests see them in. Anything not named keeps its place after those that are. */
  async order(propertyId: string, ids: string[]) {
    await this.tdb.tx(async (trx) => {
      const all = (await trx.selectFrom('property_feature').select('id').where('property_id', '=', propertyId).orderBy('sort_order').orderBy('created_at').execute()).map((r) => r.id);
      const next = [...ids.filter((x) => all.includes(x)), ...all.filter((x) => !ids.includes(x))];
      for (const [n, id] of next.entries()) await trx.updateTable('property_feature').set({ sort_order: n }).where('id', '=', id).where('property_id', '=', propertyId).execute();
      await this.audit.record(trx, { action: 'property.feature_order', resourceType: 'property', resourceId: propertyId, propertyId, after: { ids: next } });
    });
    return this.list(propertyId);
  }

  // ───────────────────────── pictures and videos ─────────────────────────
  /** The pictures of one thing, and that the thing is this branch's own: a room or a common area of another branch is not found. */
  private async of(trx: Trx, propertyId: string, of: Of, id: string) {
    const found = of === Of.branch ? id === propertyId && await trx.selectFrom('property').select('id').where('id', '=', id).executeTakeFirst()
      : await trx.selectFrom(of === Of.room ? 'room' : 'property_feature').select('id').where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: of === Of.room ? 'Room not found in this branch' : 'Not found in this branch' });
    const col = of === Of.room ? 'room_id' as const : 'feature_id' as const;
    return () => { const q = trx.selectFrom('property_media').selectAll().where('property_id', '=', propertyId); return (of === Of.branch ? q.where('feature_id', 'is', null).where('room_id', 'is', null) : q.where(col, '=', id)).orderBy('sort_order').orderBy('created_at'); };
  }
  private note(of: Of, id: string, propertyId: string) { return { resourceType: of === Of.branch ? 'property' : of === Of.room ? 'room' : 'property_feature', resourceId: id, propertyId }; }

  async pictures(propertyId: string, of: Of, id: string) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => ({ items: (await (await this.of(trx, propertyId, of, id))().execute()).map((m) => picture(tenantId, m)) }));
  }

  async addPicture(propertyId: string, of: Of, id: string, data: Buffer) {
    const tenantId = currentTenant().tenantId; const f = await this.media.storePublic(data);
    try {
      return await this.tdb.tx(async (trx) => {
        const have = await (await this.of(trx, propertyId, of, id))().execute();
        if (have.length >= MAX_PICTURES) throw new ConflictException({ code: 'MEDIA_LIMIT', message: `Up to ${MAX_PICTURES} pictures and videos` });
        const row = await trx.insertInto('property_media').values({ tenant_id: tenantId, property_id: propertyId, feature_id: of === Of.feature ? id : null, room_id: of === Of.room ? id : null, kind: f.kind, file_name: f.fileName, content_type: f.contentType,
          size_bytes: String(f.size), caption: null, sort_order: (have.at(-1)?.sort_order ?? -1) + 1, uploaded_by: currentTenant().actorId! }).returningAll().executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'property.media_add', ...this.note(of, id, propertyId), after: { mediaId: row.id, kind: f.kind, sizeBytes: f.size } });
        return picture(tenantId, row);
      });
    } catch (e) { await this.media.removePublic(f.fileName); throw e; }
  }

  async editPicture(propertyId: string, of: Of, id: string, mediaId: string, i: z.output<typeof PatchPicture>) {
    const tenantId = currentTenant().tenantId;
    return this.tdb.tx(async (trx) => {
      const rows = await this.of(trx, propertyId, of, id); const all = await rows().execute();
      if (!all.some((m) => m.id === mediaId)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Picture not found' });
      if (i.caption !== undefined) await trx.updateTable('property_media').set({ caption: i.caption?.trim() || null }).where('id', '=', mediaId).execute();
      if (i.makeFirst) for (const [n, x] of [mediaId, ...all.map((m) => m.id).filter((x) => x !== mediaId)].entries()) await trx.updateTable('property_media').set({ sort_order: n }).where('id', '=', x).execute();
      await this.audit.record(trx, { action: 'property.media_update', ...this.note(of, id, propertyId), after: { mediaId, ...i } });
      return picture(tenantId, (await rows().execute()).find((m) => m.id === mediaId)!);
    });
  }

  async removePicture(propertyId: string, of: Of, id: string, mediaId: string) {
    const file = await this.tdb.tx(async (trx) => {
      const m = (await (await this.of(trx, propertyId, of, id))().execute()).find((x) => x.id === mediaId);
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Picture not found' });
      await trx.deleteFrom('property_media').where('id', '=', mediaId).execute();
      await this.audit.record(trx, { action: 'property.media_remove', ...this.note(of, id, propertyId), after: { mediaId } });
      return m.file_name;
    });
    await this.media.removePublic(file);
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const ofPipe = () => new ParseEnumPipe(Of);

/** Each branch's common areas and features, and the pictures of the branch, its common areas and its rooms. */
@Controller('v1/properties/:propertyId')
export class FeaturesController {
  constructor(@Inject(FeaturesService) private readonly svc: FeaturesService) {}
  @Get('features') @RequirePermission('property.view', P)
  list(@Param('propertyId', uuid()) p: string) { return this.svc.list(p); }
  @Post('features') @RequirePermission('property.manage', P)
  create(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.svc.create(p, parse(Fields, body ?? {}) as z.output<typeof Fields>); }
  @Put('features/order') @RequirePermission('property.manage', P)
  order(@Param('propertyId', uuid()) p: string, @Body() body: unknown) { return this.svc.order(p, parse(Order, body ?? {}).ids); }
  @Patch('features/:id') @RequirePermission('property.manage', P)
  update(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.update(p, id, parse(Change, body ?? {}) as z.output<typeof Change>); }
  @Delete('features/:id') @RequirePermission('property.manage', P) @HttpCode(204)
  async remove(@Param('propertyId', uuid()) p: string, @Param('id', uuid()) id: string) { await this.svc.remove(p, id); }

  @Get('media/:of/:id') @RequirePermission('property.view', P)
  pictures(@Param('propertyId', uuid()) p: string, @Param('of', ofPipe()) of: Of, @Param('id', uuid()) id: string) { return this.svc.pictures(p, of, id); }
  @Post('media/:of/:id') @RequirePermission('property.manage', P)
  async add(@Param('propertyId', uuid()) p: string, @Param('of', ofPipe()) of: Of, @Param('id', uuid()) id: string, @Req() req: FastifyRequest) {
    const part = req.isMultipart() ? await req.file() : undefined;
    if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the picture or video as a file upload' });
    return this.svc.addPicture(p, of, id, await part.toBuffer());
  }
  @Patch('media/:of/:id/:mediaId') @RequirePermission('property.manage', P)
  edit(@Param('propertyId', uuid()) p: string, @Param('of', ofPipe()) of: Of, @Param('id', uuid()) id: string, @Param('mediaId', uuid()) m: string, @Body() body: unknown) { return this.svc.editPicture(p, of, id, m, parse(PatchPicture, body ?? {})); }
  @Delete('media/:of/:id/:mediaId') @RequirePermission('property.manage', P) @HttpCode(204)
  async drop(@Param('propertyId', uuid()) p: string, @Param('of', ofPipe()) of: Of, @Param('id', uuid()) id: string, @Param('mediaId', uuid()) m: string) { await this.svc.removePicture(p, of, id, m); }
}
