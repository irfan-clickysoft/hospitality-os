import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { uuid } from '../property-setup/schemas.js';
import { HousekeepingService } from './housekeeping.service.js';
import { TASK_TYPES } from './schemas.js';

/**
 * Phase 1 A8. (1) The day's housekeeping tasks are shared out among the attendants on duty: balanced by credits, kept on the floors each attendant
 * usually works, and only to someone who does that kind of task. The supervisor previews the plan, moves rooms between people, then applies it.
 * (2) Housekeeping records whether a room was found in use or empty; where that disagrees with the front desk (SLEEP: desk shows it vacant;
 * SKIP: desk shows a guest in house) the room is listed for the supervisor to resolve.
 */
type Trx = Transaction<DB>;
type TaskType = (typeof TASK_TYPES)[number];
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const r2 = (n: number) => Math.round(n * 100) / 100;
const note = z.string().trim().min(3).max(300);

export const TeamProfile = z.object({ skills: z.array(z.enum(TASK_TYPES)).min(1).max(TASK_TYPES.length), floorIds: z.array(uuid).max(30).default([]), maxCredits: z.number().min(0.5).max(40) });
export const Allocate = z.object({
  attendantIds: z.array(uuid).min(1).max(40),
  rebalance: z.boolean().default(false),                                   // also share out again tasks already given to someone but not started
  apply: z.boolean().default(false),
  moves: z.array(z.object({ taskId: uuid, assigneeId: uuid })).max(200).default([]),   // the supervisor's changes to the plan
});
export const OccupancyCheck = z.object({ found: z.enum(['OCCUPIED', 'VACANT']), note: z.string().trim().max(300).nullish(), at: z.string().datetime().optional() });
export const ResolveDiscrepancy = z.object({ note });

interface Att { id: string; name: string; skills: Set<string>; floors: Set<string>; cap: number; before: number; load: number; onFloor: Set<string>; count: number }
interface PoolTask { id: string; roomId: string; number: string; floorId: string | null; floor: string | null; floorSort: number; type: TaskType; priority: number; credit: number; assignedTo: string | null; assignee: string | null }

