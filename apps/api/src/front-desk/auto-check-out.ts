import { Body, Controller, Get, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { civilDateIn, zonedToUtcMs } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { FrontDeskService } from './front-desk.service.js';
import { CheckOut } from './schemas.js';

/**
 * Front desk extras, J3 (docs/opera-gap-analysis/04-phase-3-plan.md): guests checked out by themselves at a set time (register 06.27), at the branches that
 * switched it on. At that time on the day they leave, every booking whose guests are all leaving goes through exactly the check-out the desk makes, with every
 * one of its refusals: a bill not settled or not billed to its company, food or laundry not on it, an open alert, a late check-out fee to decide. What is
 * refused is left to the desk with the reason. Each booking is tried once: a guest who agreed to stay longer and pays at two is not checked out at five past.
 * The desk can also keep a booking to itself beforehand. A guest checked out by mistake is brought back the usual way (Undo check-out).
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const pipe = () => new ParseUUIDPipe();
/** A server that was down at the time does its round within this long. Later than that the desk has dealt with the day's departures. */
const LATEST_MS = 2 * 3_600_000;
const Setting = z.object({ active: z.boolean(), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 12:00') }).strict();
const Keep = z.object({ keep: z.boolean() }).strict();
const hm = (t: unknown) => String(t).slice(0, 5);

interface Leaving { id: string; no: string; guest: string; rooms: string; kept: boolean; others: boolean }

@Injectable()
export class AutoCheckOutService {
  private readonly log = new Logger('AutoCheckOut');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FrontDeskService) private readonly desk: FrontDeskService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  private prop(trx: Trx, id: string) { return trx.selectFrom('property').select(['id', 'timezone', 'check_out_time', 'business_date']).where('id', '=', id).executeTakeFirstOrThrow(); }

  /** Bookings with a guest in the house who leaves on `day`. `others`: someone else on the booking stays on or is still to come, so its bill goes on. A day-use booking ends when its hours do. */
  private async leaving(trx: Trx, propertyId: string, day: string): Promise<Leaving[]> {
    return (await sql<Leaving>`SELECT r.id, r.confirmation_no AS no, g.full_name AS guest, r.no_auto_check_out AS kept, string_agg(rm.number, ', ' ORDER BY rm.number) FILTER (WHERE l.status = 'CHECKED_IN' AND l.departure = ${day}::date) AS rooms,
        bool_or(l.status IN ('OPTION','CONFIRMED') OR (l.status = 'CHECKED_IN' AND l.departure <> ${day}::date)) AS others
      FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id
        LEFT JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status = 'IN_HOUSE' LEFT JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
      WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId}
        AND EXISTS (SELECT 1 FROM reservation_room x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.status = 'CHECKED_IN' AND x.departure = ${day}::date AND x.day_use_from IS NULL)
      GROUP BY r.id, r.confirmation_no, g.full_name, r.no_auto_check_out ORDER BY 5, 2`.execute(trx)).rows;
  }

  async view(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const now = this.clock.now(), today = civilDateIn(p.timezone, now);
      const s = await trx.selectFrom('auto_checkout_setting as s').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 's.set_by').onRef('u.tenant_id', '=', 's.tenant_id')).select(['s.active', 's.run_time', 's.set_at', 'u.full_name']).where('s.property_id', '=', propertyId).executeTakeFirst();
      const head = { active: s?.active ?? false, time: hm(s?.run_time ?? p.check_out_time), checkOutTime: hm(p.check_out_time), setBy: s?.full_name ?? null, setAt: s?.set_at ?? null };
      if (!s?.active) return { ...head, today: null };
      const at = zonedToUtcMs(today, head.time, p.timezone);
      const done = await trx.selectFrom('auto_checkout_result as x').innerJoin('reservation as r', (j) => j.onRef('r.tenant_id', '=', 'x.tenant_id').onRef('r.id', '=', 'x.reservation_id')).innerJoin('guest as g', (j) => j.onRef('g.tenant_id', '=', 'r.tenant_id').onRef('g.id', '=', 'r.guest_id'))
        .select(['x.reservation_id', 'x.done', 'x.reason', 'x.message', 'x.rooms', 'r.confirmation_no', 'g.full_name']).where('x.property_id', '=', propertyId).where('x.day', '=', today).orderBy('x.rooms').execute();
      const left = await this.leaving(trx, propertyId, today);
      // the setting made after today's time begins tomorrow
      const started = new Date(s.set_at).getTime() <= at;
      return { ...head, today: {
        phase: now < at ? 'BEFORE' as const : started ? 'AFTER' as const : 'TOMORROW' as const,
        out: done.filter((x) => x.done && !left.some((l) => l.id === x.reservation_id)).map((x) => ({ reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.full_name, rooms: x.rooms })),
        toDesk: done.filter((x) => !x.done && left.some((l) => l.id === x.reservation_id)).map((x) => ({ reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.full_name, rooms: x.rooms, reason: x.reason, message: x.message })),
        // one brought back with Undo check-out is the desk's from then on
        waiting: left.filter((l) => !done.some((x) => !x.done && x.reservation_id === l.id)).map((l) => ({ reservationId: l.id, confirmationNo: l.no, guest: l.guest, rooms: l.rooms, kept: l.kept || done.some((x) => x.reservation_id === l.id) })),
      } };
    });
  }

  async set(propertyId: string, userId: string, body: unknown) {
    const i = parse(Setting, body);
    await this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      if (i.active && i.time < hm(p.check_out_time)) throw fail(422, 'AUTO_OUT_TOO_EARLY', `Guests have their room until ${hm(p.check_out_time)}: choose that time or a later one`);
      const old = await trx.selectFrom('auto_checkout_setting').select(['active', 'run_time']).where('property_id', '=', propertyId).executeTakeFirst();
      const row = { active: i.active, run_time: i.time, set_by: userId, set_at: new Date(this.clock.now()) };
      await trx.insertInto('auto_checkout_setting').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...row }).onConflict((c) => c.columns(['tenant_id', 'property_id']).doUpdateSet(row)).execute();
      await this.audit.record(trx, { action: 'frontdesk.auto_check_out.set', resourceType: 'property', resourceId: propertyId, propertyId, before: old ? { active: old.active, time: hm(old.run_time) } : null, after: { active: i.active, time: i.time } });
    });
    return this.view(propertyId);
  }

  /** The desk keeps this booking to itself (a guest who agreed to leave later), or hands it back. */
  async keep(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(Keep, body);
    await this.tdb.tx(async (trx) => {
      const r = await trx.updateTable('reservation').set({ no_auto_check_out: i.keep }).where('id', '=', reservationId).where('property_id', '=', propertyId).where('status', 'in', ['OPTION', 'CONFIRMED', 'CHECKED_IN']).returning('id').executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'No booking still open with this number');
      await this.audit.record(trx, { action: 'frontdesk.auto_check_out.keep', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { keep: i.keep } });
    });
    return { keep: i.keep };
  }

  /** Every branch of this business whose time has come. One branch or booking in trouble does not stop the others. */
  async round() {
    const total = { out: 0, toDesk: 0 }; let first: unknown = null;
    const list = await this.tdb.tx((trx) => trx.selectFrom('auto_checkout_setting as s').innerJoin('property as p', (j) => j.onRef('p.tenant_id', '=', 's.tenant_id').onRef('p.id', '=', 's.property_id'))
      .select(['p.id', 'p.timezone', 's.run_time', 's.set_at']).where('s.active', '=', true).where('p.status', '=', 'LIVE').orderBy('p.name').execute());
    for (const p of list) {
      const now = this.clock.now(), day = civilDateIn(p.timezone, now), from = zonedToUtcMs(day, hm(p.run_time), p.timezone);
      if (now < from || now >= from + LATEST_MS || new Date(p.set_at).getTime() > from) continue;
      const todo = await this.tdb.tx(async (trx) => {
        const had = new Set((await trx.selectFrom('auto_checkout_result').select('reservation_id').where('property_id', '=', p.id).where('day', '=', day).execute()).map((x) => x.reservation_id));
        return (await this.leaving(trx, p.id, day)).filter((l) => !l.kept && !had.has(l.id));
      });
      for (const l of todo) {
        try { const r = await this.one(p.id, l, day); if (r === 'OUT') total.out += 1; else if (r === 'DESK') total.toDesk += 1; }
        catch (e) { first ??= e; this.log.warn(`booking ${l.id}: ${(e as Error).message}`); }
      }
    }
    if (first) throw first;
    return total;
  }

  private async one(propertyId: string, l: Leaving, day: string): Promise<'OUT' | 'DESK' | null> {
    const row = { tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: l.id, day, rooms: l.rooms ?? '', at: new Date(this.clock.now()) };
    try {
      if (l.others) throw fail(409, 'OTHER_ROOMS', 'Another room of this booking stays on, so the desk checks this one out');
      return await this.tdb.tx(async (trx) => {
        const r = await trx.selectFrom('reservation').select(['id', 'no_auto_check_out']).where('id', '=', l.id).forUpdate().executeTakeFirstOrThrow();
        if (r.no_auto_check_out) return null;
        const mine = await trx.insertInto('auto_checkout_result').values({ ...row, done: true }).onConflict((c) => c.columns(['tenant_id', 'reservation_id', 'day']).doNothing()).returning('day').executeTakeFirst();
        if (!mine) return null;                                                                // another server was quicker
        const lines = await trx.selectFrom('reservation_room').select(['id', 'departure']).where('reservation_id', '=', l.id).where('status', '=', 'CHECKED_IN').orderBy('line_no').execute();
        if (!lines.length || lines.some((x) => String(x.departure) !== day)) throw fail(409, 'STAY_CHANGED', 'The stay was changed a moment before');
        for (const x of lines) await this.desk.checkOutTx(trx, propertyId, l.id, x.id, null, parse(CheckOut, {}));
        const bd = String((await this.prop(trx, propertyId)).business_date); const many = lines.length > 1 ? 's' : '';
        await trx.insertInto('trace').values({ tenant_id: row.tenant_id, property_id: propertyId, reservation_id: l.id, department: 'FRONT_DESK', due_date: bd, created_by: null, message: `Checked out by itself: see that the room${many} ${l.rooms} ${many ? 'are' : 'is'} empty and collect the key${many}` }).execute();
        await this.audit.record(trx, { action: 'frontdesk.auto_check_out', resourceType: 'reservation', resourceId: l.id, propertyId, after: { rooms: l.rooms } });
        return 'OUT' as const;
      });
    } catch (e) {
      if (!(e instanceof HttpException) || e.getStatus() >= 500) throw e;
      const b = e.getResponse() as { code?: string; message?: string };
      await this.tdb.tx((trx) => trx.insertInto('auto_checkout_result').values({ ...row, done: false, reason: b.code ?? 'ERROR', message: (b.message ?? '').slice(0, 500) || null }).onConflict((c) => c.columns(['tenant_id', 'reservation_id', 'day']).doNothing()).execute());
      return 'DESK';
    }
  }
}

