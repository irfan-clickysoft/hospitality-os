import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays, nightsOf } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { AvailabilityError, InventoryService } from '../inventory/inventory.service.js';
import { QuoteSigner } from '../rates/quote-signer.js';
import { businessDate, uuid as uuidS } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { ReservationsService } from './reservations.service.js';
import { CANCEL_CODES } from './cancel-reasons.js';
import * as S from './schemas.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
/** Cancel the group; with `cancelBookings` every booking made for it that has not arrived is cancelled too, under one reason. */
export const CancelGroup = z.object({ cancelBookings: z.boolean().default(false), reason: z.string().trim().min(3).max(300).optional(), code: z.enum(CANCEL_CODES).optional(), initiator: z.enum(['GUEST', 'PROPERTY', 'CHANNEL', 'COMPANY', 'SYSTEM']).optional(), waiveFee: z.boolean().default(false) }).strict();
const BlockIn = z.object({ roomTypeId: uuidS, arrival: businessDate, departure: businessDate, rooms: z.number().int().min(1).max(100) }).strict();
const GroupIn = z.object({
  name: z.string().trim().min(2).max(120), contactName: z.string().trim().min(2).max(120), contactPhone: z.string().trim().min(5).max(30).optional(), contactEmail: z.string().trim().email().max(200).optional(),
  companyId: uuidS.optional(), cutoffDate: businessDate, notes: z.string().trim().max(1000).optional(), blocks: z.array(BlockIn).min(1).max(20),
}).strict();
const ListQ = z.object({ status: z.enum(['OPEN', 'CANCELLED']).optional() });
const days = (a: string, b: string) => nightsOf(a, b, 400);

