import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { openWindowIn } from '../folio/windows.js';
import { uuid } from '../property-setup/schemas.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D4, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): shared rooms (04.07).
 * A second guest shares a booked room: they are a guest of their own (their record, their stays), they get a bill of their own (a window of the stay, paid by
 * them), and a share of each night's room charge goes to that bill as the night is charged; the rest stays on the booking's bill. 100% is the whole room on
 * the sharer. Extras, food and everything else stay where they are posted. Ending a share sends the later nights back to the booking's bill; what was
 * charged stays where it is, and the sharer's bill is settled like any window before the stay checks out.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const LIVE = ['OPTION', 'CONFIRMED', 'CHECKED_IN'];
const percent = z.number().min(0).max(100).refine((x) => Math.round(x * 100) === x * 100, 'At most two decimals');

export const AddShare = z.object({ guestId: uuid, percent, note: z.string().trim().min(1).max(300).nullish() }).strict();
export const EditShare = z.object({ percent: percent.optional(), note: z.string().trim().min(1).max(300).nullable().optional() }).strict()
  .refine((x) => x.percent !== undefined || x.note !== undefined, 'Say what to change');
const EndShare = z.object({ reason: z.string().trim().min(3).max(300).optional() }).strict();

@Injectable()
export class RoomShareService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FolioService) private readonly folios: FolioService) {}

  private async rows(trx: Trx, reservationId: string, shareId?: string) {
    let q = trx.selectFrom('room_share as s')
      .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 's.guest_id').onRef('g.tenant_id', '=', 's.tenant_id'))
      .innerJoin('folio as f', (j) => j.onRef('f.id', '=', 's.folio_id').onRef('f.tenant_id', '=', 's.tenant_id'))
      .innerJoin('reservation_room as l', (j) => j.onRef('l.id', '=', 's.reservation_room_id').onRef('l.tenant_id', '=', 's.tenant_id'))
      .leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'))
      .select(['s.id', 's.reservation_room_id', 's.guest_id', 's.share_bp', 's.note', 's.created_at', 's.ended_at', 's.folio_id', 'g.full_name', 'g.phone', 'f.window_no', 'f.balance_minor', 'f.currency', 'f.status as folio_status',
        'l.line_no', 'u.full_name as by'])
      .where('s.reservation_id', '=', reservationId);
    if (shareId) q = q.where('s.id', '=', shareId);
    return q.orderBy('s.created_at').execute();
  }
  private view(r: Awaited<ReturnType<RoomShareService['rows']>>[number]) {
    return { id: r.id, lineId: r.reservation_room_id, lineNo: r.line_no, guest: { id: r.guest_id, name: r.full_name, phone: r.phone }, percent: r.share_bp / 100, note: r.note,
      bill: { folioId: r.folio_id, window: r.window_no, balance: { amount: Money.ofMinor(BigInt(r.balance_minor), r.currency).toDecimalString(), currency: r.currency }, status: r.folio_status },
      since: r.created_at, addedBy: r.by ?? null, ended: r.ended_at ? { at: r.ended_at } : null };
  }

  async list(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      await this.res.load(trx, propertyId, id);
      return { items: (await this.rows(trx, id)).map((r) => this.view(r)) };
    });
  }

  async add(propertyId: string, id: string, lineId: string, body: unknown) {
    const i = parse(AddShare, body);
    return this.tdb.tx(async (trx) => {
      const { res, lines } = await this.res.load(trx, propertyId, id, true);              // one change to a stay's sharers at a time
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      if (!LIVE.includes(line.status)) throw fail(409, 'NOT_LIVE', 'This stay is over');
      if (i.guestId === res.guest_id) throw fail(422, 'SHARER_IS_BOOKER', 'This guest is the one the booking is for');
      const g = await trx.selectFrom('guest').select(['id', 'full_name']).where('id', '=', i.guestId).where('merged_into', 'is', null).executeTakeFirst();   // a merged profile lives on in the one it went into
      if (!g) throw fail(422, 'GUEST_UNKNOWN', 'Choose a guest from the guest list', { field: 'guestId' });
      const active = await trx.selectFrom('room_share').select(['guest_id', 'share_bp']).where('reservation_room_id', '=', lineId).where('ended_at', 'is', null).execute();
      if (active.some((s) => s.guest_id === i.guestId)) throw fail(409, 'ALREADY_SHARING', `${g.full_name} already shares this room`);
      if (active.length + 2 > line.adults) throw fail(422, 'ROOM_FULL', `The room is booked for ${line.adults} adult${line.adults === 1 ? '' : 's'}. Raise the number of adults on the booking first.`);
      const bp = Math.round(i.percent * 100);
      if (active.reduce((a, s) => a + s.share_bp, 0) + bp > 10000) throw fail(422, 'SHARE_OVER_100', 'Together the sharers would pay more than the whole room');
      const main = await this.folios.ensureGuestFolio(trx, propertyId, id);
      if (main.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The stay\'s bill is closed');
      const w = await openWindowIn(trx, this.folios, propertyId, { id, currency: res.currency }, `Shares room (line ${line.line_no})`.slice(0, 60), { guest_id: g.id, company_id: null, payer_name: null });
      const s = await trx.insertInto('room_share').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: id, reservation_room_id: lineId, guest_id: g.id, folio_id: w.id,
        share_bp: bp, note: i.note ?? null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.res.history(trx, propertyId, id, { lineId, action: 'SHARE_ADDED', details: { guest: g.full_name, percent: i.percent, window: w.no } });
      await this.audit.record(trx, { action: 'reservation.share_added', resourceType: 'reservation', resourceId: id, propertyId, after: { lineId, guestId: g.id, guest: g.full_name, percent: i.percent, window: w.no } });
      return this.view((await this.rows(trx, id, s.id))[0]!);
    });
  }

  async edit(propertyId: string, id: string, shareId: string, body: unknown) {
    const i = parse(EditShare, body);
    return this.tdb.tx(async (trx) => {
      await this.res.load(trx, propertyId, id, true);
      const s = await trx.selectFrom('room_share').selectAll().where('id', '=', shareId).where('reservation_id', '=', id).executeTakeFirst();
      if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'No such sharer on this booking' });
      if (s.ended_at) throw fail(409, 'SHARE_ENDED', 'This guest no longer shares the room');
      const set: { share_bp?: number; note?: string | null } = {};
      if (i.percent !== undefined) {
        const bp = Math.round(i.percent * 100);
        const others = await trx.selectFrom('room_share').select('share_bp').where('reservation_room_id', '=', s.reservation_room_id).where('ended_at', 'is', null).where('id', '<>', s.id).execute();
        if (others.reduce((a, x) => a + x.share_bp, 0) + bp > 10000) throw fail(422, 'SHARE_OVER_100', 'Together the sharers would pay more than the whole room');
        set.share_bp = bp;
      }
      if (i.note !== undefined) set.note = i.note;
      await trx.updateTable('room_share').set(set).where('id', '=', s.id).execute();
      await this.res.history(trx, propertyId, id, { lineId: s.reservation_room_id, action: 'SHARE_CHANGED', details: { before: { percent: s.share_bp / 100 }, after: { percent: (set.share_bp ?? s.share_bp) / 100 } } });
      await this.audit.record(trx, { action: 'reservation.share_changed', resourceType: 'reservation', resourceId: id, propertyId, before: { percent: s.share_bp / 100, note: s.note }, after: { percent: (set.share_bp ?? s.share_bp) / 100, note: set.note !== undefined ? set.note : s.note } });
      return this.view((await this.rows(trx, id, s.id))[0]!);
    });
  }

  /** The sharer leaves before the booking or stops sharing the cost: the later nights go back to the booking's own bill. Their bill stays to be settled. */
  async end(propertyId: string, id: string, shareId: string, body: unknown) {
    const i = parse(EndShare, body ?? {});
    return this.tdb.tx(async (trx) => {
      await this.res.load(trx, propertyId, id, true);
      const s = await trx.selectFrom('room_share as s').innerJoin('guest as g', 'g.id', 's.guest_id').select(['s.id', 's.reservation_room_id', 's.ended_at', 's.share_bp', 'g.full_name'])
        .where('s.id', '=', shareId).where('s.reservation_id', '=', id).executeTakeFirst();
      if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'No such sharer on this booking' });
      if (s.ended_at) throw fail(409, 'SHARE_ENDED', 'This guest no longer shares the room');
      await trx.updateTable('room_share').set({ ended_at: new Date(), ended_by: me() }).where('id', '=', s.id).execute();
      await this.res.history(trx, propertyId, id, { lineId: s.reservation_room_id, action: 'SHARE_ENDED', reason: i.reason ?? null, details: { guest: s.full_name } });
      await this.audit.record(trx, { action: 'reservation.share_ended', resourceType: 'reservation', resourceId: id, propertyId, before: { guest: s.full_name, percent: s.share_bp / 100 }, note: i.reason });
      return this.view((await this.rows(trx, id, s.id))[0]!);
    });
  }
}

@Controller('v1/properties/:propertyId')
export class RoomShareController {
  constructor(@Inject(RoomShareService) private readonly svc: RoomShareService) {}
  @Get('reservations/:id/shares') @RequirePermission('reservation.view', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.list(pid, id); }
  @Post('reservations/:id/rooms/:lineId/shares') @RequirePermission('reservation.modify', P)
  add(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('lineId', new ParseUUIDPipe()) lineId: string, @Body() b: unknown) { return this.svc.add(pid, id, lineId, b); }
  @Patch('reservations/:id/shares/:shareId') @RequirePermission('reservation.modify', P)
  edit(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('shareId', new ParseUUIDPipe()) sid: string, @Body() b: unknown) { return this.svc.edit(pid, id, sid, b); }
  @Post('reservations/:id/shares/:shareId/end') @RequirePermission('reservation.modify', P) @HttpCode(200)
  end(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('shareId', new ParseUUIDPipe()) sid: string, @Body() b: unknown) { return this.svc.end(pid, id, sid, b); }
}
