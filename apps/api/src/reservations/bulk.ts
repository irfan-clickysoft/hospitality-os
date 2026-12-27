import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Logger, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { DiscountReason } from '../discounts/schemas.js';
import { FolioService } from '../folio/folio.service.js';
import { ManualCharge, money } from '../folio/schemas.js';
import { FrontDeskService } from '../front-desk/front-desk.service.js';
import { OnlinePaymentsService } from '../online-payments/online-payments.service.js';
import { uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CANCEL_CODES } from './cancel-reasons.js';
import { ReservationsService } from './reservations.service.js';

/**
 * Phase 2, work package D4, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): many bookings at once (04.29 mass booking updates, 15.30 batch processing).
 * From the bookings list a person picks up to 100 bookings and makes one change to all of them. Each booking is changed through exactly the path it takes when
 * it is changed alone (the same checks, rights, limits, history and audit entries), one after the other, each on its own: one that cannot be changed is listed
 * with the reason and the others go ahead. Nothing is undone in a batch: a wrong change is put right on the booking, as any change.
 * The run is kept (what was asked, by whom, what became of each booking), and its id comes from the screen, so a run sent twice is done once.
 */
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const LIVE = ['OPTION', 'CONFIRMED', 'CHECKED_IN'] as ('OPTION' | 'CONFIRMED' | 'CHECKED_IN')[];
export const MAX_BULK = 100;

const Action = z.discriminatedUnion('kind', [
  /** Added at the end of each booking's internal notes. */
  z.object({ kind: z.literal('NOTE'), text: z.string().trim().min(2).max(500) }).strict(),
  z.object({ kind: z.literal('SEGMENT'), code: z.string().trim().min(1).max(30) }).strict(),
  /** The nights still to come, as "Change the price of the remaining nights" does for one booking: a percentage off, a raise, an amount off each night, a nightly price, or the rates in force now. */
  z.object({ kind: z.literal('PRICE'), how: z.enum(['PCT', 'RAISE_PCT', 'OFF', 'PRICE', 'NEW_RATE']), value: z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'a number'), reason: DiscountReason }).strict(),
  /** The rooms picked; a booking's other rooms stay. Each booking's own cancellation terms decide its fee: a fee is waived on the booking itself. */
  z.object({ kind: z.literal('CANCEL'), code: z.enum(CANCEL_CODES), reason: z.string().trim().min(3).max(300) }).strict(),
  /** An online deposit request to each guest, for what each booking still needs unless one amount is given. The messages wait in the staff inbox for the desk to send. */
  z.object({ kind: z.literal('DEPOSIT'), amount: money.optional() }).strict(),
  /** One charge on the bill of each room picked whose guest is in the house. */
  z.object({ kind: z.literal('CHARGE'), txnCode: ManualCharge.shape.txnCode, amount: money, description: ManualCharge.shape.description, note: z.string().trim().max(300).nullish() }).strict(),
  /** Asks the payment company what became of each payment a guest has begun online. Stay360 keeps no card numbers, so there is no card to check otherwise. */
  z.object({ kind: z.literal('CHECK_PAYMENTS') }).strict(),
]);
export const BulkRun = z.object({ runId: uuid, lineIds: z.array(uuid).min(1).max(MAX_BULK), action: Action }).strict();
type Kind = z.infer<typeof Action>['kind'];
/** The right each change needs, on top of the right to change many bookings at once. */
const RIGHT: Record<Kind, string> = { NOTE: 'reservation.modify', SEGMENT: 'reservation.modify', PRICE: 'reservation.modify', CANCEL: 'reservation.cancel', DEPOSIT: 'payment.take', CHARGE: 'folio.post', CHECK_PAYMENTS: 'payment.take' };
/** Changes made to a booking as a whole: a booking with several rooms picked is changed once. The others are made to each room. */
const WHOLE: Kind[] = ['NOTE', 'SEGMENT', 'CANCEL', 'DEPOSIT', 'CHECK_PAYMENTS'];

interface Target { reservationId: string; lineIds: string[]; confirmationNo: string; guest: string; room: string | null; status: string; arrival: string; resStatus: string }
interface Result { reservationId: string | null; lineId: string; confirmationNo: string | null; guest: string | null; ok: boolean; code?: string; message?: string; detail?: Record<string, unknown> }

