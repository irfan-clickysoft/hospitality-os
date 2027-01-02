import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Front desk extras, J1 (docs/opera-gap-analysis/04-phase-3-plan.md): the calls on a booking (register 04.31). Who rang or was rung, when, and what was
 * agreed, so that the next person at the desk knows it. A call back a guest asked the voice agent for goes on its booking when it is closed, or afterwards.
 * A call put down by mistake is taken off the list; the record of it stays in the database and the audit log.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

const LogCall = z.object({
  direction: z.enum(['IN', 'OUT']), withName: z.string().trim().min(1).max(120),
  phone: z.string().trim().regex(/^\+?[0-9 ()-]{3,29}$/, 'a phone number').optional(),
  /** When it was, if not just now. */
  at: z.iso.datetime({ offset: true }).optional(),
  answered: z.boolean().default(true), note: z.string().trim().min(2).max(1000),
}).strict();
const LinkCallback = z.object({ confirmationNo: z.string().trim().min(3).max(30) }).strict();

/** Puts a call back that was dealt with on a booking of this branch, named by its number. */
export async function callbackToBooking(trx: Trx, audit: AuditService, propertyId: string, callbackId: string, confirmationNo: string, at: Date) {
  const r = await trx.selectFrom('reservation').select(['id', 'confirmation_no']).where('property_id', '=', propertyId).where(sql<string>`upper(confirmation_no)`, '=', confirmationNo.toUpperCase()).executeTakeFirst();
  if (!r) throw fail(404, 'BOOKING_NOT_FOUND', `No booking ${confirmationNo} at this branch`);
  const c = await trx.selectFrom('callback_request').select(['name', 'phone', 'topic', 'outcome', 'reservation_id']).where('id', '=', callbackId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
  if (!c) throw fail(404, 'NOT_FOUND', 'No such call back');
  if (c.reservation_id) throw fail(409, 'CALLBACK_LINKED', 'This call back is already on a booking');
  await trx.updateTable('callback_request').set({ reservation_id: r.id }).where('id', '=', callbackId).execute();
  await trx.insertInto('booking_call').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: r.id, direction: 'OUT', with_name: c.name, phone: c.phone, called_at: at,
    note: c.outcome ? `${c.topic}\n${c.outcome}` : c.topic, callback_id: callbackId, created_by: me() }).execute();
  await audit.record(trx, { action: 'reservation.call.callback', resourceType: 'reservation', resourceId: r.id, propertyId, after: { callbackId } });
  return { reservationId: r.id, confirmationNo: r.confirmation_no };
}

/** Bookings a caller may have rung about: a guest with the same number, the stay not over for more than a month. At most five for each number. */
export async function bookingsByPhone(trx: Trx, propertyId: string, phones: string[]) {
  const tails = [...new Set(phones.map(tail).filter((x) => x.length === 9))];
  const out = new Map<string, Array<{ reservationId: string; confirmationNo: string; guest: string; arrival: string }>>();
  if (!tails.length) return out;
  const rows = (await sql<{ tail: string; id: string; no: string; guest: string; arrival: string }>`SELECT right(g.phone_norm, 9) AS tail, r.id, r.confirmation_no AS no, g.full_name AS guest, min(l.arrival)::text AS arrival
    FROM guest g JOIN reservation r ON r.tenant_id = g.tenant_id AND r.guest_id = g.id JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id
    WHERE g.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND right(g.phone_norm, 9) IN (${sql.join(tails)}) AND r.status NOT IN ('CANCELLED','NO_SHOW') AND l.departure >= p.business_date - 30
    GROUP BY 1, 2, 3, 4 ORDER BY min(l.arrival), r.id`.execute(trx)).rows;
  for (const r of rows) { const list = out.get(r.tail) ?? []; if (list.length < 5) list.push({ reservationId: r.id, confirmationNo: r.no, guest: r.guest, arrival: r.arrival }); out.set(r.tail, list); }
  return out;
}
export const tail = (phone: string) => phone.replace(/\D/g, '').slice(-9);