@Injectable()
export class HkAllocationService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(HousekeepingService) private readonly hk: HousekeepingService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async prop(trx: Trx, id: string) {
    const p = await trx.selectFrom('property').select(['id', 'business_date']).where('id', '=', id).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }
  private async assertAttendant(userId: string, propertyId: string) {
    const d = await this.authz.check(userId, { permission: 'housekeeping.update', scope: { propertyId } });
    if (d.effect !== 'ALLOW') throw fail(422, 'NOT_AN_ATTENDANT', 'That person cannot be given housekeeping tasks at this property');
  }
  /** Credits already on someone's day that the share-out does not move: rooms being cleaned, rooms done today, and (without rebalance) rooms already given to them. */
  private async fixedLoad(trx: Trx, propertyId: string, bd: string, userIds: string[], pool: Set<string>) {
    const rows = await trx.selectFrom('housekeeping_task').select(['id', 'assigned_to', 'credit', 'status', 'business_date']).where('property_id', '=', propertyId).where('assigned_to', 'in', userIds)
      .where((eb) => eb.or([eb('status', 'in', ['PENDING', 'IN_PROGRESS']), eb.and([eb('status', '=', 'DONE'), eb('business_date', '=', bd)])])).execute();
    const out = new Map<string, number>();
    for (const r of rows) if (!pool.has(r.id)) out.set(r.assigned_to!, (out.get(r.assigned_to!) ?? 0) + Number(r.credit));
    return out;
  }

  // ───────────── team profiles ─────────────
  async team(propertyId: string) {
    const people = (await this.hk.attendants(propertyId)).items;
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const ids = people.map((x) => x.id);
      const [profiles, floors] = await Promise.all([
        ids.length ? trx.selectFrom('housekeeping_attendant').selectAll().where('property_id', '=', propertyId).where('user_id', 'in', ids).execute() : Promise.resolve([]),
        trx.selectFrom('floor').select(['id', 'name']).where('property_id', '=', propertyId).orderBy('sort_order').orderBy('name').execute(),
      ]);
      const load = ids.length ? await this.fixedLoad(trx, propertyId, p.business_date, ids, new Set()) : new Map<string, number>();
      return {
        businessDate: p.business_date, floors,
        items: people.map((u) => {
          const pr = profiles.find((x) => x.user_id === u.id);
          return { id: u.id, name: u.name, skills: pr?.skills ?? [...TASK_TYPES], floorIds: pr?.floor_ids ?? [], maxCredits: pr ? Number(pr.max_credits) : 10, onDuty: pr?.on_duty_on === p.business_date, credits: r2(load.get(u.id) ?? 0) };
        }),
      };
    });
  }

  async setProfile(propertyId: string, userId: string, actorId: string, i: z.infer<typeof TeamProfile>) {
    await this.assertAttendant(userId, propertyId);
    return this.tdb.tx(async (trx) => {
      await this.prop(trx, propertyId);
      const floorIds = [...new Set(i.floorIds)];
      if (floorIds.length) {
        const n = await trx.selectFrom('floor').select('id').where('property_id', '=', propertyId).where('id', 'in', floorIds).execute();
        if (n.length !== floorIds.length) throw fail(422, 'REFERENCE_INVALID', 'A floor is not at this property');
      }
      const skills = TASK_TYPES.filter((t) => i.skills.includes(t));
      await trx.insertInto('housekeeping_attendant').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, user_id: userId, skills, floor_ids: floorIds, max_credits: i.maxCredits, updated_by: actorId })
        .onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'user_id']).doUpdateSet({ skills, floor_ids: floorIds, max_credits: i.maxCredits, updated_by: actorId, updated_at: new Date(this.clock.now()) })).execute();
      await this.audit.record(trx, { action: 'housekeeping.team_profile', resourceType: 'staff_user', resourceId: userId, propertyId, after: { skills, floorIds, maxCredits: i.maxCredits } });
      return { id: userId, skills, floorIds, maxCredits: i.maxCredits };
    });
  }

  // ───────────── sharing out ─────────────
  async allocate(propertyId: string, actorId: string, i: z.infer<typeof Allocate>) {
    const ids = [...new Set(i.attendantIds)];
    for (const id of ids) await this.assertAttendant(id, propertyId);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const bd = p.business_date;
      const [users, profiles] = await Promise.all([
        trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute(),
        trx.selectFrom('housekeeping_attendant').selectAll().where('property_id', '=', propertyId).where('user_id', 'in', ids).execute(),
      ]);
      // the tasks to share out: not started yet; without rebalance only those nobody has
      let q = trx.selectFrom('housekeeping_task as t').innerJoin('room as r', 'r.id', 't.room_id').leftJoin('floor as f', 'f.id', 'r.floor_id').leftJoin('staff_user as u', 'u.id', 't.assigned_to')
        .select(['t.id', 't.room_id', 'r.number', 'r.floor_id', 'f.name as floor', 'f.sort_order', 't.task_type', 't.priority', 't.credit', 't.assigned_to', 'u.full_name as assignee'])
        .where('t.property_id', '=', propertyId).where('t.status', '=', 'PENDING');
      if (!i.rebalance) q = q.where('t.assigned_to', 'is', null);
      if (i.apply) q = q.forUpdate('t');
      const pool: PoolTask[] = (await q.execute()).map((t) => ({ id: t.id, roomId: t.room_id, number: t.number, floorId: t.floor_id, floor: t.floor, floorSort: t.sort_order ?? 9999, type: t.task_type, priority: t.priority, credit: Number(t.credit), assignedTo: t.assigned_to, assignee: t.assignee }))
        .sort((a, b) => a.priority - b.priority || a.floorSort - b.floorSort || a.number.localeCompare(b.number, undefined, { numeric: true }));
      const fixed = await this.fixedLoad(trx, propertyId, bd, ids, new Set(pool.map((t) => t.id)));
      const atts: Att[] = ids.map((id) => {
        const pr = profiles.find((x) => x.user_id === id);
        const before = fixed.get(id) ?? 0;
        return { id, name: users.find((u) => u.id === id)?.full_name ?? '', skills: new Set(pr?.skills ?? TASK_TYPES), floors: new Set(pr?.floor_ids ?? []), cap: pr ? Number(pr.max_credits) : 10, before, load: before, onFloor: new Set(), count: 0 };
      });
      // a fair share of the day's credits each, never above what makes a person's full shift
      const target = (pool.reduce((s, t) => s + t.credit, 0) + atts.reduce((s, a) => s + a.before, 0)) / atts.length;
      const plan: Array<PoolTask & { to: Att; why: 'FLOOR' | 'NEARBY' | 'BALANCE' | 'SUPERVISOR' }> = [];
      const leftover: Array<PoolTask & { reason: 'NO_SKILL' | 'FULL' }> = [];
      const give = (t: PoolTask, a: Att, why: (typeof plan)[number]['why']) => { a.load += t.credit; a.count++; a.onFloor.add(t.floorId ?? '-'); plan.push({ ...t, to: a, why }); };
      // the credits still to come on each person's own floors, shared among everyone on duty who works that floor and does that work:
      // a room elsewhere goes first to someone whose own floors will not need that room in their shift
      const owners = (t: PoolTask) => (t.floorId ? atts.filter((a) => a.floors.has(t.floorId!) && a.skills.has(t.type)) : []);
      // (sameOnly: only rooms as urgent as this one, which this one may not push out; a more urgent room elsewhere may use the space)
      const reserved = (a: Att, from: number, sameOnly = false) => { let sum = 0; for (let j = from; j < pool.length; j++) { const x = pool[j]!; if (sameOnly && x.priority !== pool[from - 1]!.priority) break; const o = owners(x); if (o.includes(a)) sum += x.credit / o.length; } return sum; };
      for (const [ix, t] of pool.entries()) {
        const able = atts.filter((a) => a.skills.has(t.type));
        if (!able.length) { leftover.push({ ...t, reason: 'NO_SKILL' }); continue; }
        const fits = able.filter((a) => a.load + t.credit <= a.cap + 1e-9);
        if (!fits.length) { leftover.push({ ...t, reason: 'FULL' }); continue; }
        const limit = (a: Att) => Math.min(target, a.cap) + 0.5 + 1e-9;
        const fair = fits.filter((a) => a.load + t.credit <= limit(a));
        const near = (fair.length ? fair : fits);
        const ownFloor = (a: Att) => !!t.floorId && a.floors.has(t.floorId);
        const roomy = near.filter((a) => ownFloor(a) || a.load + reserved(a, ix + 1) + t.credit <= Math.min(limit(a), a.cap + 1e-9));
        const spare = roomy.length ? roomy : near.filter((a) => ownFloor(a) || a.load + reserved(a, ix + 1, true) + t.credit <= a.cap + 1e-9);
        if (!spare.length) { leftover.push({ ...t, reason: 'FULL' }); continue; }
        const floor = t.floorId ?? '-';
        const key = (a: Att) => [t.floorId && a.floors.has(t.floorId) ? 0 : 1, a.onFloor.has(floor) ? 0 : 1, a.load / a.cap];
        const best = spare.sort((a, b) => { const x = key(a), y = key(b); return x[0]! - y[0]! || x[1]! - y[1]! || x[2]! - y[2]! || a.name.localeCompare(b.name); })[0]!;
        give(t, best, t.floorId && best.floors.has(t.floorId) ? 'FLOOR' : best.onFloor.has(floor) ? 'NEARBY' : 'BALANCE');
      }
      // the supervisor's changes win
      for (const m of i.moves) {
        const to = atts.find((a) => a.id === m.assigneeId);
        if (!to) throw fail(422, 'NOT_ON_DUTY', 'Rooms can only be moved to someone on duty');
        const at = plan.findIndex((x) => x.id === m.taskId); const lo = leftover.findIndex((x) => x.id === m.taskId);
        if (at < 0 && lo < 0) throw fail(422, 'TASK_NOT_IN_PLAN', 'That task is not being shared out');
        const t = at >= 0 ? plan.splice(at, 1)[0]! : leftover.splice(lo, 1)[0]!;
        if (at >= 0) { const from = (t as (typeof plan)[number]).to; from.load -= t.credit; from.count--; }
        give(t, to, 'SUPERVISOR');
      }
      let changed = 0;
      if (i.apply) {
        const byPerson = new Map<string, string[]>();
        for (const x of plan) if (x.assignedTo !== x.to.id) byPerson.set(x.to.id, [...(byPerson.get(x.to.id) ?? []), x.id]);
        for (const [to, taskIds] of byPerson) {
          await trx.updateTable('housekeeping_task').set({ assigned_to: to, version: sql`version + 1` as never }).where('id', 'in', taskIds).execute();
          await this.outbox.publish(trx, { aggregateType: 'housekeeping_task', aggregateId: taskIds[0]!, eventType: 'HousekeepingTasksAssigned', propertyId, payload: { taskIds, assigneeId: to } });
          changed += taskIds.length;
        }
        for (const a of atts) await trx.insertInto('housekeeping_attendant').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, user_id: a.id, on_duty_on: bd, updated_by: actorId })
          .onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'user_id']).doUpdateSet({ on_duty_on: bd })).execute();
        await this.audit.record(trx, { action: 'housekeeping.allocate', resourceType: 'property', resourceId: propertyId, propertyId,
          after: { onDuty: ids, rebalance: i.rebalance, assigned: changed, moves: i.moves.length, leftover: leftover.length } });
      }
      return {
        businessDate: bd, target: r2(target), applied: i.apply, changed,
        attendants: atts.map((a) => ({ id: a.id, name: a.name, maxCredits: a.cap, before: r2(a.before), after: r2(a.load), tasks: a.count })),
        plan: plan.map((x) => ({ taskId: x.id, roomId: x.roomId, roomNumber: x.number, floor: x.floor, type: x.type, priority: x.priority, credit: x.credit, assignee: { id: x.to.id, name: x.to.name }, previous: x.assignedTo ? { id: x.assignedTo, name: x.assignee } : null, why: x.why })),
        leftover: leftover.map((x) => ({ taskId: x.id, roomId: x.roomId, roomNumber: x.number, floor: x.floor, type: x.type, priority: x.priority, credit: x.credit, reason: x.reason })),
      };
    });
  }

  // ───────────── what housekeeping found ─────────────
  private async inHouse(trx: Trx, propertyId: string, roomIds: string[]) {
    if (!roomIds.length) return new Map<string, { reservationId: string; confirmationNo: string; guest: string; departure: string }>();
    const rows = await sql<{ room_id: string; reservation_id: string; confirmation_no: string; full_name: string; departure: string }>`SELECT a.room_id, res.id AS reservation_id, res.confirmation_no, g.full_name, l.departure::text AS departure
      FROM room_assignment a JOIN reservation_room l ON l.id = a.assignment_ref JOIN reservation res ON res.id = l.reservation_id JOIN guest g ON g.id = res.guest_id
      WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND a.status = 'IN_HOUSE' AND a.room_id IN (${sql.join(roomIds)})`.execute(trx);
    return new Map(rows.rows.map((r) => [r.room_id, { reservationId: r.reservation_id, confirmationNo: r.confirmation_no, guest: r.full_name, departure: r.departure }]));
  }

  async recordFound(propertyId: string, roomId: string, userId: string, i: z.infer<typeof OccupancyCheck>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const room = await trx.selectFrom('room').select(['id', 'number', 'status']).where('id', '=', roomId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!room || room.status !== 'ACTIVE') throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room not found' });
      const now = this.clock.now(); const t = i.at ? Date.parse(i.at) : NaN;
      const at = new Date(Number.isFinite(t) && t <= now + 60_000 && t >= now - 48 * 3_600_000 ? Math.min(t, now) : now);      // an offline device says when it really looked
      let desk = (await this.inHouse(trx, propertyId, [roomId])).has(roomId) ? 'OCCUPIED' as const : 'VACANT' as const;
      // a look that arrives late is compared with the desk as it was when the attendant looked: if a guest checked in or out of this room since, the
      // desk then was as it stood before the first of those
      const since = (await sql<{ kind: 'IN' | 'OUT' }>`SELECT x.kind FROM (
          SELECT 'IN' AS kind, l.checked_in_at AS t FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
            WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${roomId} AND a.status <> 'ASSIGNED' AND l.checked_in_at > ${at} AND l.checked_in_at <= ${new Date(now)}
          UNION ALL
          SELECT 'OUT', l.checked_out_at FROM room_assignment a JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.id = a.assignment_ref
            WHERE a.tenant_id = ${currentTenant().tenantId} AND a.room_id = ${roomId} AND a.status = 'ENDED' AND a.end_reason IN ('CHECK_OUT','STAY_ON') AND l.checked_out_at > ${at} AND l.checked_out_at <= ${new Date(now)}
        ) x ORDER BY x.t, x.kind DESC LIMIT 1`.execute(trx)).rows[0];
      if (since) desk = since.kind === 'IN' ? 'VACANT' : 'OCCUPIED';
      const discrepancy = i.found === desk ? null : i.found === 'OCCUPIED' ? 'SLEEP' as const : 'SKIP' as const;
      const row = await trx.insertInto('room_occupancy_check').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, room_id: roomId, business_date: p.business_date, found: i.found, desk_status: desk, discrepancy, note: i.note ?? null, checked_by: userId, checked_at: at })
        .returning('id').executeTakeFirstOrThrow();
      if (discrepancy) {
        await this.outbox.publish(trx, { aggregateType: 'room', aggregateId: roomId, eventType: 'RoomDiscrepancyFound', propertyId, payload: { checkId: row.id, roomId, number: room.number, kind: discrepancy } });
        await this.audit.record(trx, { action: 'housekeeping.discrepancy', resourceType: 'room', resourceId: roomId, propertyId, after: { found: i.found, desk, kind: discrepancy } });
      }
      return { id: row.id, roomId, roomNumber: room.number, found: i.found, deskStatus: desk, discrepancy };
    });
  }

  /** Rooms where what housekeeping last found today still disagrees with the front desk, and nobody has resolved it. */
  async discrepancies(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const latest = await sql<{ id: string; room_id: string; number: string; floor: string | null; found: 'OCCUPIED' | 'VACANT'; desk_status: 'OCCUPIED' | 'VACANT'; discrepancy: 'SLEEP' | 'SKIP' | null; note: string | null; checked_at: Date; checker: string | null; resolved_at: Date | null }>`
        SELECT DISTINCT ON (c.room_id) c.id, c.room_id, r.number, f.name AS floor, c.found, c.desk_status, c.discrepancy, c.note, c.checked_at, u.full_name AS checker, c.resolved_at
        FROM room_occupancy_check c JOIN room r ON r.id = c.room_id LEFT JOIN floor f ON f.id = r.floor_id LEFT JOIN staff_user u ON u.id = c.checked_by
        WHERE c.tenant_id = ${currentTenant().tenantId} AND c.property_id = ${propertyId} AND c.business_date = ${p.business_date}::date
        ORDER BY c.room_id, c.checked_at DESC, c.seq DESC`.execute(trx);
      const open = latest.rows.filter((c) => c.discrepancy && !c.resolved_at);
      const house = await this.inHouse(trx, propertyId, open.map((c) => c.room_id));
      const items = open.filter((c) => (house.has(c.room_id) ? 'OCCUPIED' : 'VACANT') === c.desk_status)            // the desk has since caught up: no longer a disagreement
        .map((c) => ({ id: c.id, roomId: c.room_id, roomNumber: c.number, floor: c.floor, kind: c.discrepancy!, found: c.found, deskStatus: c.desk_status, note: c.note, checkedAt: c.checked_at, checkedBy: c.checker, stay: house.get(c.room_id) ?? null }))
        .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
      return { businessDate: p.business_date, items };
    });
  }

  async resolve(propertyId: string, id: string, userId: string, i: z.infer<typeof ResolveDiscrepancy>) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.updateTable('room_occupancy_check').set({ resolved_by: userId, resolved_at: new Date(this.clock.now()), resolution_note: i.note })
        .where('id', '=', id).where('property_id', '=', propertyId).where('discrepancy', 'is not', null).where('resolved_at', 'is', null).returning(['room_id', 'discrepancy']).executeTakeFirst();
      if (!r) throw fail(409, 'NOT_OPEN', 'This disagreement is not open');
      await this.audit.record(trx, { action: 'housekeeping.discrepancy_resolve', resourceType: 'room', resourceId: r.room_id, propertyId, note: i.note, after: { kind: r.discrepancy } });
      return { id, resolved: true };
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const id = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