@Injectable()
export class BulkService {
  private readonly log = new Logger('Bulk');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FrontDeskService) private readonly desk: FrontDeskService,
    @Inject(FolioService) private readonly folios: FolioService, @Inject(OnlinePaymentsService) private readonly online: OnlinePaymentsService, @Inject(AuditService) private readonly audit: AuditService) {}

  /** A refusal is shown as it is; anything else is kept out of the list (it is in the server's log). */
  private problem(e: unknown) {
    if (e instanceof HttpException) { const r = e.getResponse() as { code?: string; message?: string }; return { code: r.code ?? 'ERROR', message: r.message ?? 'This booking could not be changed' }; }
    this.log.warn(`bulk change failed: ${(e as Error)?.message}`);
    return { code: 'ERROR', message: 'Something went wrong with this booking. Try it on the booking itself.' };
  }

  async run(propertyId: string, userId: string, body: unknown) {
    const i = parse(BulkRun, body);
    const a = i.action;
    await this.res.requirePermission(userId, RIGHT[a.kind], propertyId);
    const lineIds = [...new Set(i.lineIds)];
    const t = currentTenant().tenantId;
    const params = { ...a, kind: undefined } as Record<string, unknown>; delete params.kind;
    // the run is written first: a second send of the same run finds it and changes nothing
    const fresh = await this.tdb.tx(async (trx) => (await sql<{ id: string }>`INSERT INTO bulk_run (tenant_id, id, property_id, kind, params, asked, created_by)
      VALUES (${t}, ${i.runId}, ${propertyId}, ${a.kind}, ${JSON.stringify(params)}::jsonb, ${lineIds.length}, ${userId}) ON CONFLICT (tenant_id, id) DO NOTHING RETURNING id`.execute(trx)).rows[0]);
    if (!fresh) {
      const old = await this.tdb.tx((trx) => trx.selectFrom('bulk_run').selectAll().where('id', '=', i.runId).executeTakeFirst());
      if (!old || old.property_id !== propertyId || old.created_by !== userId) throw fail(409, 'RUN_ID_TAKEN', 'This run number is already used. Reload the page and try again.');
      return this.view(old);
    }

    const bd = await this.tdb.tx(async (trx) => (await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow()).business_date as string);
    const rows = await this.tdb.tx((trx) => trx.selectFrom('reservation_room as rr').innerJoin('reservation as r', 'r.id', 'rr.reservation_id').innerJoin('guest as g', 'g.id', 'r.guest_id')
      .leftJoin('room_assignment as ra', 'ra.assignment_ref', 'rr.id').leftJoin('room as rm', 'rm.id', 'ra.room_id')
      .select(['rr.id', 'rr.reservation_id', 'rr.status', 'rr.arrival', 'r.confirmation_no', 'r.status as res_status', 'g.full_name', 'rm.number'])
      .where('rr.property_id', '=', propertyId).where('rr.id', 'in', lineIds).execute());
    const results: Result[] = [];
    const missing = lineIds.filter((id) => !rows.some((r) => r.id === id));
    for (const id of missing) results.push({ reservationId: null, lineId: id, confirmationNo: null, guest: null, ok: false, code: 'NOT_FOUND', message: 'This booking is not at this branch' });
    // in the order they were picked
    const ordered = lineIds.map((id) => rows.find((r) => r.id === id)).filter((r): r is NonNullable<typeof r> => !!r);
    const targets: Target[] = [];
    for (const r of ordered) {
      const same = WHOLE.includes(a.kind) ? targets.find((x) => x.reservationId === r.reservation_id) : undefined;
      if (same) { same.lineIds.push(r.id); continue; }
      targets.push({ reservationId: r.reservation_id, lineIds: [r.id], confirmationNo: r.confirmation_no, guest: r.full_name, room: r.number ?? null, status: r.status, arrival: String(r.arrival), resStatus: r.res_status });
    }

    const save = async (done: boolean) => {
      const ok = results.filter((x) => x.ok).length;
      await this.tdb.tx((trx) => trx.updateTable('bulk_run').set({ results: JSON.stringify(results) as never, done: ok, failed: results.length - ok, ...(done ? { status: 'DONE', finished_at: new Date() } : {}) }).where('id', '=', i.runId).execute());
    };
    for (const x of targets) {
      const base = { reservationId: x.reservationId, lineId: x.lineIds[0]!, confirmationNo: x.confirmationNo, guest: x.guest };
      try {
        const detail = await this.one(propertyId, userId, bd, i.runId, a, x);
        results.push({ ...base, ok: true, ...(detail ? { detail } : {}) });
      } catch (e) { results.push({ ...base, ok: false, ...this.problem(e) }); }
      await save(false);                                                               // a server that stops half way leaves a true record of what was done
    }
    await save(true);
    const ok = results.filter((x) => x.ok).length;
    await this.tdb.tx((trx) => this.audit.record(trx, { action: 'reservation.bulk_change', resourceType: 'bulk_run', resourceId: i.runId, propertyId,
      after: { kind: a.kind, params, asked: lineIds.length, done: ok, failed: results.length - ok } }));
    return this.get(propertyId, i.runId);
  }

  /** One booking (or one room of it). Returns what is worth showing about the change. */
  private async one(propertyId: string, userId: string, bd: string, runId: string, a: z.infer<typeof Action>, x: Target): Promise<Record<string, unknown> | undefined> {
    const note = (action: string, details: Record<string, unknown>) => this.tdb.tx((trx) => this.res.history(trx, propertyId, x.reservationId, { action: 'BULK_CHANGE', reason: action, details: { runId, ...details } }));
    switch (a.kind) {
      case 'NOTE': {
        const r = await this.tdb.tx((trx) => trx.selectFrom('reservation').select(['version', 'notes_internal']).where('id', '=', x.reservationId).executeTakeFirstOrThrow());
        const notes = r.notes_internal?.trim() ? `${r.notes_internal.trimEnd()}\n${a.text}` : a.text;
        if (notes.length > 2000) throw fail(422, 'NOTE_TOO_LONG', 'The notes of this booking would be longer than 2,000 characters. Shorten them on the booking, then add this.');
        await this.res.update(propertyId, x.reservationId, { notesInternal: notes, version: r.version } as never);
        await note('Note added to many bookings', { kind: 'NOTE', text: a.text });
        return undefined;
      }
      case 'SEGMENT': {
        const r = await this.tdb.tx((trx) => trx.selectFrom('reservation').select(['version', 'market_segment']).where('id', '=', x.reservationId).executeTakeFirstOrThrow());
        if (r.market_segment === a.code) return { unchanged: true };
        await this.res.update(propertyId, x.reservationId, { marketSegment: a.code, version: r.version } as never);
        await note('Market segment changed on many bookings', { kind: 'SEGMENT', from: r.market_segment, to: a.code });
        return { from: r.market_segment };
      }
      case 'PRICE': {
        if (!(LIVE as string[]).includes(x.status)) throw fail(409, 'NOT_LIVE', 'This booking is over or cancelled: its price can no longer be changed');
        const from = x.status === 'CHECKED_IN' ? bd : x.arrival;                    // a stay to come changes from its first night, a stay in the house from tonight
        const r = await this.desk.stayDiscount(propertyId, x.reservationId, x.lineIds[0]!, userId, { from, kind: a.how, value: a.value, reason: a.reason });
        await note('Price changed on many bookings', { kind: 'PRICE', lineId: x.lineIds[0], how: a.how, value: a.value });
        const c = (r as { change?: { newTotal?: unknown; nights?: number } }).change;
        return c ? { newTotal: c.newTotal, nights: c.nights } : undefined;
      }
      case 'CANCEL': {
        const live = await this.tdb.tx((trx) => trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', x.reservationId).where('status', 'in', LIVE).execute());
        const all = live.every((l) => x.lineIds.includes(l.id));
        const r = await this.res.cancel(propertyId, x.reservationId, userId, { reason: a.reason, code: a.code, waiveFee: false, ...(all ? {} : { lineIds: x.lineIds }) });
        await note('Cancelled with many bookings', { kind: 'CANCEL', lineIds: x.lineIds, code: a.code });
        const fee = (r as { penalty?: { amount?: string } }).penalty;
        return { rooms: x.lineIds.length, whole: all, ...(fee?.amount && fee.amount !== '0.00' ? { fee } : {}) };
      }
      case 'DEPOSIT': {
        const q = await this.online.createForBatch(propertyId, x.reservationId, userId, a.amount);
        await note('Deposit asked of many guests', { kind: 'DEPOSIT', requestId: q.id, amount: q.amount });
        return { amount: q.amount, expiresAt: q.expiresAt };
      }
      case 'CHARGE': {
        if (x.status !== 'CHECKED_IN') throw fail(409, 'CHARGE_NOT_IN_HOUSE', 'Only a guest in the house is charged: this guest is not checked in');
        const folio = await this.tdb.tx((trx) => this.folios.ensureGuestFolio(trx, propertyId, x.reservationId));
        if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The bill of this stay is closed');
        const r = await this.folios.charge(propertyId, folio.id, userId, { txnCode: a.txnCode, amount: a.amount, quantity: 1, description: x.room ? `${a.description} (room ${x.room})`.slice(0, 120) : a.description, note: a.note ?? null });
        await note('Charged with many bookings', { kind: 'CHARGE', lineId: x.lineIds[0], txnCode: a.txnCode, amount: a.amount });
        return { postingId: (r as { postingId?: string }).postingId, room: x.room };
      }
      case 'CHECK_PAYMENTS': {
        const open = await this.tdb.tx((trx) => trx.selectFrom('online_payment_request').select('id').where('reservation_id', '=', x.reservationId).where('status', '=', 'OPEN').where('started_at', 'is not', null).execute());
        if (!open.length) return { outcome: 'NONE' };
        const outcomes: string[] = [];
        for (const q of open) outcomes.push((await this.online.checkNow(propertyId, q.id)).outcome);
        // RECORDED: paid and entered on the bill now; SEEN: already entered; REVIEW: money arrived that a person has to look at
        const outcome = outcomes.some((o) => o === 'RECORDED' || o === 'SEEN') ? 'PAID' : outcomes.includes('REVIEW') ? 'REVIEW' : outcomes.includes('PENDING') ? 'PENDING' : outcomes.includes('FAILED') ? 'FAILED' : 'UNKNOWN';
        return { outcome, checked: open.length };
      }
    }
  }

  private view(r: { id: string; kind: string; params: unknown; asked: number; done: number; failed: number; results: unknown; status: string; created_at: Date | string; finished_at: Date | string | null; created_by: string }, by?: string | null) {
    return { id: r.id, kind: r.kind, params: r.params, asked: r.asked, done: r.done, failed: r.failed, results: r.results as Result[], status: r.status, at: r.created_at, finishedAt: r.finished_at, by: by ?? null };
  }
  async get(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('bulk_run as b').leftJoin('staff_user as u', 'u.id', 'b.created_by').selectAll('b').select('u.full_name as by').where('b.id', '=', id).where('b.property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'No such run' });
      return this.view(r, r.by);
    });
  }
  /** The last runs at the branch, newest first, without each booking's line (open one for that). */
  async recent(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('bulk_run as b').leftJoin('staff_user as u', 'u.id', 'b.created_by').select(['b.id', 'b.kind', 'b.params', 'b.asked', 'b.done', 'b.failed', 'b.status', 'b.created_at', 'b.finished_at', 'u.full_name as by'])
        .where('b.property_id', '=', propertyId).orderBy('b.created_at', 'desc').limit(20).execute();
      return { items: rows.map((r) => ({ id: r.id, kind: r.kind, params: r.params, asked: r.asked, done: r.done, failed: r.failed, status: r.status, at: r.created_at, finishedAt: r.finished_at, by: r.by })) };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class BulkController {
  constructor(@Inject(BulkService) private readonly svc: BulkService) {}
  @Post('bulk-runs') @RequirePermission('reservation.bulk_change', P) @HttpCode(200)
  run(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.run(pid, me(), b); }
  @Get('bulk-runs') @RequirePermission('reservation.bulk_change', P)
  recent(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.recent(pid); }
  @Get('bulk-runs/:id') @RequirePermission('reservation.bulk_change', P)
  one(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string) { return this.svc.get(pid, id); }
}
