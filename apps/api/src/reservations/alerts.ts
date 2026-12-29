import { Body, Controller, ForbiddenException, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/**
 * Check-in or check-out waits until the booking's alerts for that moment are marked done by someone at the desk (or taken off): every way in or
 * out goes through here, so a screen that does not show them, or a call straight to the API, cannot step past them.
 */
export async function assertNoOpenAlerts(trx: Trx, reservationId: string, moment: 'CHECK_IN' | 'CHECK_OUT') {
  const open = await trx.selectFrom('reservation_alert').select(['id', 'message']).where('reservation_id', '=', reservationId).where('moment', '=', moment)
    .where('done_at', 'is', null).where('removed_at', 'is', null).orderBy('created_at').orderBy('id').execute();
  if (open.length) throw new HttpException({ code: 'ALERTS_OPEN', message: `${moment === 'CHECK_IN' ? 'Check-in' : 'Check-out'} waits until the booking’s alerts are marked done: ${open.map((a) => a.message).join(' · ')}`.slice(0, 600),
    alerts: open.map((a) => ({ id: a.id, message: a.message })), reservationId }, 409);
}
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

/** How many alerts a booking can have waiting at once: enough for real use, and a list the desk can still read. */
export const MAX_OPEN_ALERTS = 10;
export const MOMENTS = ['CHECK_IN', 'CHECK_OUT'] as const;
export const AddAlert = z.object({ moment: z.enum(MOMENTS), message: z.string().trim().min(2).max(500) }).strict();
export const RemoveAlert = z.object({ reason: z.string().trim().max(200).optional() }).strict();

type Row = { id: string; moment: 'CHECK_IN' | 'CHECK_OUT'; message: string; created_at: Date; created_by: string | null; by_name: string | null; done_at: Date | null; done_name: string | null; removed_at: Date | null };
const view = (a: Row) => ({ id: a.id, moment: a.moment, message: a.message, createdAt: a.created_at, createdBy: a.by_name, doneAt: a.done_at, doneBy: a.done_name, removedAt: a.removed_at,
  state: a.done_at ? 'DONE' as const : a.removed_at ? 'REMOVED' as const : 'OPEN' as const });

/**
 * Booking alerts (Phase 1, A1): a note on a booking that pops up at check-in or at check-out ("collect the company's letter", "guest's birthday:
 * cake at 8"). It stays until someone marks it done, which records who and when, or takes it off.
 */
@Injectable()
export class AlertsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}

  private rows(trx: Trx, reservationId: string, openOnly: boolean) {
    let q = trx.selectFrom('reservation_alert as a').leftJoin('staff_user as c', 'c.id', 'a.created_by').leftJoin('staff_user as d', 'd.id', 'a.done_by')
      .select(['a.id', 'a.moment', 'a.message', 'a.created_at', 'a.created_by', 'c.full_name as by_name', 'a.done_at', 'd.full_name as done_name', 'a.removed_at'])
      .where('a.reservation_id', '=', reservationId).orderBy('a.created_at').orderBy('a.id');
    if (openOnly) q = q.where('a.done_at', 'is', null).where('a.removed_at', 'is', null);
    return q.execute() as Promise<Row[]>;
  }
  /** The alerts still waiting on a booking, for its detail. */
  async openIn(trx: Trx, reservationId: string) { return (await this.rows(trx, reservationId, true)).map(view); }

  private async booking(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'status']).where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw err(404, 'NOT_FOUND', 'Reservation not found');
    return r;
  }
  private async alert(trx: Trx, propertyId: string, reservationId: string, alertId: string) {
    const a = await trx.selectFrom('reservation_alert').selectAll().where('id', '=', alertId).where('reservation_id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!a) throw err(404, 'NOT_FOUND', 'No such alert on this booking');
    if (a.done_at || a.removed_at) throw err(409, 'ALERT_CLOSED', a.done_at ? 'This alert is already done' : 'This alert was taken off');
    return a;
  }

  /** Every alert of a booking, done and taken off included, oldest first. */
  list(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return { items: (await this.rows(trx, reservationId, false)).map(view) }; });
  }

  add(propertyId: string, reservationId: string, userId: string, i: z.infer<typeof AddAlert>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.booking(trx, propertyId, reservationId);
      if (['CHECKED_OUT', 'CANCELLED', 'NO_SHOW'].includes(r.status)) throw err(409, 'ALERT_BOOKING_CLOSED', 'This booking is closed, so an alert on it would never pop up');
      if (i.moment === 'CHECK_IN' && r.status === 'CHECKED_IN') throw err(409, 'ALERT_AFTER_CHECK_IN', 'The guest is already in, so a check-in alert would never pop up. Use one for check-out.');
      const open = await trx.selectFrom('reservation_alert').select((eb) => eb.fn.countAll<string>().as('n')).where('reservation_id', '=', reservationId).where('done_at', 'is', null).where('removed_at', 'is', null).executeTakeFirstOrThrow();
      if (Number(open.n) >= MAX_OPEN_ALERTS) throw err(409, 'TOO_MANY_ALERTS', `A booking can have ${MAX_OPEN_ALERTS} alerts waiting at most. Mark some done first.`);
      const a = await trx.insertInto('reservation_alert').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, moment: i.moment, message: i.message, created_by: userId })
        .returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'reservation.alert.add', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { alertId: a.id, moment: i.moment, message: i.message } });
      return { items: (await this.rows(trx, reservationId, false)).map(view) };
    });
  }

  /**
   * Seen and dealt with: whoever does it is recorded. Marking it done lets the check-in or check-out go ahead, so it is for whoever may do that step
   * (or change the booking), not for everyone who can only look at it (a read-only login, the accountant, the night auditor).
   */
  done(propertyId: string, reservationId: string, alertId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const a = await this.alert(trx, propertyId, reservationId, alertId);
      const rights = [a.moment === 'CHECK_IN' ? 'frontdesk.check_in' : 'frontdesk.check_out', 'reservation.modify'];
      let allowed = false;
      for (const permission of rights) if (!allowed) allowed = (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW';
      if (!allowed) throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: `Marking a ${a.moment === 'CHECK_IN' ? 'check-in' : 'check-out'} alert done needs the "${rights[0]}" or "reservation.modify" permission` });
      await trx.updateTable('reservation_alert').set({ done_by: userId, done_at: new Date() }).where('id', '=', a.id).execute();
      await this.audit.record(trx, { action: 'reservation.alert.done', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { alertId: a.id, moment: a.moment } });
      return { items: (await this.rows(trx, reservationId, false)).map(view) };
    });
  }

  /** Taken off without being done: no longer needed, or added by mistake. Kept, with who took it off. */
  remove(propertyId: string, reservationId: string, alertId: string, userId: string, i: z.infer<typeof RemoveAlert>) {
    return this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const a = await this.alert(trx, propertyId, reservationId, alertId);
      await trx.updateTable('reservation_alert').set({ removed_by: userId, removed_at: new Date() }).where('id', '=', a.id).execute();
      await this.audit.record(trx, { action: 'reservation.alert.remove', resourceType: 'reservation', resourceId: reservationId, propertyId, before: { alertId: a.id, moment: a.moment, message: a.message }, after: { reason: i.reason ?? null } });
      return { items: (await this.rows(trx, reservationId, false)).map(view) };
    });
  }
}

@Controller('v1/properties/:propertyId/reservations/:id/alerts')
export class AlertsController {
  constructor(@Inject(AlertsService) private readonly svc: AlertsService) {}

  @Get() @RequirePermission('reservation.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.list(pid, id); }
  @Post() @RequirePermission('reservation.modify', P)
  add(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.add(pid, id, me(), parse(AddAlert, body)); }
  /** The person at the desk when it pops up marks it done: whoever may check the guest in (or out) at that moment, or change the booking. Who did it is recorded. */
  @Post(':alertId/done') @RequirePermission('reservation.view', P) @HttpCode(200)
  done(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('alertId', uuid()) alertId: string) { return this.svc.done(pid, id, alertId, me()); }
  @Post(':alertId/remove') @RequirePermission('reservation.modify', P) @HttpCode(200)
  remove(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('alertId', uuid()) alertId: string, @Body() body: unknown) { return this.svc.remove(pid, id, alertId, me(), parse(RemoveAlert, body ?? {})); }
}
