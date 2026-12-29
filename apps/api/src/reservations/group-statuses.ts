import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { codeFrom } from './segments.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/**
 * Phase 2, D10 slice 3 (19.22): the statuses a group goes through, set by the business. Each says whether a group in it keeps its rooms out of
 * general sale (and so can take bookings), and one of them can mean the business was lost. A new group starts in the default one.
 * The standard four match what most hotels use; a business can rename them, add its own, switch some off and choose another default.
 */
export const STANDARD_STATUSES = [
  { code: 'INQUIRY', name: 'Inquiry', nameUr: 'انکوائری', holdsRooms: false, lost: false, isDefault: false, sortOrder: 10 },
  { code: 'TENTATIVE', name: 'Tentative', nameUr: 'عارضی', holdsRooms: true, lost: false, isDefault: false, sortOrder: 20 },
  { code: 'DEFINITE', name: 'Definite', nameUr: 'حتمی', holdsRooms: true, lost: false, isDefault: true, sortOrder: 30 },
  { code: 'LOST', name: 'Lost', nameUr: 'نہیں ملا', holdsRooms: false, lost: true, isDefault: false, sortOrder: 40 },
] as const;

/** Puts the standard statuses in place for a business that has none yet (a new business). */
export async function seedStandardStatuses(trx: Trx, tenantId: string) {
  if (await trx.selectFrom('group_block_status').select('id').where('tenant_id', '=', tenantId).limit(1).executeTakeFirst()) return;
  await trx.insertInto('group_block_status').values(STANDARD_STATUSES.map((s) => ({ tenant_id: tenantId, code: s.code, name: s.name, name_ur: s.nameUr, holds_rooms: s.holdsRooms, lost: s.lost, is_default: s.isDefault, sort_order: s.sortOrder })))
    .onConflict((oc) => oc.doNothing()).execute();
}

export type StatusRow = { id: string; code: string; name: string; name_ur: string | null; holds_rooms: boolean; lost: boolean; is_default: boolean; active: boolean; sort_order: number };
export const statusView = (r: StatusRow) => ({ id: r.id, code: r.code, name: r.name, nameUr: r.name_ur, holdsRooms: r.holds_rooms, lost: r.lost, isDefault: r.is_default, active: r.active, sortOrder: r.sort_order });
const COLS = ['id', 'code', 'name', 'name_ur', 'holds_rooms', 'lost', 'is_default', 'active', 'sort_order'] as const;

/** The status a new group starts in: the one chosen (on the list, switched on, not "lost"), or the business's default. */
export async function startStatus(trx: Trx, chosen?: string | null): Promise<StatusRow> {
  await seedStandardStatuses(trx, currentTenant().tenantId);
  if (chosen) {
    const s = await trx.selectFrom('group_block_status').select(COLS).where('id', '=', chosen).executeTakeFirst();
    if (!s || !s.active) throw err(422, 'STATUS_UNKNOWN', 'Choose a status from the list');
    if (s.lost) throw err(422, 'STATUS_LOST', 'A new group cannot start as lost');
    return s;
  }
  const d = await trx.selectFrom('group_block_status').select(COLS).where('active', '=', true).where('lost', '=', false)
    .orderBy('is_default', 'desc').orderBy('holds_rooms', 'desc').orderBy('sort_order').executeTakeFirst();
  if (!d) throw err(422, 'STATUS_UNKNOWN', 'The business has no status a group can start in; add one under group statuses');
  return d;
}

const name = z.string().trim().min(2).max(40);
const nameUr = z.string().trim().max(60).transform((v) => v || null).nullish();
const order = z.number().int().min(0).max(10000);
export const CreateStatus = z.object({ name, nameUr, holdsRooms: z.boolean(), lost: z.boolean().default(false), isDefault: z.boolean().default(false), sortOrder: order.optional() }).strict()
  .refine((v) => !(v.lost && v.holdsRooms), { message: 'A status that means the group was lost cannot hold rooms', path: ['holdsRooms'] })
  .refine((v) => !(v.lost && v.isDefault), { message: 'A new group cannot start as lost', path: ['isDefault'] });
export const UpdateStatus = z.object({ name: name.optional(), nameUr, holdsRooms: z.boolean().optional(), lost: z.boolean().optional(), isDefault: z.literal(true).optional(), active: z.boolean().optional(), sortOrder: order.optional() }).strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one thing');
const ListQuery = z.object({ all: z.enum(['true', 'false']).optional() });
const unique = (e: unknown) => (e as { code?: string })?.code === '23505';

