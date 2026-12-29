import { randomUUID } from 'node:crypto';
import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): special occasions (14.10). Birthdays, anniversaries and other dates
 * live on the guest's profile, put there by the desk or by the guest on their booking page. When one falls in a stay, the desk is reminded a few days
 * before the guest arrives (a task on the day, and an alert at check-in), once a booking.
 */
type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
export const KINDS = ['BIRTHDAY', 'ANNIVERSARY', 'OTHER'] as const;
export const KIND_WORDS: Record<(typeof KINDS)[number], string> = { BIRTHDAY: 'Birthday', ANNIVERSARY: 'Anniversary', OTHER: 'Special day' };
/** Days before arrival the desk is reminded. */
export const OCCASION_DAYS = 3;
const MAX_PER_GUEST = 10;
const LAST_DAY = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export const dayMonth = (d: string) => `${Number(d.slice(8, 10))} ${MONTHS[Number(d.slice(5, 7)) - 1]}`;
/** A date that is a real day of the year (29 February counts). */
export const Occasion = z.object({
  kind: z.enum(KINDS), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31),
  note: z.string().trim().max(100).optional().transform((v) => v || null),
}).strict().refine((o) => o.day <= LAST_DAY[o.month - 1]!, { message: 'That day is not in that month', path: ['day'] });
const AddOccasion = z.object({
  kind: z.enum(KINDS), month: z.number().int().min(1).max(12), day: z.number().int().min(1).max(31), year: z.number().int().min(1900).max(2100).nullish(),
  note: z.string().trim().max(100).optional().transform((v) => v || null),
}).strict().refine((o) => o.day <= LAST_DAY[o.month - 1]! && (o.month !== 2 || o.day !== 29 || !o.year || (o.year % 4 === 0 && (o.year % 100 !== 0 || o.year % 400 === 0))), { message: 'That day is not in that month', path: ['day'] });

