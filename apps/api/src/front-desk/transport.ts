import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D4, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): pick-ups and drop-offs (14.06).
 * A transfer is booked on a stay as an extra (D1: which way, the day and time, the flight, where to meet, its charge). Here the desk keeps the branch's
 * drivers (a name, a phone, the car), gives each transfer its driver, and marks the trip done. Today's list of extras shows the driver; the desk can send
 * the driver the details by WhatsApp from there.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const phone = z.string().trim().regex(/^\+?[0-9 ()-]{7,20}$/, 'a phone number');

export const CreateDriver = z.object({ name: z.string().trim().min(2).max(80), phone: phone.nullish(), vehicle: z.string().trim().min(2).max(60).nullish() }).strict();
export const UpdateDriver = z.object({ name: z.string().trim().min(2).max(80).optional(), phone: phone.nullish(), vehicle: z.string().trim().min(2).max(60).nullish(), active: z.boolean().optional() }).strict();
export const SetDriver = z.object({ driverId: uuid.nullable() }).strict();
export const SetTrip = z.object({ done: z.boolean() }).strict();

type DriverRow = { id: string; name: string; phone: string | null; vehicle: string | null; active: boolean };
const view = (d: DriverRow) => ({ id: d.id, name: d.name, phone: d.phone, vehicle: d.vehicle, active: d.active });

@Injectable()
export class TransportService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  async drivers(propertyId: string) {
    return this.tdb.tx(async (trx) => ({ items: (await trx.selectFrom('driver').select(['id', 'name', 'phone', 'vehicle', 'active']).where('property_id', '=', propertyId).orderBy('active', 'desc').orderBy('name').execute()).map(view) }));
  }
  async createDriver(propertyId: string, body: unknown) {
    const i = parse(CreateDriver, body);
    return this.tdb.tx(async (trx) => {
      let row: DriverRow;
      try {
        row = await trx.insertInto('driver').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, name: i.name, phone: i.phone ?? null, vehicle: i.vehicle ?? null, created_by: me() })
          .returning(['id', 'name', 'phone', 'vehicle', 'active']).executeTakeFirstOrThrow();
      } catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DRIVER_EXISTS', `There is already a driver called ${i.name}`); throw e; }
      await this.audit.record(trx, { action: 'transport.driver_add', resourceType: 'driver', resourceId: row.id, propertyId, after: i });
      return view(row);
    });
  }
  async updateDriver(propertyId: string, id: string, body: unknown) {
    const i = parse(UpdateDriver, body);
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('driver').select(['id', 'name', 'phone', 'vehicle', 'active']).where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!cur) throw fail(404, 'NOT_FOUND', 'Driver not found');
      try {
        await trx.updateTable('driver').set({ ...(i.name !== undefined ? { name: i.name } : {}), ...(i.phone !== undefined ? { phone: i.phone ?? null } : {}), ...(i.vehicle !== undefined ? { vehicle: i.vehicle ?? null } : {}),
          ...(i.active !== undefined ? { active: i.active } : {}) }).where('id', '=', id).execute();
      } catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DRIVER_EXISTS', `There is already a driver called ${i.name ?? cur.name}`); throw e; }
      const after = await trx.selectFrom('driver').select(['id', 'name', 'phone', 'vehicle', 'active']).where('id', '=', id).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'transport.driver_change', resourceType: 'driver', resourceId: id, propertyId, before: view(cur), after: view(after) });
      return view(after);
    });
  }

  private async transfer(trx: Trx, propertyId: string, extraId: string) {
    const x = await trx.selectFrom('stay_extra').select(['id', 'reservation_id', 'kind', 'name', 'service_date', 'cancelled_at', 'driver_id', 'trip_done_at']).where('id', '=', extraId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!x) throw fail(404, 'NOT_FOUND', 'Extra not found');
    if (x.kind !== 'TRANSFER') throw fail(422, 'NOT_A_TRANSFER', 'Only a pick-up or drop-off has a driver');
    if (x.cancelled_at) throw fail(409, 'EXTRA_GONE', 'This transfer was cancelled');
    return x;
  }
  async setDriver(propertyId: string, extraId: string, body: unknown) {
    const i = parse(SetDriver, body);
    return this.tdb.tx(async (trx) => {
      const x = await this.transfer(trx, propertyId, extraId);
      let d: DriverRow | undefined;
      if (i.driverId) {
        d = await trx.selectFrom('driver').select(['id', 'name', 'phone', 'vehicle', 'active']).where('id', '=', i.driverId).where('property_id', '=', propertyId).executeTakeFirst();
        if (!d) throw fail(404, 'NOT_FOUND', 'Driver not found');
        if (!d.active) throw fail(422, 'DRIVER_INACTIVE', `${d.name} is no longer on the list of drivers`);
      }
      await trx.updateTable('stay_extra').set({ driver_id: i.driverId }).where('id', '=', extraId).execute();
      await this.audit.record(trx, { action: 'transport.driver', resourceType: 'reservation', resourceId: x.reservation_id, propertyId, after: { extra: x.name, date: String(x.service_date), driver: d?.name ?? null } });
      return { id: extraId, driver: d ? view(d) : null, tripDone: !!x.trip_done_at };
    });
  }
  async setTrip(propertyId: string, extraId: string, body: unknown) {
    const i = parse(SetTrip, body);
    return this.tdb.tx(async (trx) => {
      const x = await this.transfer(trx, propertyId, extraId);
      if (i.done === !!x.trip_done_at) return { id: extraId, tripDone: i.done };
      await trx.updateTable('stay_extra').set(i.done ? { trip_done_at: new Date(), trip_done_by: me() } : { trip_done_at: null, trip_done_by: null }).where('id', '=', extraId).execute();
      await this.audit.record(trx, { action: i.done ? 'transport.trip_done' : 'transport.trip_undone', resourceType: 'reservation', resourceId: x.reservation_id, propertyId, after: { extra: x.name, date: String(x.service_date) } });
      return { id: extraId, tripDone: i.done };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class TransportController {
  constructor(@Inject(TransportService) private readonly svc: TransportService) {}
  @Get('drivers') @RequirePermission('reservation.view', P) drivers(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.drivers(pid); }
  @Post('drivers') @RequirePermission('reservation.modify', P) create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.createDriver(pid, b); }
  @Patch('drivers/:id') @RequirePermission('reservation.modify', P) update(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.updateDriver(pid, id, b); }
  @Put('extras/:extraId/driver') @RequirePermission('reservation.modify', P) driver(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('extraId', new ParseUUIDPipe()) x: string, @Body() b: unknown) { return this.svc.setDriver(pid, x, b); }
  @Post('extras/:extraId/trip') @HttpCode(200) @RequirePermission('reservation.modify', P) trip(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('extraId', new ParseUUIDPipe()) x: string, @Body() b: unknown) { return this.svc.setTrip(pid, x, b); }
}
