import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, Department } from '@hos/db';
import { zonedToUtcMs } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService } from '../media/media.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-11-05');
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 06:30');
/** A booking still open: messages, calls, traces and files can be added to it. */
const OPEN = ['OPTION', 'CONFIRMED', 'CHECKED_IN'];

export const TakeMessage = z.object({ fromName: z.string().trim().min(1).max(120), fromContact: z.string().trim().max(120).optional(), message: z.string().trim().min(2).max(1000), lineId: z.string().uuid().optional() }).strict();
export const DeliverMessage = z.object({ how: z.enum(['IN_PERSON', 'PHONE', 'WHATSAPP', 'NOTE']) }).strict();
export const BookWakeUp = z.object({ date, time: hhmm, note: z.string().trim().max(300).optional() }).strict();
export const RecordWakeUp = z.object({ outcome: z.enum(['ANSWERED', 'NO_ANSWER', 'CANCELLED']), note: z.string().trim().max(300).optional() }).strict();
export const DEPARTMENTS = ['FRONT_DESK', 'HOUSEKEEPING', 'KITCHEN', 'MAINTENANCE', 'CASHIER'] as const;
export const AddTrace = z.object({ department: z.enum(DEPARTMENTS), dueDate: date, message: z.string().trim().min(2).max(500), reservationId: z.string().uuid().optional() }).strict();
export const OwnReminder = z.object({ dueDate: date, message: z.string().trim().min(2).max(500) }).strict();
export const DoneTrace = z.object({ note: z.string().trim().max(300).optional() }).strict();
export const FILE_KINDS = ['COMPANY_LETTER', 'VOUCHER', 'ID_COPY', 'OTHER'] as const;
/** Enough for a letter, a voucher and a few ID copies; a list the desk can still read. */
export const MAX_FILES = 12;

/** Each department's list, and the permission to read it and to mark its traces done (or keep reminders of its own). */
export const DEPT: Record<Department, { slug: string; view: string; work: string }> = {
  FRONT_DESK: { slug: 'front-desk', view: 'reservation.view', work: 'frontdesk.check_in' },
  HOUSEKEEPING: { slug: 'housekeeping', view: 'housekeeping.view', work: 'housekeeping.update' },
  KITCHEN: { slug: 'kitchen', view: 'fnb.order', work: 'fnb.order' },
  MAINTENANCE: { slug: 'maintenance', view: 'maintenance.view', work: 'maintenance.work' },
  CASHIER: { slug: 'cashier', view: 'folio.view', work: 'folio.post' },
};

/**
 * Desk services (Phase 1, A2): messages taken for guests, wake-up calls, traces (a dated instruction for a department, on a booking
 * or a reminder of its own), and files kept with a booking. Every change is audited in the same transaction.
 */