@Controller('v1/properties/:propertyId/housekeeping')
export class HkAllocationController {
  constructor(@Inject(HkAllocationService) private readonly svc: HkAllocationService) {}

  @Get('team') @RequirePermission('housekeeping.assign', P)
  team(@Param('propertyId', id()) pid: string) { return this.svc.team(pid); }
  @Put('team/:userId') @RequirePermission('housekeeping.assign', P)
  profile(@Param('propertyId', id()) pid: string, @Param('userId', id()) userId: string, @Body() body: unknown) { return this.svc.setProfile(pid, userId, me(), parse(TeamProfile, body)); }
  @Post('allocate') @RequirePermission('housekeeping.assign', P) @HttpCode(200)
  allocate(@Param('propertyId', id()) pid: string, @Body() body: unknown) { return this.svc.allocate(pid, me(), parse(Allocate, body)); }

  @Post('rooms/:roomId/occupancy') @RequirePermission('housekeeping.update', P)
  found(@Param('propertyId', id()) pid: string, @Param('roomId', id()) roomId: string, @Body() body: unknown) { return this.svc.recordFound(pid, roomId, me(), parse(OccupancyCheck, body)); }
  @Get('discrepancies') @RequirePermission('housekeeping.view', P)
  list(@Param('propertyId', id()) pid: string) { return this.svc.discrepancies(pid); }
  @Post('discrepancies/:checkId/resolve') @RequirePermission('housekeeping.assign', P) @HttpCode(200)
  resolve(@Param('propertyId', id()) pid: string, @Param('checkId', id()) checkId: string, @Body() body: unknown) { return this.svc.resolve(pid, checkId, me(), parse(ResolveDiscrepancy, body)); }
}