@Injectable()
export class GuestOccasionsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private view = (o: { id: string; kind: string; month: number; day: number; year: number | null; note: string | null; source: string; added_at: unknown; added_by_name?: string | null }) =>
    ({ id: o.id, kind: o.kind, month: o.month, day: o.day, year: o.year, note: o.note, source: o.source, addedAt: o.added_at, addedBy: o.added_by_name ?? null });

  async list(guestId: string) {
    return this.tdb.tx(async (trx) => {
      if (!(await trx.selectFrom('guest').select('id').where('id', '=', guestId).executeTakeFirst())) throw err(404, 'NOT_FOUND', 'Guest not found');
      const rows = await trx.selectFrom('guest_occasion as o').leftJoin('staff_user as s', 's.id', 'o.added_by')
        .select(['o.id', 'o.kind', 'o.month', 'o.day', 'o.year', 'o.note', 'o.source', 'o.added_at', 's.full_name as added_by_name']).where('o.guest_id', '=', guestId).orderBy('o.month').orderBy('o.day').execute();
      return { items: rows.map(this.view) };
    });
  }

  async add(guestId: string, body: unknown) {
    const i = parse(AddOccasion, body);
    return this.tdb.tx(async (trx) => {
      const g = await trx.selectFrom('guest').select(['id', 'merged_into']).where('id', '=', guestId).forUpdate().executeTakeFirst();
      if (!g) throw err(404, 'NOT_FOUND', 'Guest not found');
      if (g.merged_into) throw err(409, 'GUEST_MERGED', 'This profile was merged into another: add it there');
      const had = await trx.selectFrom('guest_occasion').select(['kind', 'month', 'day']).where('guest_id', '=', guestId).execute();
      if (had.some((o) => o.kind === i.kind && o.month === i.month && o.day === i.day)) throw err(409, 'OCCASION_EXISTS', 'That date is on the profile already');
      if (had.length >= MAX_PER_GUEST) throw err(409, 'TOO_MANY_OCCASIONS', `A profile keeps up to ${MAX_PER_GUEST} dates`);
      const o = await trx.insertInto('guest_occasion').values({ tenant_id: currentTenant().tenantId, guest_id: guestId, kind: i.kind, month: i.month, day: i.day, year: i.year ?? null, note: i.note, source: 'STAFF', added_by: currentTenant().actorId! })
        .returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest.occasion_add', resourceType: 'guest', resourceId: guestId, after: { kind: i.kind, month: i.month, day: i.day, note: i.note } });
      return this.view(o);
    });
  }

  async remove(guestId: string, id: string) {
    await this.tdb.tx(async (trx) => {
      const o = await trx.deleteFrom('guest_occasion').where('id', '=', id).where('guest_id', '=', guestId).returningAll().executeTakeFirst();
      if (!o) throw err(404, 'NOT_FOUND', 'No such date on this profile');
      await this.audit.record(trx, { action: 'guest.occasion_remove', resourceType: 'guest', resourceId: guestId, before: { kind: o.kind, month: o.month, day: o.day, note: o.note, source: o.source } });
    });
  }

  /**
   * Bookings at this branch that arrive within a few days (or are in the house) where one of the guest's dates falls in the stay, not yet reminded:
   * the desk gets a task today and, while the guest has not arrived, an alert at check-in. 29 February is kept on the 28th in other years.
   */
  async remindIn(trx: Trx, propertyId: string, bd: string) {
    const rows = (await sql<{ reservation_id: string; occasion_id: string; kind: keyof typeof KIND_WORDS; note: string | null; on_date: string; in_house: boolean }>`
      SELECT r.id AS reservation_id, o.id AS occasion_id, o.kind, o.note, to_char(d.on_date, 'YYYY-MM-DD') AS on_date, s.in_house
      FROM reservation r
      JOIN LATERAL (SELECT min(l.arrival) AS arrival, max(l.departure) AS departure, bool_or(l.status = 'CHECKED_IN') AS in_house FROM reservation_room l
                    WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status IN ('CONFIRMED', 'OPTION', 'CHECKED_IN')) s ON true
      JOIN guest_occasion o ON o.tenant_id = r.tenant_id AND o.guest_id = r.guest_id
      CROSS JOIN LATERAL (SELECT make_date(y, o.month, CASE WHEN o.month = 2 AND o.day = 29 AND NOT (y % 4 = 0 AND (y % 100 <> 0 OR y % 400 = 0)) THEN 28 ELSE o.day END) AS on_date
                          FROM generate_series(extract(year FROM s.arrival)::int, extract(year FROM s.departure)::int) y) d
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.status IN ('CONFIRMED', 'OPTION', 'CHECKED_IN')
        AND s.arrival IS NOT NULL AND s.arrival <= ${bd}::date + ${OCCASION_DAYS}::int AND s.departure >= ${bd}::date
        AND d.on_date BETWEEN greatest(s.arrival, ${bd}::date) AND s.departure
        AND NOT EXISTS (SELECT 1 FROM occasion_reminder x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.occasion_id = o.id)
      ORDER BY r.id, d.on_date`.execute(trx)).rows;
    let made = 0;
    for (const x of rows) {
      const traceId = randomUUID();                                                             // the task's id goes with the claim: reminders are only ever added
      const claimed = await trx.insertInto('occasion_reminder').values({ tenant_id: currentTenant().tenantId, reservation_id: x.reservation_id, occasion_id: x.occasion_id, on_date: x.on_date, trace_id: traceId })
        .onConflict((oc) => oc.doNothing()).returning('occasion_id').executeTakeFirst();
      if (!claimed) continue;                                                                   // the same date twice in a long stay, or another round got there first
      const message = `${KIND_WORDS[x.kind]} on ${dayMonth(x.on_date)}, during this stay${x.note ? `: ${x.note}` : ''}`.slice(0, 500);
      await trx.insertInto('trace').values({ tenant_id: currentTenant().tenantId, id: traceId, property_id: propertyId, reservation_id: x.reservation_id, department: 'FRONT_DESK', due_date: bd, message, created_by: null }).execute();
      if (!x.in_house) await trx.insertInto('reservation_alert').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: x.reservation_id, moment: 'CHECK_IN', message, created_by: null }).execute();
      made++;
    }
    return made;
  }
}

/** A merge: the merged profile's dates move to the kept one; a date the kept one has already stays as it is there. Returns how many moved. */
export async function moveOccasions(trx: Trx, goneId: string, keepId: string) {
  await sql`DELETE FROM guest_occasion g WHERE g.tenant_id = ${currentTenant().tenantId} AND g.guest_id = ${goneId}
    AND EXISTS (SELECT 1 FROM guest_occasion k WHERE k.tenant_id = g.tenant_id AND k.guest_id = ${keepId} AND k.kind = g.kind AND k.month = g.month AND k.day = g.day)`.execute(trx);
  const r = await trx.updateTable('guest_occasion').set({ guest_id: keepId }).where('guest_id', '=', goneId).executeTakeFirst();
  return Number(r.numUpdatedRows ?? 0);
}

@Controller('v1')
export class GuestOccasionsController {
  constructor(@Inject(GuestOccasionsService) private readonly svc: GuestOccasionsService) {}
  @Get('guests/:id/occasions') @RequirePermission('guest.view', ANY) list(@Param('id', uuid()) id: string) { return this.svc.list(id); }
  @Post('guests/:id/occasions') @RequirePermission('guest.manage', ANY) add(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.add(id, b); }
  @Delete('guests/:id/occasions/:occasionId') @HttpCode(204) @RequirePermission('guest.manage', ANY) async remove(@Param('id', uuid()) id: string, @Param('occasionId', uuid()) o: string) { await this.svc.remove(id, o); }
}
