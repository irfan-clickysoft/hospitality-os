import { Body, Controller, Get, HttpException, Inject, Injectable, Param, Patch, Post, Query } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/**
 * Market segments (Phase 1, A1). Each business keeps its own list. A new business starts with this one; a manager can rename a segment,
 * add one or switch one off, but never delete it, so old bookings and reports keep their names.
 */
export const STANDARD_SEGMENTS = [
  { code: 'LEISURE', name: 'Individual / leisure', nameUr: 'انفرادی / سیاحت', sortOrder: 10 },
  { code: 'CORPORATE', name: 'Corporate', nameUr: 'کارپوریٹ', sortOrder: 20 },
  { code: 'GOVERNMENT', name: 'Government', nameUr: 'سرکاری', sortOrder: 30 },
  { code: 'GROUP', name: 'Group', nameUr: 'گروپ', sortOrder: 40 },
  { code: 'OTA', name: 'Online travel agency', nameUr: 'آن لائن ٹریول ایجنسی', sortOrder: 50 },
  { code: 'TRAVEL_AGENT', name: 'Travel agent', nameUr: 'ٹریول ایجنٹ', sortOrder: 60 },
  { code: 'LONG_STAY', name: 'Long stay', nameUr: 'طویل قیام', sortOrder: 70 },
  { code: 'COMPLIMENTARY', name: 'Complimentary or house use', nameUr: 'مفت یا ہوٹل کا اپنا استعمال', sortOrder: 80 },
] as const;

/** Puts the standard list in place for a business that has none of it yet (a new business). Codes it already has are left alone. */
export async function seedStandardSegments(trx: Trx, tenantId: string) {
  await trx.insertInto('market_segment').values(STANDARD_SEGMENTS.map((s) => ({ tenant_id: tenantId, code: s.code, name: s.name, name_ur: s.nameUr, sort_order: s.sortOrder })))
    .onConflict((oc) => oc.doNothing()).execute();
}

/**
 * The segment a booking gets when the desk does not choose one: a group booking is a group, a booking for a company is corporate,
 * an OTA booking is an OTA one, an agent's booking is the agent's, and anything else is an individual guest.
 */
export function defaultSegment(b: { source: string; companyId?: string | null; group?: boolean }): string {
  if (b.group) return 'GROUP';
  if (b.companyId || b.source === 'CORPORATE') return 'CORPORATE';
  if (b.source.startsWith('OTA_')) return 'OTA';
  if (b.source === 'TRAVEL_AGENT') return 'TRAVEL_AGENT';
  return 'LEISURE';
}

/** A code for a new segment, made from its name: CONFERENCE_DELEGATES. */
export function codeFrom(name: string): string {
  let c = name.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 30).replace(/_+$/, '');
  if (!/^[A-Z]/.test(c)) c = c ? `S_${c}`.slice(0, 30) : '';
  return c.length >= 2 ? c : 'SEGMENT';
}

const name = z.string().trim().min(2).max(60);
const nameUr = z.string().trim().max(60).transform((v) => v || null).nullish();
export const CreateSegment = z.object({ name, nameUr, code: z.string().regex(/^[A-Z][A-Z0-9_]{1,29}$/, 'Use capital letters, digits and _ (CONFERENCE)').optional(), sortOrder: z.number().int().min(0).max(10000).optional() }).strict();
export const UpdateSegment = z.object({ name: name.optional(), nameUr, active: z.boolean().optional(), sortOrder: z.number().int().min(0).max(10000).optional() }).strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one thing');
const ListQuery = z.object({ all: z.enum(['true', 'false']).optional() });

const view = (r: { code: string; name: string; name_ur: string | null; active: boolean; sort_order: number }) => ({ code: r.code, name: r.name, nameUr: r.name_ur, active: r.active, sortOrder: r.sort_order });
const unique = (e: unknown) => (e as { code?: string })?.code === '23505';