/** Group bookings: a named group holds a block of rooms until a cutoff date. Every booking made for the group takes a room out of the block, and rooms nobody took go back on sale at the cutoff. */
@Injectable()
export class GroupsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(InventoryService) private readonly inv: InventoryService, @Inject(ReservationsService) private readonly res: ReservationsService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner, @Inject(IdempotencyService) private readonly idem: IdempotencyService, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async addBlock(trx: Trx, propertyId: string, groupId: string, b: z.infer<typeof BlockIn>, today: string) {
    if (b.arrival < today) throw err(422, 'GROUP_DATES_PAST', 'A block cannot start in the past');
    if (!(await trx.selectFrom('room_type').select('id').where('id', '=', b.roomTypeId).where('property_id', '=', propertyId).executeTakeFirst())) throw err(404, 'NOT_FOUND', 'No such room type at this property');
    const nights = days(b.arrival, b.departure);
    await this.inv.ensureHorizon(trx, propertyId, b.arrival, b.departure, b.roomTypeId);
    try { await this.inv.block(trx, { propertyId, roomTypeId: b.roomTypeId, arrival: b.arrival, departure: b.departure, rooms: b.rooms }); }
    catch (e) { if (e instanceof HttpException && !(e instanceof AvailabilityError)) throw e; throw err(409, 'GROUP_NOT_ENOUGH_ROOMS', `Not enough free rooms of this type on every night from ${b.arrival} to ${b.departure}`); }
    const id = (await trx.insertInto('group_block').values({ tenant_id: currentTenant().tenantId, group_id: groupId, property_id: propertyId, room_type_id: b.roomTypeId, arrival: b.arrival, departure: b.departure, rooms: b.rooms } as never).returning('id').executeTakeFirstOrThrow()).id;
    for (const d of nights) await trx.insertInto('group_block_night').values({ tenant_id: currentTenant().tenantId, block_id: id, business_date: d, rooms: b.rooms } as never).execute();
    return id;
  }
  async create(propertyId: string, userId: string, i: z.infer<typeof GroupIn>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId); const first = i.blocks.map((b) => b.arrival).sort()[0]!;
      if (i.cutoffDate < p.business_date) throw err(422, 'GROUP_CUTOFF_PAST', 'The cutoff date cannot be in the past');
      if (i.cutoffDate > first) throw err(422, 'GROUP_CUTOFF_AFTER_ARRIVAL', 'The cutoff date must be on or before the first arrival');
      if (i.companyId && !(await trx.selectFrom('company').select('id').where('id', '=', i.companyId).executeTakeFirst())) throw err(404, 'NOT_FOUND', 'No such company');
      const seq = Number((await trx.selectFrom('reservation_group').select((e) => e.fn.max('seq').as('m')).where('property_id', '=', propertyId).executeTakeFirst())?.m ?? 0) + 1;
      const g = await trx.insertInto('reservation_group').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, seq, name: i.name, contact_name: i.contactName, contact_phone: i.contactPhone ?? null, contact_email: i.contactEmail ?? null, company_id: i.companyId ?? null, cutoff_date: i.cutoffDate, notes: i.notes ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      for (const b of i.blocks) await this.addBlock(trx, propertyId, g.id, b, p.business_date);
      await this.audit.record(trx, { action: 'group.create', resourceType: 'reservation_group', resourceId: g.id, propertyId, after: { seq, name: i.name, blocks: i.blocks.length } });
      return { id: g.id, code: this.code(seq) };
    });
  }
  private code(seq: number) { return `GRP-${String(seq).padStart(4, '0')}`; }
  async addBlockTo(propertyId: string, id: string, b: z.infer<typeof BlockIn>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId); const g = await this.one(trx, propertyId, id); if (g.status !== 'OPEN') throw err(409, 'GROUP_CLOSED', 'This group is cancelled');
      if (b.arrival < g.cutoff_date) throw err(422, 'GROUP_CUTOFF_AFTER_ARRIVAL', 'The cutoff date must be on or before the first arrival');
      return { id: await this.addBlock(trx, propertyId, id, b, p.business_date) };
    });
  }
  private async one(trx: Trx, propertyId: string, id: string) {
    const g = await trx.selectFrom('reservation_group').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst(); if (!g) throw err(404, 'NOT_FOUND', 'No such group'); return g;
  }
  /** Rooms in each block: how many were held, how many bookings took one, how many are still waiting. */
  private async blocks(trx: Trx, groupIds: string[]) {
    if (!groupIds.length) return [];
    const r = await sql<{ id: string; group_id: string; room_type_id: string; code: string; name: string; arrival: string; departure: string; rooms: number; released_at: string | null; picked: number; remaining: number; nights: number }>`
      SELECT b.id, b.group_id, b.room_type_id, rt.code, rt.name, b.arrival::text, b.departure::text, b.rooms, b.released_at::text,
        coalesce(sum(n.picked), 0)::int AS picked, coalesce(sum(n.rooms - n.picked), 0)::int AS remaining, count(n.business_date)::int AS nights
      FROM group_block b JOIN room_type rt ON rt.tenant_id = b.tenant_id AND rt.id = b.room_type_id LEFT JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id
      WHERE b.group_id = ANY(${groupIds}::uuid[]) GROUP BY b.tenant_id, b.id, rt.code, rt.name ORDER BY b.arrival, rt.code`.execute(trx);
    return r.rows.map((b) => ({ id: b.id, groupId: b.group_id, roomTypeId: b.room_type_id, roomType: `${b.code} ${b.name}`, arrival: b.arrival, departure: b.departure, rooms: b.rooms, nights: b.nights, roomNights: b.rooms * b.nights, pickedNights: b.picked, waitingNights: b.released_at ? 0 : b.remaining, releasedAt: b.released_at }));
  }
  private summary(blocks: Awaited<ReturnType<GroupsService['blocks']>>) {
    const held = blocks.reduce((s, b) => s + b.roomNights, 0), picked = blocks.reduce((s, b) => s + b.pickedNights, 0), waiting = blocks.reduce((s, b) => s + b.waitingNights, 0);
    return { roomNightsHeld: held, roomNightsPickedUp: picked, roomNightsWaiting: waiting, roomNightsReleased: held - picked - waiting, pickupPct: held ? Math.round((picked * 1000) / held) / 10 : 0 };
  }
  async list(propertyId: string, status?: string) {
    return this.tdb.tx(async (trx) => {
      let q = trx.selectFrom('reservation_group').selectAll().where('property_id', '=', propertyId); if (status) q = q.where('status', '=', status as 'OPEN');
      const gs = await q.orderBy('seq', 'desc').execute(); const bl = await this.blocks(trx, gs.map((g) => g.id));
      return { items: gs.map((g) => { const mine = bl.filter((b) => b.groupId === g.id); const arr = mine.map((b) => b.arrival).sort(); const dep = mine.map((b) => b.departure).sort();
        return { id: g.id, code: this.code(g.seq), name: g.name, contactName: g.contact_name, cutoffDate: String(g.cutoff_date).slice(0, 10), status: g.status, arrival: arr[0] ?? null, departure: dep[dep.length - 1] ?? null, ...this.summary(mine) }; }) };
    });
  }
  async get(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const g = await this.one(trx, propertyId, id); const bl = await this.blocks(trx, [id]);
      const rs = await sql<{ id: string; confirmation_no: string; status: string; guest: string; rooms: number }>`
        SELECT r.id, r.confirmation_no, r.status, gu.full_name AS guest, (SELECT count(*)::int FROM reservation_room x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id) AS rooms
        FROM reservation r JOIN guest gu ON gu.tenant_id = r.tenant_id AND gu.id = r.guest_id WHERE r.group_id = ${id} ORDER BY r.created_at`.execute(trx);
      return { id: g.id, code: this.code(g.seq), name: g.name, contactName: g.contact_name, contactPhone: g.contact_phone, contactEmail: g.contact_email, companyId: g.company_id, cutoffDate: String(g.cutoff_date).slice(0, 10), status: g.status, notes: g.notes, blocks: bl, summary: this.summary(bl),
        reservations: rs.rows.map((r) => ({ id: r.id, confirmationNo: r.confirmation_no, status: r.status, guest: r.guest, rooms: r.rooms })) };
    });
  }
  /** Book a room (or several) for the group: each room comes out of the block, and the booking is linked to the group. */
  async book(propertyId: string, userId: string, id: string, key: string, i: z.infer<typeof S.CreateReservation>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/groups/${id}/reservations`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.bookIn(trx, propertyId, userId, id, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  async bookIn(trx: Trx, propertyId: string, userId: string, id: string, i: z.infer<typeof S.CreateReservation>) {
    const g = await this.one(trx, propertyId, id); if (g.status !== 'OPEN') throw err(409, 'GROUP_CLOSED', 'This group is cancelled');
    const now = this.clock.now();
    for (const l of i.lines) {
      const c = this.signer.verify(l.quoteToken, now);
      const blk = await sql<{ id: string }>`
        SELECT b.id FROM group_block b WHERE b.tenant_id = ${currentTenant().tenantId} AND b.group_id = ${id} AND b.property_id = ${propertyId} AND b.room_type_id = ${c.roomTypeId} AND b.released_at IS NULL
          AND b.arrival <= ${c.arrival}::date AND b.departure >= ${c.departure}::date
          AND (SELECT count(*) FROM group_block_night n WHERE n.tenant_id = b.tenant_id AND n.block_id = b.id AND n.business_date >= ${c.arrival}::date AND n.business_date < ${c.departure}::date AND n.picked < n.rooms) = (${c.departure}::date - ${c.arrival}::date)
        ORDER BY b.arrival, b.id LIMIT 1 FOR UPDATE`.execute(trx);
      const b = blk.rows[0]; if (!b) throw err(409, 'GROUP_BLOCK_EMPTY', 'The group has no room of this type left in its block for these dates');
      await sql`UPDATE group_block_night SET picked = picked + 1 WHERE tenant_id = ${currentTenant().tenantId} AND block_id = ${b.id} AND business_date >= ${c.arrival}::date AND business_date < ${c.departure}::date`.execute(trx);
      await this.inv.unblock(trx, { propertyId, roomTypeId: c.roomTypeId, arrival: c.arrival, departure: c.departure, rooms: 1 });
    }
    const out = await this.res.createIn(trx, propertyId, userId, i);
    await trx.updateTable('reservation').set({ group_id: id } as never).where('id', '=', out.id as string).execute();
    await this.audit.record(trx, { action: 'group.book', resourceType: 'reservation_group', resourceId: id, propertyId, after: { reservationId: out.id, lines: i.lines.length } });
    return { ...out, groupId: id };
  }
  /** Gives the rooms nobody took back to general sale. */
  private async releaseBlocks(trx: Trx, propertyId: string, groupIds: string[]) {
    let released = 0;
    const blocks = await trx.selectFrom('group_block').selectAll().where('group_id', 'in', groupIds).where('released_at', 'is', null).execute();
    for (const b of blocks) {
      const nights = await trx.selectFrom('group_block_night').select(['business_date', 'rooms', 'picked']).where('block_id', '=', b.id).execute();
      for (const n of nights) { const left = n.rooms - n.picked; if (left > 0) { const d = String(n.business_date).slice(0, 10); await this.inv.unblock(trx, { propertyId, roomTypeId: b.room_type_id, arrival: d, departure: addDays(d, 1), rooms: left }); released += left; } }
      await trx.updateTable('group_block').set({ released_at: new Date().toISOString() } as never).where('id', '=', b.id).execute();
    }
    return released;
  }
  async release(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      await this.one(trx, propertyId, id); const roomNights = await this.releaseBlocks(trx, propertyId, [id]);
      await this.audit.record(trx, { action: 'group.release', resourceType: 'reservation_group', resourceId: id, propertyId, after: { roomNights } });
      return { releasedRoomNights: roomNights };
    });
  }
  /**
   * Cancels a group. With bookings still live it asks first (GROUP_HAS_BOOKINGS, with how many); with `cancelBookings` it cancels every booking made for the group that has not arrived,
   * under one reason, then gives the unused rooms back and closes the group: all or nothing, so a failure leaves everything as it was. A group with a guest already in the house cannot be cancelled.
   */
  async cancel(propertyId: string, id: string, userId: string, i: z.infer<typeof CancelGroup>) {
    if (i.cancelBookings && i.waiveFee) { await this.res.requirePermission(userId, 'reservation.waive_fee', propertyId); await this.res.requireFreshMfa(); }
    return this.tdb.tx(async (trx) => {
      const g = await this.one(trx, propertyId, id); if (g.status !== 'OPEN') throw err(409, 'GROUP_CLOSED', 'This group is already cancelled');
      const live = await trx.selectFrom('reservation').select(['id', 'status']).where('group_id', '=', id).where('status', 'in', ['OPTION', 'CONFIRMED', 'CHECKED_IN']).orderBy('created_at').execute();
      const inHouse = await sql<{ n: number }>`SELECT count(*)::int AS n FROM reservation_room l JOIN reservation r ON r.id = l.reservation_id WHERE r.group_id = ${id} AND l.status = 'CHECKED_IN'`.execute(trx);
      if (inHouse.rows[0]!.n > 0) throw err(409, 'GROUP_HAS_GUESTS_IN_HOUSE', `${inHouse.rows[0]!.n} room(s) of this group have guests in the house. Check them out first; the group cannot be cancelled while they are here.`);
      if (live.length && !i.cancelBookings) throw new HttpException({ code: 'GROUP_HAS_BOOKINGS', message: `${live.length} booking(s) were made for this group. Cancel them together with the group, or cancel them one by one first.`, bookings: live.length }, 409);
      if (live.length && !i.reason) throw err(422, 'REASON_REQUIRED', 'Say why the group is cancelled.');
      for (const r of live) await this.res.transition(trx, propertyId, r.id, 'CANCEL', { reason: i.reason!, waive: i.waiveFee, userId, code: i.code, initiator: i.initiator });
      await this.releaseBlocks(trx, propertyId, [id]);
      await trx.updateTable('reservation_group').set({ status: 'CANCELLED', cancelled_at: new Date().toISOString() } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'group.cancel', resourceType: 'reservation_group', resourceId: id, propertyId, after: { bookingsCancelled: live.length, feesWaived: live.length > 0 && i.waiveFee }, note: i.reason });
      return { status: 'CANCELLED', bookingsCancelled: live.length };
    });
  }
  /** Run at night audit: groups whose cutoff date is ending give their unused rooms back. */
  async releaseDue(propertyId: string, businessDate: string): Promise<{ groups: number; roomNights: number }> {
    return this.tdb.tx(async (trx) => {
      const due = await trx.selectFrom('reservation_group as g').select('g.id').where('g.property_id', '=', propertyId).where('g.status', '=', 'OPEN').where('g.cutoff_date', '<=', businessDate)
        .where((e) => e.exists(e.selectFrom('group_block as b').select('b.id').whereRef('b.group_id', '=', 'g.id').where('b.released_at', 'is', null))).execute();
      if (!due.length) return { groups: 0, roomNights: 0 };
      const roomNights = await this.releaseBlocks(trx, propertyId, due.map((d) => d.id));
      for (const d of due) await this.audit.record(trx, { action: 'group.release', resourceType: 'reservation_group', resourceId: d.id, propertyId, after: { cutoff: true } });
      return { groups: due.length, roomNights };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class GroupsController {
  constructor(@Inject(GroupsService) private readonly svc: GroupsService) {}
  @Post('groups') @RequirePermission('reservation.create', P)
  create(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.create(pid, me(), parse(GroupIn, b)); }
  @Get('groups') @RequirePermission('reservation.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.list(pid, parse(ListQ, q).status); }
  @Get('groups/:id') @RequirePermission('reservation.view', P)
  get(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.get(pid, id); }
  @Post('groups/:id/blocks') @RequirePermission('reservation.create', P)
  addBlock(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.addBlockTo(pid, id, parse(BlockIn, b)); }
  @Post('groups/:id/reservations') @RequirePermission('reservation.create', P)
  async book(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!key) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header (8–200 characters) with every booking request' });
    const r = await this.svc.book(pid, me(), id, key, parse(S.CreateReservation, body)); reply.status(r.replayed ? 200 : 201); return r;
  }
  @Post('groups/:id/release') @RequirePermission('reservation.modify', P)
  release(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.release(pid, id); }
  @Post('groups/:id/cancel') @RequirePermission('reservation.cancel', P) @HttpCode(200)
  cancel(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.cancel(pid, id, me(), parse(CancelGroup, body ?? {})); }
}