@Injectable()
export class CallLogService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  private async booking(trx: Trx, propertyId: string, id: string) {
    if (!(await trx.selectFrom('reservation').select('id').where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst())) throw fail(404, 'NOT_FOUND', 'Reservation not found');
  }
  private async rows(trx: Trx, reservationId: string) {
    const rows = await trx.selectFrom('booking_call as c').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'c.created_by').onRef('u.tenant_id', '=', 'c.tenant_id'))
      .select(['c.id', 'c.direction', 'c.with_name', 'c.phone', 'c.called_at', 'c.answered', 'c.note', 'c.callback_id', 'u.full_name as by']).where('c.reservation_id', '=', reservationId).where('c.removed_at', 'is', null).orderBy('c.called_at', 'desc').orderBy('c.created_at', 'desc').execute();
    return { items: rows.map((r) => ({ id: r.id, direction: r.direction, withName: r.with_name, phone: r.phone, at: r.called_at, answered: r.answered, note: r.note, fromCallback: !!r.callback_id, by: r.by })) };
  }
  list(propertyId: string, reservationId: string) { return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return this.rows(trx, reservationId); }); }

  add(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(LogCall, body); const now = this.clock.now(); const at = i.at ? new Date(i.at) : new Date(now);
    if (at.getTime() > now + 60_000) throw fail(422, 'CALL_IN_FUTURE', 'A call is written down after it was made');
    return this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const c = await trx.insertInto('booking_call').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, direction: i.direction, with_name: i.withName, phone: i.phone ?? null, called_at: at, answered: i.answered, note: i.note, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'reservation.call.add', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { callId: c.id, direction: i.direction, answered: i.answered } });
      return this.rows(trx, reservationId);
    });
  }

  remove(propertyId: string, reservationId: string, callId: string) {
    return this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const c = await trx.updateTable('booking_call').set({ removed_by: me(), removed_at: new Date(this.clock.now()) }).where('id', '=', callId).where('reservation_id', '=', reservationId).where('removed_at', 'is', null).returning(['id', 'callback_id']).executeTakeFirst();
      if (!c) throw fail(404, 'NOT_FOUND', 'No such call on this booking');
      if (c.callback_id) await trx.updateTable('callback_request').set({ reservation_id: null }).where('id', '=', c.callback_id).execute();      // it can then be put on the right booking
      await this.audit.record(trx, { action: 'reservation.call.remove', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { callId } });
      return this.rows(trx, reservationId);
    });
  }

  /** A call back closed before, put on its booking now. */
  link(propertyId: string, callbackId: string, body: unknown) {
    const i = parse(LinkCallback, body);
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('callback_request').select(['status', 'done_at']).where('id', '=', callbackId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!c) throw fail(404, 'NOT_FOUND', 'No such call back');
      if (c.status !== 'DONE') throw fail(409, 'CALLBACK_NOT_DONE', 'Only a call that was made goes on a booking');
      return callbackToBooking(trx, this.audit, propertyId, callbackId, i.confirmationNo, new Date(c.done_at!));
    });
  }
}

@Controller('v1/properties/:propertyId')
export class CallLogController {
  constructor(@Inject(CallLogService) private readonly svc: CallLogService) {}
  @Get('reservations/:id/calls') @RequirePermission('reservation.view', P) list(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.list(pid, id); }
  @Post('reservations/:id/calls') @RequirePermission('reservation.modify', P) add(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.add(pid, id, b); }
  @Post('reservations/:id/calls/:callId/remove') @HttpCode(200) @RequirePermission('reservation.modify', P) remove(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('callId', uuid()) cid: string) { return this.svc.remove(pid, id, cid); }
  @Post('callbacks/:callbackId/booking') @HttpCode(200) @RequirePermission('reservation.create', P) link(@Param('propertyId', uuid()) pid: string, @Param('callbackId', uuid()) cid: string, @Body() b: unknown) { return this.svc.link(pid, cid, b); }
}