@Injectable()
export class SegmentsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  list(all: boolean) {
    return this.tdb.tx(async (trx) => {
      let q = trx.selectFrom('market_segment').select(['code', 'name', 'name_ur', 'active', 'sort_order']).orderBy('sort_order').orderBy('name');
      if (!all) q = q.where('active', '=', true);
      return { items: (await q.execute()).map(view) };
    });
  }

  create(i: z.infer<typeof CreateSegment>) {
    return this.tdb.tx(async (trx) => {
      let code = i.code ?? codeFrom(i.name);
      if (!i.code) {
        const taken = new Set((await trx.selectFrom('market_segment').select('code').where('code', 'like', `${code.slice(0, 27)}%`).execute()).map((r) => r.code));
        for (let n = 2; taken.has(code) && n < 100; n++) code = `${codeFrom(i.name).slice(0, 27)}_${n}`;
      }
      try {
        const r = await trx.insertInto('market_segment').values({ tenant_id: currentTenant().tenantId, code, name: i.name, name_ur: i.nameUr ?? null, sort_order: i.sortOrder ?? 100 })
          .returning(['code', 'name', 'name_ur', 'active', 'sort_order']).executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'segment.create', resourceType: 'market_segment', resourceId: code, after: view(r) });
        return view(r);
      } catch (e) {
        if (unique(e)) throw err(409, 'SEGMENT_EXISTS', 'There is already a segment with this name or code');
        throw e;
      }
    });
  }

  update(code: string, i: z.infer<typeof UpdateSegment>) {
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('market_segment').select(['code', 'name', 'name_ur', 'active', 'sort_order']).where('code', '=', code).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such segment');
      const m: Record<string, unknown> = { updated_at: new Date() };
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr; if (i.active !== undefined) m.active = i.active; if (i.sortOrder !== undefined) m.sort_order = i.sortOrder;
      if (i.active === false && before.active) {
        const left = await trx.selectFrom('market_segment').select((eb) => eb.fn.countAll<string>().as('n')).where('active', '=', true).where('code', '<>', code).executeTakeFirstOrThrow();
        if (Number(left.n) === 0) throw err(409, 'LAST_SEGMENT', 'Keep at least one segment switched on');
      }
      try {
        const r = await trx.updateTable('market_segment').set(m as never).where('code', '=', code).returning(['code', 'name', 'name_ur', 'active', 'sort_order']).executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'segment.update', resourceType: 'market_segment', resourceId: code, before: view(before), after: view(r) });
        return view(r);
      } catch (e) {
        if (unique(e)) throw err(409, 'SEGMENT_EXISTS', 'There is already a segment with this name');
        throw e;
      }
    });
  }

  /**
   * The segment a new booking gets. One the desk chose must be on the list and switched on. Otherwise it is filled in from the booking
   * (see `defaultSegment`); if the business has switched that one off, the booking has none until someone chooses.
   */
  async resolveIn(trx: Trx, chosen: string | null | undefined, b: { source: string; companyId?: string | null; group?: boolean }): Promise<string | null> {
    if (chosen) {
      const s = await trx.selectFrom('market_segment').select(['code', 'active']).where('code', '=', chosen).executeTakeFirst();
      if (!s || !s.active) throw err(422, 'SEGMENT_UNKNOWN', 'Choose a market segment from the list');
      return s.code;
    }
    const code = defaultSegment(b);
    const s = await trx.selectFrom('market_segment').select('code').where('code', '=', code).where('active', '=', true).executeTakeFirst();
    return s?.code ?? null;
  }

  /** A segment chosen later, on a booking that exists: on the list and switched on, unless it is the one the booking already has. */
  async checkChange(trx: Trx, chosen: string, current: string | null) {
    if (chosen === current) return;
    const s = await trx.selectFrom('market_segment').select('active').where('code', '=', chosen).executeTakeFirst();
    if (!s || !s.active) throw err(422, 'SEGMENT_UNKNOWN', 'Choose a market segment from the list');
  }

  /** The segment's name for showing, in English and Urdu. */
  async nameIn(trx: Trx, code: string | null) {
    if (!code) return null;
    const s = await trx.selectFrom('market_segment').select(['name', 'name_ur']).where('code', '=', code).executeTakeFirst();
    return { code, name: s?.name ?? code, nameUr: s?.name_ur ?? null };
  }
}

@Controller('v1')
export class SegmentsController {
  constructor(@Inject(SegmentsService) private readonly svc: SegmentsService) {}

  /** The business's market segments; switched-off ones only with `all=true`. Anyone who can see bookings anywhere in the business. */
  @Get('market-segments') @RequirePermission('reservation.view', { anyScope: true })
  list(@Query() q: unknown) { return this.svc.list(parse(ListQuery, q).all === 'true'); }
  /** The list belongs to the whole business, so changing it needs the right to manage properties across the business. */
  @Post('market-segments') @RequirePermission('property.manage')
  create(@Body() body: unknown) { return this.svc.create(parse(CreateSegment, body)); }
  @Patch('market-segments/:code') @RequirePermission('property.manage')
  update(@Param('code') code: string, @Body() body: unknown) { return this.svc.update(code, parse(UpdateSegment, body)); }
}
