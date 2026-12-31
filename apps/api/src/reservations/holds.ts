import { Body, Controller, Delete, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 1, work package A7: while someone is making a booking or a quotation, the rooms they picked are held for a few minutes, so another desk cannot sell
 * the last one. They are counted like an option booking's rooms; the booking gives them back as it takes its own, and if nobody books they go back on sale
 * when the person gives up or the time runs out (the hold job, every half minute).
 */
type Trx = Transaction<DB>;
export const HOLD_MINUTES = 10;
const MAX_RENEWALS = 3;
/** The rooms one person may hold at a branch at once: as many as one booking can have. More would let one login take a hotel off sale. */
export const MAX_HELD_ROOMS = 10;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };

export const HoldRooms = z.object({ roomTypeId: uuid, arrival: businessDate, departure: businessDate, rooms: z.number().int().min(1).max(10).default(1), purpose: z.enum(['BOOKING', 'QUOTATION']).default('BOOKING') }).strict()
  .refine((v) => v.departure > v.arrival, 'departure must be after arrival');

@Injectable()
export class HoldsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(InventoryService) private readonly inv: InventoryService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(AuditService) private readonly audit: AuditService) {}

  private units(h: { property_id: string; room_type_id: string; arrival: string; departure: string; rooms: number; id: string }) {
    return { propertyId: h.property_id, roomTypeId: h.room_type_id, arrival: h.arrival, departure: h.departure, rooms: h.rooms, ref: { type: 'session_hold' as const, id: h.id } };
  }
  private until() { return new Date(this.clock.now() + HOLD_MINUTES * 60_000); }

  async create(propertyId: string, body: unknown) {
    const i = parse(HoldRooms, body);
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['status', 'business_date']).where('id', '=', propertyId).executeTakeFirst();
      if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
      if (i.arrival < p.business_date) throw fail(422, 'DATE_IN_PAST', `Arrival cannot be before the business date (${p.business_date})`);
      const rt = await trx.selectFrom('room_type').select('id').where('id', '=', i.roomTypeId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!rt) throw fail(404, 'NOT_FOUND', 'Room type not found');
      // one person's holds are taken one at a time, so two at once cannot both pass the limit
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`session-hold:${propertyId}:${me()}`}, 0))`.execute(trx);
      const held = Number((await sql<{ n: number }>`SELECT coalesce(sum(rooms), 0)::int AS n FROM inventory_session_hold WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId}
        AND user_id = ${me()} AND released_at IS NULL AND expires_at > ${new Date(this.clock.now())}`.execute(trx)).rows[0]?.n ?? 0);
      if (held + i.rooms > MAX_HELD_ROOMS) throw new HttpException({ code: 'HOLD_LIMIT', message: `You hold ${held} room${held === 1 ? '' : 's'} already. Book them or let them go first: one person may hold up to ${MAX_HELD_ROOMS} rooms at a time.`, held, limit: MAX_HELD_ROOMS }, 409);
      const row = { id: randomUUID(), property_id: propertyId, room_type_id: i.roomTypeId, arrival: i.arrival, departure: i.departure, rooms: i.rooms };
      await this.inv.hold(trx, this.units(row));                                     // AVAILABILITY_CHANGED when another desk took the last room
      const expiresAt = this.until();
      await trx.insertInto('inventory_session_hold').values({ ...row, tenant_id: currentTenant().tenantId, purpose: i.purpose, user_id: me(), expires_at: expiresAt }).execute();
      await this.audit.record(trx, { action: 'inventory.session_hold', resourceType: 'inventory_session_hold', resourceId: row.id, propertyId, after: { roomTypeId: i.roomTypeId, arrival: i.arrival, departure: i.departure, rooms: i.rooms, purpose: i.purpose } });
      return { id: row.id, expiresAt: expiresAt.toISOString(), minutes: HOLD_MINUTES };
    });
  }

  private async mine(trx: Trx, propertyId: string, id: string) {
    return trx.selectFrom('inventory_session_hold').selectAll().where('id', '=', id).where('property_id', '=', propertyId).where('user_id', '=', me()).forUpdate().executeTakeFirst();
  }

  /** A few minutes more, a few times: the guest is still deciding. */
  async renew(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const h = await this.mine(trx, propertyId, id);
      if (!h) throw fail(404, 'NOT_FOUND', 'Hold not found');
      if (h.released_at) throw fail(409, 'HOLD_LAPSED', 'These rooms are no longer held. Search again.');
      if (h.renewals >= MAX_RENEWALS) throw fail(409, 'HOLD_RENEW_LIMIT', `A hold can be renewed ${MAX_RENEWALS} times. Book the rooms or let them go.`);
      const expiresAt = this.until();
      await trx.updateTable('inventory_session_hold').set({ expires_at: expiresAt, renewals: sql`renewals + 1` as never }).where('id', '=', id).execute();
      return { id, expiresAt: expiresAt.toISOString(), renewalsLeft: MAX_RENEWALS - h.renewals - 1 };
    });
  }

  private async giveBack(trx: Trx, h: Parameters<HoldsService['units']>[0], reason: 'BOOKED' | 'GIVEN_UP' | 'LAPSED') {
    await this.inv.releaseHold(trx, this.units(h));
    await trx.updateTable('inventory_session_hold').set({ released_at: sql`now()` as never, release_reason: reason }).where('id', '=', h.id).execute();
  }

  /** The person gave up: the rooms go back on sale now. Releasing twice is harmless. */
  async release(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const h = await this.mine(trx, propertyId, id);
      if (!h) throw fail(404, 'NOT_FOUND', 'Hold not found');
      if (h.released_at) return { released: false };
      await this.giveBack(trx, h, 'GIVEN_UP');
      return { released: true };
    });
  }

  /** The booking is being made: its own holds give their rooms back in the same transaction, just before the booking takes them. Lapsed ones are skipped. */
  async consume(trx: Trx, propertyId: string, userId: string, ids: string[]) {
    for (const id of [...new Set(ids)]) {
      const h = await trx.selectFrom('inventory_session_hold').selectAll().where('id', '=', id).where('property_id', '=', propertyId).where('user_id', '=', userId).where('released_at', 'is', null).forUpdate().executeTakeFirst();
      if (h) await this.giveBack(trx, h, 'BOOKED');
    }
  }

  /** Holds whose time ran out go back on sale (the hold job). */
  async expireDue() {
    return this.tdb.tx(async (trx) => {
      const due = await trx.selectFrom('inventory_session_hold').selectAll().where('released_at', 'is', null).where('expires_at', '<=', new Date(this.clock.now())).orderBy('expires_at').limit(200).forUpdate().skipLocked().execute();
      for (const h of due) await this.giveBack(trx, h, 'LAPSED');
      return due.length;
    });
  }
}

@Controller('v1/properties/:propertyId')
export class HoldsController {
  constructor(@Inject(HoldsService) private readonly svc: HoldsService) {}
  @Post('holds') @RequirePermission('reservation.create', P) create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.create(pid, b); }
  @Post('holds/:id/renew') @RequirePermission('reservation.create', P) @HttpCode(200) renew(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.renew(pid, id); }
  @Delete('holds/:id') @RequirePermission('reservation.create', P) @HttpCode(200) release(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.release(pid, id); }
}