/** For every business with a branch that switched it on: its round. A background job runs it every five minutes (jobs/platform-jobs.ts); off with AUTO_CHECKOUT_SCHEDULER=0. */
@Injectable()
export class AutoCheckOutScheduler {
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(AutoCheckOutService) private readonly svc: AutoCheckOutService) {}
  async round() {
    const total = { out: 0, toDesk: 0 }; let first: unknown = null;
    const tenants = (await sql<{ id: string }>`SELECT t.id FROM tenant t WHERE t.status IN ('ACTIVE','TRIALING') AND EXISTS (SELECT 1 FROM auto_checkout_setting s WHERE s.tenant_id = t.id AND s.active) ORDER BY t.id`.execute(this.admin!)).rows;
    for (const t of tenants) {
      try { const r = await runWithTenant({ tenantId: t.id, requestId: 'job:auto-check-out' }, () => this.svc.round()); total.out += r.out; total.toDesk += r.toDesk; } catch (e) { first ??= e; }
    }
    if (first) throw first;
    return total;
  }
}

@Controller('v1/properties/:propertyId')
export class AutoCheckOutController {
  constructor(@Inject(AutoCheckOutService) private readonly svc: AutoCheckOutService) {}
  @Get('auto-check-out') @RequirePermission('reservation.view', P) view(@Param('propertyId', pipe()) pid: string) { return this.svc.view(pid); }
  @Put('auto-check-out') @RequirePermission('property.guest_info', P) set(@Param('propertyId', pipe()) pid: string, @Body() b: unknown) { return this.svc.set(pid, currentTenant().actorId!, b); }
  @Put('reservations/:id/auto-check-out') @RequirePermission('frontdesk.check_out', P) keep(@Param('propertyId', pipe()) pid: string, @Param('id', pipe()) id: string, @Body() b: unknown) { return this.svc.keep(pid, id, b); }
}