@Injectable()
export class GroupStatusesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The statuses, in order, with how many open groups are in each; switched-off ones only with `all`. */
  list(all: boolean) {
    return this.tdb.tx(async (trx) => {
      await seedStandardStatuses(trx, currentTenant().tenantId);
      let q = trx.selectFrom('group_block_status as s').select(COLS.map((c) => `s.${c}` as const))
        .select((eb) => eb.selectFrom('reservation_group as g').select(eb.fn.countAll<number>().as('n')).whereRef('g.block_status_id', '=', 's.id').where('g.status', '=', 'OPEN').as('groups'))
        .orderBy('s.sort_order').orderBy('s.name');
      if (!all) q = q.where('s.active', '=', true);
      return { items: (await q.execute()).map((r) => ({ ...statusView(r), openGroups: Number(r.groups ?? 0) })) };
    });
  }

  create(i: z.infer<typeof CreateStatus>) {
    return this.tdb.tx(async (trx) => {
      await seedStandardStatuses(trx, currentTenant().tenantId);
      let code = codeFrom(i.name);
      const taken = new Set((await trx.selectFrom('group_block_status').select('code').where('code', 'like', `${code.slice(0, 27)}%`).execute()).map((r) => r.code));
      for (let n = 2; taken.has(code) && n < 100; n++) code = `${codeFrom(i.name).slice(0, 27)}_${n}`;
      if (i.isDefault) await trx.updateTable('group_block_status').set({ is_default: false, updated_at: new Date() } as never).where('is_default', '=', true).execute();
      try {
        const r = await trx.insertInto('group_block_status').values({ tenant_id: currentTenant().tenantId, code, name: i.name, name_ur: i.nameUr ?? null, holds_rooms: i.holdsRooms, lost: i.lost, is_default: i.isDefault, sort_order: i.sortOrder ?? 100 })
          .returning(COLS).executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'group_status.create', resourceType: 'group_block_status', resourceId: r.id, after: statusView(r) });
        return statusView(r);
      } catch (e) {
        if (unique(e)) throw err(409, 'STATUS_EXISTS', 'There is already a status with this name');
        throw e;
      }
    });
  }

  /**
   * Renames, re-orders, switches off or makes default. Whether it holds rooms, or means lost, cannot change while open groups are in it, because
   * their rooms would have to go on or off sale with it: move those groups first. The default status stays switched on, and is changed by making another one the default.
   */
  update(id: string, i: z.infer<typeof UpdateStatus>) {
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('group_block_status').select(COLS).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such status');
      const holds = i.holdsRooms ?? before.holds_rooms, lost = i.lost ?? before.lost, active = i.active ?? before.active, dflt = i.isDefault ?? before.is_default;
      if (lost && holds) throw err(422, 'STATUS_LOST_HOLDS', 'A status that means the group was lost cannot hold rooms');
      if ((holds !== before.holds_rooms || lost !== before.lost)) {
        const n = await trx.selectFrom('reservation_group').select((eb) => eb.fn.countAll<number>().as('n')).where('block_status_id', '=', id).where('status', '=', 'OPEN').executeTakeFirstOrThrow();
        if (Number(n.n) > 0) throw err(409, 'STATUS_IN_USE', `${n.n} open group(s) are in this status. Move them to another status first; then change whether it holds rooms.`);
      }
      if (dflt && (lost || !active)) throw err(409, 'STATUS_DEFAULT', 'The status new groups start in must be switched on and cannot mean lost. Make another status the default first.');
      const m: Record<string, unknown> = { updated_at: new Date(), holds_rooms: holds, lost, active, is_default: dflt };
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr; if (i.sortOrder !== undefined) m.sort_order = i.sortOrder;
      if (i.isDefault && !before.is_default) await trx.updateTable('group_block_status').set({ is_default: false, updated_at: new Date() } as never).where('is_default', '=', true).execute();
      try {
        const r = await trx.updateTable('group_block_status').set(m as never).where('id', '=', id).returning(COLS).executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'group_status.update', resourceType: 'group_block_status', resourceId: id, before: statusView(before), after: statusView(r) });
        return statusView(r);
      } catch (e) {
        if (unique(e)) throw err(409, 'STATUS_EXISTS', 'There is already a status with this name');
        throw e;
      }
    });
  }
}

@Controller('v1')
export class GroupStatusesController {
  constructor(@Inject(GroupStatusesService) private readonly svc: GroupStatusesService) {}
  /** The business's group statuses; switched-off ones only with `all=true`. Anyone who can see bookings anywhere in the business. */
  @Get('group-statuses') @RequirePermission('reservation.view', { anyScope: true })
  list(@Query() q: unknown) { return this.svc.list(parse(ListQuery, q).all === 'true'); }
  /** The list belongs to the whole business, like market segments. */
  @Post('group-statuses') @RequirePermission('property.manage')
  create(@Body() body: unknown) { return this.svc.create(parse(CreateStatus, body)); }
  @Patch('group-statuses/:id') @RequirePermission('property.manage')
  update(@Param('id', new ParseUUIDPipe()) id: string, @Body() body: unknown) { return this.svc.update(id, parse(UpdateStatus, body)); }
}