@Injectable()
export class DeskServicesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(MediaService) private readonly media: MediaService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  private async can(permission: string, propertyId: string) { return (await this.authz.check(me(), { permission, scope: { propertyId } })).effect === 'ALLOW'; }
  private async property(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['id', 'timezone', 'business_date']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw err(404, 'NOT_FOUND', 'Property not found'); return p;
  }
  private async booking(trx: Trx, propertyId: string, id: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'status', 'confirmation_no', 'guest_id']).where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw err(404, 'NOT_FOUND', 'Reservation not found'); return r;
  }
  private async line(trx: Trx, reservationId: string, lineId: string) {
    const l = await trx.selectFrom('reservation_room').select(['id', 'status', 'arrival', 'departure', 'line_no']).where('id', '=', lineId).where('reservation_id', '=', reservationId).executeTakeFirst();
    if (!l) throw err(404, 'NOT_FOUND', 'No such room on this booking'); return l;
  }
  private names(trx: Trx, ids: Array<string | null>) {
    const list = [...new Set(ids.filter((x): x is string => !!x))];
    return list.length ? trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', list).execute().then((r) => new Map(r.map((x) => [x.id, x.full_name]))) : Promise.resolve(new Map<string, string>());
  }

  // ───────────── guest messages ─────────────
  private async messageRows(trx: Trx, propertyId: string, where: { reservationId?: string; waiting?: boolean }) {
    let q = trx.selectFrom('guest_message as m').innerJoin('reservation as r', (j) => j.onRef('r.id', '=', 'm.reservation_id').onRef('r.tenant_id', '=', 'm.tenant_id'))
      .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
      .leftJoin('reservation_room as l', (j) => j.onRef('l.id', '=', 'm.reservation_room_id').onRef('l.tenant_id', '=', 'm.tenant_id'))
      .select(['m.id', 'm.reservation_id', 'r.confirmation_no', 'g.full_name as guest', 'm.reservation_room_id', 'l.line_no', 'm.from_name', 'm.from_contact', 'm.message', 'm.taken_by', 'm.taken_at', 'm.delivered_how', 'm.delivered_by', 'm.delivered_at'])
      .select(sql<string | null>`(SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE a.tenant_id = m.tenant_id AND a.assignment_ref = coalesce(m.reservation_room_id, (SELECT x.id FROM reservation_room x WHERE x.tenant_id = m.tenant_id AND x.reservation_id = m.reservation_id ORDER BY x.line_no LIMIT 1)) AND a.ended_at IS NULL ORDER BY a.created_at DESC LIMIT 1)`.as('room'))
      .where('m.property_id', '=', propertyId).orderBy('m.taken_at');
    if (where.reservationId) q = q.where('m.reservation_id', '=', where.reservationId);
    if (where.waiting) q = q.where('m.delivered_at', 'is', null).where('r.status', 'not in', ['CANCELLED', 'NO_SHOW']);        // no guest is coming to take it
    const rows = await q.execute();
    const who = await this.names(trx, rows.flatMap((r) => [r.taken_by, r.delivered_by]));
    return rows.map((r) => ({ id: r.id, reservationId: r.reservation_id, confirmationNo: r.confirmation_no, guest: r.guest, lineId: r.reservation_room_id, room: r.room, fromName: r.from_name, fromContact: r.from_contact, message: r.message,
      takenBy: who.get(r.taken_by) ?? null, takenAt: r.taken_at, delivered: r.delivered_at ? { how: r.delivered_how, by: who.get(r.delivered_by!) ?? null, at: r.delivered_at } : null }));
  }
  waitingMessages(propertyId: string) { return this.tdb.tx(async (trx) => ({ items: await this.messageRows(trx, propertyId, { waiting: true }) })); }
  bookingMessages(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return { items: await this.messageRows(trx, propertyId, { reservationId }) }; });
  }
  takeMessage(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(TakeMessage, body);
    return this.tdb.tx(async (trx) => {
      const r = await this.booking(trx, propertyId, reservationId);
      if (!OPEN.includes(r.status)) throw err(409, 'BOOKING_NOT_OPEN', 'This booking is closed, so a message would never reach the guest');
      if (i.lineId) await this.line(trx, reservationId, i.lineId);
      const m = await trx.insertInto('guest_message').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, reservation_room_id: i.lineId ?? null, from_name: i.fromName, from_contact: i.fromContact || null, message: i.message, taken_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest_message.take', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { messageId: m.id, from: i.fromName } });
      return (await this.messageRows(trx, propertyId, { reservationId })).find((x) => x.id === m.id)!;
    });
  }
  deliverMessage(propertyId: string, reservationId: string, messageId: string, body: unknown) {
    const i = parse(DeliverMessage, body);
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('guest_message').select(['id', 'delivered_at']).where('id', '=', messageId).where('reservation_id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!m) throw err(404, 'NOT_FOUND', 'No such message on this booking');
      if (m.delivered_at) throw err(409, 'MESSAGE_DELIVERED', 'Someone has already delivered this message');
      await trx.updateTable('guest_message').set({ delivered_how: i.how, delivered_by: me(), delivered_at: new Date(this.clock.now()) }).where('id', '=', messageId).execute();
      await this.audit.record(trx, { action: 'guest_message.deliver', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { messageId, how: i.how } });
      return (await this.messageRows(trx, propertyId, { reservationId })).find((x) => x.id === messageId)!;
    });
  }

  // ───────────── wake-up calls ─────────────
  private async callRows(trx: Trx, propertyId: string, where: { reservationId?: string; since?: Date }) {
    let q = trx.selectFrom('wake_up_call as c').innerJoin('reservation as r', (j) => j.onRef('r.id', '=', 'c.reservation_id').onRef('r.tenant_id', '=', 'c.tenant_id'))
      .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
      .select(['c.id', 'c.reservation_id', 'c.reservation_room_id', 'r.confirmation_no', 'g.full_name as guest', 'c.call_at', 'c.note', 'c.created_by', 'c.created_at', 'c.outcome', 'c.outcome_note', 'c.closed_by', 'c.closed_at'])
      .select(sql<string | null>`(SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE a.tenant_id = c.tenant_id AND a.assignment_ref = c.reservation_room_id AND a.ended_at IS NULL ORDER BY a.created_at DESC LIMIT 1)`.as('room'))
      .where('c.property_id', '=', propertyId).orderBy('c.call_at').orderBy('c.id');
    if (where.reservationId) q = q.where('c.reservation_id', '=', where.reservationId);
    if (where.since) q = q.where((e) => e.or([e('c.closed_at', 'is', null), e('c.closed_at', '>=', where.since!)]))
      // the desk's list: a call still open for a room that is no longer staying (cancelled, not taken up, gone early) has no one to wake
      .where((e) => e.or([e('c.closed_at', 'is not', null), e.exists(e.selectFrom('reservation_room as l').select('l.id').whereRef('l.id', '=', 'c.reservation_room_id').whereRef('l.tenant_id', '=', 'c.tenant_id').where('l.status', 'in', ['OPTION', 'CONFIRMED', 'CHECKED_IN']))]));
    const rows = await q.execute(); const now = this.clock.now();
    const who = await this.names(trx, rows.flatMap((r) => [r.created_by, r.closed_by]));
    return rows.map((r) => ({ id: r.id, reservationId: r.reservation_id, lineId: r.reservation_room_id, confirmationNo: r.confirmation_no, guest: r.guest, room: r.room, at: r.call_at, note: r.note, bookedBy: who.get(r.created_by) ?? null,
      due: !r.closed_at && new Date(r.call_at).getTime() <= now, closed: r.closed_at ? { outcome: r.outcome, note: r.outcome_note, by: who.get(r.closed_by!) ?? null, at: r.closed_at } : null }));
  }
  /** The night shift's list: every call still to make, and those made in the last day. */
  wakeUpList(propertyId: string) { return this.tdb.tx(async (trx) => ({ items: await this.callRows(trx, propertyId, { since: new Date(this.clock.now() - 24 * 3600_000) }) })); }
  bookingWakeUps(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return { items: await this.callRows(trx, propertyId, { reservationId }) }; });
  }
  bookWakeUp(propertyId: string, reservationId: string, lineId: string, body: unknown) {
    const i = parse(BookWakeUp, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId); await this.booking(trx, propertyId, reservationId); const l = await this.line(trx, reservationId, lineId);
      if (!['CONFIRMED', 'CHECKED_IN', 'OPTION'].includes(l.status)) throw err(409, 'BOOKING_NOT_OPEN', 'This room is not staying, so there is no one to wake');
      const at = zonedToUtcMs(i.date, i.time, p.timezone);
      if (at <= this.clock.now()) throw err(422, 'WAKE_UP_IN_PAST', 'Choose a time that is still to come');
      if (i.date < String(l.arrival) || i.date > String(l.departure)) throw err(422, 'WAKE_UP_OUTSIDE_STAY', 'Choose a morning of the stay');
      const c = await trx.insertInto('wake_up_call').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, reservation_room_id: lineId, call_at: new Date(at), note: i.note || null, created_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'wake_up.book', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { callId: c.id, at: new Date(at).toISOString() } });
      return (await this.callRows(trx, propertyId, { reservationId })).find((x) => x.id === c.id)!;
    });
  }
  recordWakeUp(propertyId: string, callId: string, body: unknown) {
    const i = parse(RecordWakeUp, body);
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('wake_up_call').select(['id', 'reservation_id', 'closed_at']).where('id', '=', callId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!c) throw err(404, 'NOT_FOUND', 'No such wake-up call');
      if (c.closed_at) throw err(409, 'WAKE_UP_CLOSED', 'This call has already been recorded');
      await trx.updateTable('wake_up_call').set({ outcome: i.outcome, outcome_note: i.note || null, closed_by: me(), closed_at: new Date(this.clock.now()) }).where('id', '=', callId).execute();
      await this.audit.record(trx, { action: 'wake_up.record', resourceType: 'reservation', resourceId: c.reservation_id, propertyId, after: { callId, outcome: i.outcome } });
      return (await this.callRows(trx, propertyId, { reservationId: c.reservation_id })).find((x) => x.id === callId)!;
    });
  }

  // ───────────── traces ─────────────
  private async traceRows(trx: Trx, propertyId: string, where: { department?: Department; upTo?: string; on?: string; reservationId?: string }) {
    let q = trx.selectFrom('trace as t').leftJoin('reservation as r', (j) => j.onRef('r.id', '=', 't.reservation_id').onRef('r.tenant_id', '=', 't.tenant_id'))
      .leftJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
      .select(['t.id', 't.department', 't.due_date', 't.message', 't.reservation_id', 'r.confirmation_no', 'g.full_name as guest', 't.created_by', 't.created_at', 't.done_by', 't.done_at', 't.done_note', 't.removed_at'])
      .select(sql<string | null>`(SELECT rm.number FROM reservation_room x JOIN room_assignment a ON a.tenant_id = x.tenant_id AND a.assignment_ref = x.id AND a.ended_at IS NULL JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE x.tenant_id = t.tenant_id AND x.reservation_id = t.reservation_id ORDER BY x.line_no LIMIT 1)`.as('room'))
      .where('t.property_id', '=', propertyId).where('t.removed_at', 'is', null).orderBy('t.due_date').orderBy('t.created_at');
    if (where.department) q = q.where('t.department', '=', where.department);
    if (where.reservationId) q = q.where('t.reservation_id', '=', where.reservationId);
    // a department's list leaves out the instructions of a booking that was cancelled or not taken up: nobody is coming to need them (the booking keeps them)
    else if (where.department) q = q.where((e) => e.or([e('r.id', 'is', null), e('r.status', 'not in', ['CANCELLED', 'NO_SHOW'])]));
    // a department's day: what is due that day (done or not), and anything older still waiting
    if (where.upTo) q = q.where((e) => e.or([e('t.due_date', '=', where.on!), e.and([e('t.due_date', '<', where.upTo!), e('t.done_at', 'is', null)])]));
    const rows = await q.execute();
    const who = await this.names(trx, rows.flatMap((r) => [r.created_by, r.done_by]));
    return rows.map((r) => ({ id: r.id, department: r.department, dueDate: String(r.due_date), message: r.message, reservationId: r.reservation_id, confirmationNo: r.confirmation_no, guest: r.guest, room: r.room,
      addedBy: r.created_by ? who.get(r.created_by) ?? null : null, addedAt: r.created_at, done: r.done_at ? { by: who.get(r.done_by!) ?? null, at: r.done_at, note: r.done_note } : null }));
  }
  /** A department's list for a business date (the property's own by default). */
  departmentTraces(propertyId: string, department: Department, on?: string) {
    return this.tdb.tx(async (trx) => { const p = await this.property(trx, propertyId); const d = on ? parse(date, on) : String(p.business_date); return { businessDate: String(p.business_date), date: d, items: await this.traceRows(trx, propertyId, { department, on: d, upTo: d }) }; });
  }
  bookingTraces(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return { items: await this.traceRows(trx, propertyId, { reservationId }) }; });
  }
  private async insertTrace(trx: Trx, propertyId: string, i: { department: Department; dueDate: string; message: string; reservationId?: string }) {
    const p = await this.property(trx, propertyId);
    if (i.dueDate < String(p.business_date)) throw err(422, 'TRACE_IN_PAST', 'Choose today or a later date');
    if (i.reservationId) {
      const r = await this.booking(trx, propertyId, i.reservationId);
      if (!OPEN.includes(r.status)) throw err(409, 'BOOKING_NOT_OPEN', 'This booking is closed, so the instruction would never be needed');
    }
    const t = await trx.insertInto('trace').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: i.reservationId ?? null, department: i.department, due_date: i.dueDate, message: i.message, created_by: me() }).returning('id').executeTakeFirstOrThrow();
    await this.audit.record(trx, { action: 'trace.add', resourceType: i.reservationId ? 'reservation' : 'trace', resourceId: i.reservationId ?? t.id, propertyId, after: { traceId: t.id, department: i.department, dueDate: i.dueDate } });
    return (await this.traceRows(trx, propertyId, {})).find((x) => x.id === t.id)!;
  }
  addTrace(propertyId: string, body: unknown) { const i = parse(AddTrace, body); return this.tdb.tx((trx) => this.insertTrace(trx, propertyId, i)); }
  ownReminder(propertyId: string, department: Department, body: unknown) { const i = parse(OwnReminder, body); return this.tdb.tx((trx) => this.insertTrace(trx, propertyId, { ...i, department })); }
  doneTrace(propertyId: string, department: Department, traceId: string, body: unknown) {
    const i = parse(DoneTrace, body);
    return this.tdb.tx(async (trx) => {
      const t = await trx.selectFrom('trace').select(['id', 'department', 'reservation_id', 'done_at', 'removed_at']).where('id', '=', traceId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!t || t.department !== department) throw err(404, 'NOT_FOUND', 'No such trace for this department');
      if (t.done_at || t.removed_at) throw err(409, 'TRACE_CLOSED', t.done_at ? 'This trace is already done' : 'This trace was taken off');
      await trx.updateTable('trace').set({ done_by: me(), done_at: new Date(this.clock.now()), done_note: i.note || null }).where('id', '=', traceId).execute();
      await this.audit.record(trx, { action: 'trace.done', resourceType: t.reservation_id ? 'reservation' : 'trace', resourceId: t.reservation_id ?? t.id, propertyId, after: { traceId, department } });
      return (await this.traceRows(trx, propertyId, {})).find((x) => x.id === traceId)!;
    });
  }
  removeTrace(propertyId: string, traceId: string) {
    return this.tdb.tx(async (trx) => {
      const t = await trx.selectFrom('trace').select(['id', 'department', 'reservation_id', 'done_at', 'removed_at']).where('id', '=', traceId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!t) throw err(404, 'NOT_FOUND', 'No such trace');
      if (t.done_at || t.removed_at) throw err(409, 'TRACE_CLOSED', t.done_at ? 'This trace is already done' : 'This trace was taken off');
      await trx.updateTable('trace').set({ removed_by: me(), removed_at: new Date(this.clock.now()) }).where('id', '=', traceId).execute();
      await this.audit.record(trx, { action: 'trace.remove', resourceType: t.reservation_id ? 'reservation' : 'trace', resourceId: t.reservation_id ?? t.id, propertyId, after: { traceId } });
      return { removed: true };
    });
  }

  // ───────────── files kept with a booking ─────────────
  private async fileRows(trx: Trx, reservationId: string) {
    const rows = await trx.selectFrom('reservation_file').select(['id', 'kind', 'original_name', 'content_type', 'size_bytes', 'uploaded_by', 'uploaded_at']).where('reservation_id', '=', reservationId).where('removed_at', 'is', null).orderBy('uploaded_at').execute();
    const who = await this.names(trx, rows.map((r) => r.uploaded_by));
    return rows.map((r) => ({ id: r.id, kind: r.kind, name: r.original_name, contentType: r.content_type, sizeBytes: Number(r.size_bytes), addedBy: who.get(r.uploaded_by) ?? null, addedAt: r.uploaded_at }));
  }
  files(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { await this.booking(trx, propertyId, reservationId); return { items: await this.fileRows(trx, reservationId), seeIds: await this.can('frontdesk.view_id', propertyId) }; });
  }
  async addFile(propertyId: string, reservationId: string, kind: string, name: string, data: Buffer) {
    const k = parse(z.enum(FILE_KINDS), kind);
    const stored = await this.media.storePrivate(data, 'document');
    try {
      return await this.tdb.tx(async (trx) => {
        const r = await this.booking(trx, propertyId, reservationId);
        if (r.status === 'CANCELLED' || r.status === 'NO_SHOW') throw err(409, 'BOOKING_NOT_OPEN', 'This booking was cancelled, so nothing more is kept with it');
        const n = Number((await trx.selectFrom('reservation_file').select((e) => e.fn.countAll().as('n')).where('reservation_id', '=', reservationId).where('removed_at', 'is', null).executeTakeFirst())?.n ?? 0);
        if (n >= MAX_FILES) throw err(409, 'FILE_LIMIT', `At most ${MAX_FILES} files can be kept with one booking`);
        const f = await trx.insertInto('reservation_file').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, kind: k, file_name: stored.fileName, original_name: name.slice(0, 200) || 'file', content_type: stored.contentType, size_bytes: stored.size, uploaded_by: me() }).returning('id').executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'reservation.file.add', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { fileId: f.id, kind: k, name, size: stored.size } });
        return (await this.fileRows(trx, reservationId)).find((x) => x.id === f.id)!;
      });
    } catch (e) { await this.media.removePrivate(stored.fileName); throw e; }
  }
  /** An ID copy opens only for someone who may see guests' identity documents; any other file for whoever may see the booking. Each opening is audited. */
  async openFile(propertyId: string, reservationId: string, fileId: string) {
    const f = await this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const row = await trx.selectFrom('reservation_file').select(['file_name', 'original_name', 'kind']).where('id', '=', fileId).where('reservation_id', '=', reservationId).where('removed_at', 'is', null).executeTakeFirst();
      if (!row) throw err(404, 'NOT_FOUND', 'No such file');
      if (row.kind === 'ID_COPY' && !(await this.can('frontdesk.view_id', propertyId))) throw err(403, 'PERMISSION_DENIED', 'Only staff who may see identity documents can open an ID copy');
      await this.audit.record(trx, { action: 'reservation.file.open', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { fileId, kind: row.kind } });
      return row;
    });
    return { ...(await this.media.openPrivate(f.file_name)), name: f.original_name };
  }
  async removeFile(propertyId: string, reservationId: string, fileId: string) {
    const gone = await this.tdb.tx(async (trx) => {
      await this.booking(trx, propertyId, reservationId);
      const row = await trx.selectFrom('reservation_file').select(['file_name', 'kind']).where('id', '=', fileId).where('reservation_id', '=', reservationId).where('removed_at', 'is', null).forUpdate().executeTakeFirst();
      if (!row) throw err(404, 'NOT_FOUND', 'No such file');
      await trx.updateTable('reservation_file').set({ removed_at: new Date(this.clock.now()), removed_by: me() }).where('id', '=', fileId).execute();
      await this.audit.record(trx, { action: 'reservation.file.remove', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { fileId, kind: row.kind } });
      return row.file_name;
    });
    await this.media.removePrivate(gone);
    return { removed: true };
  }
}

const upload = async (req: FastifyRequest) => {
  if (!req.isMultipart()) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the file as an upload' });
  const part = await req.file(); if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'No file was sent' });
  return { name: part.filename, data: await part.toBuffer() };
};

@Controller('v1/properties/:propertyId')
export class DeskServicesController {
  constructor(@Inject(DeskServicesService) private readonly svc: DeskServicesService) {}
  // messages
  @Get('guest-messages') @RequirePermission('reservation.view', P) waiting(@Param('propertyId', uuid()) pid: string) { return this.svc.waitingMessages(pid); }
  @Get('reservations/:id/messages') @RequirePermission('reservation.view', P) messages(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.bookingMessages(pid, id); }
  @Post('reservations/:id/messages') @RequirePermission('frontdesk.check_in', P) take(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.takeMessage(pid, id, b); }
  @Post('reservations/:id/messages/:mid/deliver') @HttpCode(200) @RequirePermission('frontdesk.check_in', P) deliver(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('mid', uuid()) mid: string, @Body() b: unknown) { return this.svc.deliverMessage(pid, id, mid, b); }
  // wake-up calls
  @Get('wake-up-calls') @RequirePermission('reservation.view', P) calls(@Param('propertyId', uuid()) pid: string) { return this.svc.wakeUpList(pid); }
  @Get('reservations/:id/wake-up-calls') @RequirePermission('reservation.view', P) bookingCalls(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.bookingWakeUps(pid, id); }
  @Post('reservations/:id/rooms/:lineId/wake-up-calls') @RequirePermission('frontdesk.check_in', P) book(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('lineId', uuid()) lineId: string, @Body() b: unknown) { return this.svc.bookWakeUp(pid, id, lineId, b); }
  @Post('wake-up-calls/:cid/record') @HttpCode(200) @RequirePermission('frontdesk.check_in', P) record(@Param('propertyId', uuid()) pid: string, @Param('cid', uuid()) cid: string, @Body() b: unknown) { return this.svc.recordWakeUp(pid, cid, b); }
  // traces on a booking, added by the desk or reservations
  @Get('reservations/:id/traces') @RequirePermission('reservation.view', P) bookingTraces(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.bookingTraces(pid, id); }
  @Post('traces') @RequirePermission('reservation.modify', P) addTrace(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.addTrace(pid, b); }
  @Post('traces/:tid/remove') @HttpCode(200) @RequirePermission('reservation.modify', P) removeTrace(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string) { return this.svc.removeTrace(pid, tid); }
  // each department's list, its own reminders, and marking done: one set of routes per department, each with that department's permission
  @Get('traces/front-desk') @RequirePermission('reservation.view', P) fdList(@Param('propertyId', uuid()) pid: string, @Query('date') d?: string) { return this.svc.departmentTraces(pid, 'FRONT_DESK', d); }
  @Post('traces/front-desk') @RequirePermission('frontdesk.check_in', P) fdOwn(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.ownReminder(pid, 'FRONT_DESK', b); }
  @Post('traces/front-desk/:tid/done') @HttpCode(200) @RequirePermission('frontdesk.check_in', P) fdDone(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string, @Body() b: unknown) { return this.svc.doneTrace(pid, 'FRONT_DESK', tid, b); }
  @Get('traces/housekeeping') @RequirePermission('housekeeping.view', P) hkList(@Param('propertyId', uuid()) pid: string, @Query('date') d?: string) { return this.svc.departmentTraces(pid, 'HOUSEKEEPING', d); }
  @Post('traces/housekeeping') @RequirePermission('housekeeping.update', P) hkOwn(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.ownReminder(pid, 'HOUSEKEEPING', b); }
  @Post('traces/housekeeping/:tid/done') @HttpCode(200) @RequirePermission('housekeeping.update', P) hkDone(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string, @Body() b: unknown) { return this.svc.doneTrace(pid, 'HOUSEKEEPING', tid, b); }
  @Get('traces/kitchen') @RequirePermission('fnb.order', P) kList(@Param('propertyId', uuid()) pid: string, @Query('date') d?: string) { return this.svc.departmentTraces(pid, 'KITCHEN', d); }
  @Post('traces/kitchen') @RequirePermission('fnb.order', P) kOwn(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.ownReminder(pid, 'KITCHEN', b); }
  @Post('traces/kitchen/:tid/done') @HttpCode(200) @RequirePermission('fnb.order', P) kDone(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string, @Body() b: unknown) { return this.svc.doneTrace(pid, 'KITCHEN', tid, b); }
  @Get('traces/maintenance') @RequirePermission('maintenance.view', P) mList(@Param('propertyId', uuid()) pid: string, @Query('date') d?: string) { return this.svc.departmentTraces(pid, 'MAINTENANCE', d); }
  @Post('traces/maintenance') @RequirePermission('maintenance.work', P) mOwn(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.ownReminder(pid, 'MAINTENANCE', b); }
  @Post('traces/maintenance/:tid/done') @HttpCode(200) @RequirePermission('maintenance.work', P) mDone(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string, @Body() b: unknown) { return this.svc.doneTrace(pid, 'MAINTENANCE', tid, b); }
  @Get('traces/cashier') @RequirePermission('folio.view', P) cList(@Param('propertyId', uuid()) pid: string, @Query('date') d?: string) { return this.svc.departmentTraces(pid, 'CASHIER', d); }
  @Post('traces/cashier') @RequirePermission('folio.post', P) cOwn(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.ownReminder(pid, 'CASHIER', b); }
  @Post('traces/cashier/:tid/done') @HttpCode(200) @RequirePermission('folio.post', P) cDone(@Param('propertyId', uuid()) pid: string, @Param('tid', uuid()) tid: string, @Body() b: unknown) { return this.svc.doneTrace(pid, 'CASHIER', tid, b); }
  // files
  @Get('reservations/:id/files') @RequirePermission('reservation.view', P) files(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.files(pid, id); }
  @Post('reservations/:id/files') @RequirePermission('reservation.modify', P) async addFile(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Query('kind') kind: string, @Req() req: FastifyRequest) { const f = await upload(req); return this.svc.addFile(pid, id, kind, f.name, f.data); }
  @Get('reservations/:id/files/:fid') @RequirePermission('reservation.view', P) async openFile(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const f = await this.svc.openFile(pid, id, fid);
    reply.header('Content-Type', f.type).header('Content-Disposition', `inline; filename="${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(f.stream());
  }
  @Post('reservations/:id/files/:fid/remove') @HttpCode(200) @RequirePermission('reservation.modify', P) removeFile(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('fid', uuid()) fid: string) { return this.svc.removeFile(pid, id, fid); }
}
