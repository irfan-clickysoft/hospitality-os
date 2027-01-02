import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, LaundryService as Service } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 3, work package G2, slice 2 (docs/opera-gap-analysis/04-phase-3-plan.md): guest laundry (31.13).
 * The branch keeps a price list: a garment and what it costs to wash, to press and to dry clean it. A guest's bag is taken on a ticket: whose stay it
 * is, the pieces by garment and service at the list price on the day, and the day it is due back. Nothing is on the guest's bill until the bag is
 * handed back: delivering the ticket posts each line as a laundry charge, taxed and routed as any charge of its kind, and it can happen only once.
 * A ticket that is not delivered is cancelled with a reason and charges nothing. A stay cannot be checked out while it has an open ticket, because
 * once the bill is closed nothing can be put on it. A wrong charge is taken off the bill at the desk, as any charge.
 */
type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const tenant = () => currentTenant().tenantId;
export const ticketNo = (seq: number) => `GL-${String(seq).padStart(4, '0')}`;

export const SERVICES = ['WASH', 'PRESS', 'DRY_CLEAN'] as const satisfies readonly Service[];
const COLUMN: Record<Service, 'wash_minor' | 'press_minor' | 'dry_clean_minor'> = { WASH: 'wash_minor', PRESS: 'press_minor', DRY_CLEAN: 'dry_clean_minor' };
/** How a service reads on the guest's bill. */
const ON_BILL: Record<Service, string> = { WASH: 'wash', PRESS: 'press', DRY_CLEAN: 'dry clean' };

const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 250 or 250.50').refine((v) => Number(v) > 0, 'more than zero');
const note = z.string().trim().max(300).nullish();
const lines = z.array(z.object({ priceId: uuid, service: z.enum(SERVICES), qty: z.number().int().min(1).max(99) }).strict()).min(1).max(40);
const PriceIn = z.object({ name: z.string().trim().min(2).max(60), wash: amount.nullish(), press: amount.nullish(), dryClean: amount.nullish(), active: z.boolean().optional() }).strict()
  .refine((v) => !!(v.wash || v.press || v.dryClean), 'give at least one price');
const TicketIn = z.object({ lineId: uuid, dueOn: businessDate, lines, note }).strict();
const ChangeIn = z.object({ dueOn: businessDate, lines, note }).strict();
const DeliverIn = z.object({ total: z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'amount like 250 or 250.50') }).strict();
const CancelIn = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month like 2026-09');

interface Branch { id: string; currency: string; today: string; business_date: string }
interface Price { id: string; name: string; wash_minor: string | null; press_minor: string | null; dry_clean_minor: string | null; active: boolean }
interface Stay { line_id: string; reservation_id: string; room: string; guest: string; leaves: string }
interface TicketRow { id: string; seq: number; status: 'OPEN' | 'DELIVERED' | 'CANCELLED'; reservation_id: string; reservation_room_id: string; room: string; guest: string; taken_on: string; due_on: string; note: string | null;
  total_minor: string | null; currency: string; delivered_on: string | null; cancel_reason: string | null; leaves: string; by: string | null; delivered_by: string | null; cancelled_by: string | null }
interface LineRow { id: string; ticket_id: string; price_id: string; name: string; service: Service; qty: number; unit_minor: string; off_bill: boolean }

/** The room the stay is in now, or, once the guest has left, the room the bag was taken from. */
const roomNow = sql`coalesce((SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
  WHERE a.tenant_id = t.tenant_id AND a.assignment_ref = t.reservation_room_id AND a.status = 'IN_HOUSE' ORDER BY a.created_at DESC LIMIT 1), t.room_number)`;
/** A line's charge and, if it was moved to another window of the bill, what it became: the line is off the bill once the last of them is reversed. */
const offBill = sql`(x.posting_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM (WITH RECURSIVE c AS (SELECT p.id FROM folio_posting p WHERE p.tenant_id = x.tenant_id AND p.id = x.posting_id
  UNION ALL SELECT n.id FROM c JOIN folio_posting n ON n.tenant_id = x.tenant_id AND n.source_type = 'WINDOW_MOVE' AND n.source_ref = c.id::text) SELECT id FROM c) k
  WHERE NOT EXISTS (SELECT 1 FROM folio_posting r WHERE r.tenant_id = x.tenant_id AND r.reverses_posting_id = k.id)))`;

/**
 * A stay's laundry that has not been handed back, so it is on no bill yet. Before the guest leaves somebody has to say what became of it: the bill
 * closes, and nothing can be added afterwards. `lock` waits for a ticket that is just being handed back, so that the check-out sees what became of it.
 */
export async function openLaundry(trx: Trx, lineId: string, lock = false) {
  const r = await sql<{ id: string; seq: number; room: string; due: string; pieces: number; total: string; currency: string }>`
    SELECT t.id, t.seq, ${roomNow} AS room, t.due_on::text AS due, t.currency,
      (SELECT coalesce(sum(x.qty), 0)::int FROM laundry_ticket_line x WHERE x.tenant_id = t.tenant_id AND x.ticket_id = t.id) AS pieces,
      (SELECT coalesce(sum(x.qty * x.unit_minor), 0)::text FROM laundry_ticket_line x WHERE x.tenant_id = t.tenant_id AND x.ticket_id = t.id) AS total
    FROM laundry_ticket t WHERE t.tenant_id = ${tenant()} AND t.reservation_room_id = ${lineId} AND t.status = 'OPEN' ORDER BY t.seq ${lock ? sql`FOR UPDATE OF t` : sql``}`.execute(trx);
  return r.rows.map((x) => ({ id: x.id, number: ticketNo(x.seq), room: x.room, dueOn: x.due, pieces: x.pieces, total: { amount: Money.ofMinor(BigInt(x.total), x.currency).toDecimalString(), currency: x.currency } }));
}
/** The tickets as a phrase, for a refusal: "GL-0003, GL-0004". */
export const laundryList = (tickets: Array<{ number: string }>) => tickets.map((x) => x.number).join(', ');

/** The guest goes on in the same room on a booking of their own: a bag that is not back yet goes with them, and is charged there. Returns the ticket numbers. */
export async function laundryFollows(trx: Trx, fromLineId: string, to: { reservationId: string; lineId: string }) {
  const r = await sql<{ seq: number }>`UPDATE laundry_ticket SET reservation_id = ${to.reservationId}, reservation_room_id = ${to.lineId}, updated_at = now()
    WHERE tenant_id = ${tenant()} AND reservation_room_id = ${fromLineId} AND status = 'OPEN' RETURNING seq`.execute(trx);
  return r.rows.map((x) => ticketNo(x.seq)).sort();
}

@Injectable()
export class GuestLaundryService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService) {}

  /** The branch: its currency, its own date today and the business day its bills are on. */
  private async branch(trx: Trx, pid: string): Promise<Branch> {
    const b = (await sql<Branch>`SELECT p.id, p.currency, to_char(now() AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS today, p.business_date::text AS business_date FROM property p WHERE p.id = ${pid}`.execute(trx)).rows[0];
    if (!b) throw err(404, 'NOT_FOUND', 'Property not found');
    return b;
  }
  private money(minor: string | bigint | null, cur: string) { return minor === null ? null : Money.ofMinor(BigInt(minor), cur).toDecimalString(); }
  private minor(v: string | null | undefined, cur: string) { return v === null || v === undefined || v === '' ? null : Money.parse(v, cur).minor.toString(); }

  /** The guests staying now, each with the room they are in: a bag can only be taken for a stay that has a bill to charge. */
  private async stays(trx: Trx, pid: string, lineId?: string): Promise<Stay[]> {
    const r = await sql<Stay>`SELECT DISTINCT ON (l.id) l.id AS line_id, l.reservation_id, rm.number AS room, coalesce(g.full_name, '') AS guest, l.departure::text AS leaves
      FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
      JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status = 'IN_HOUSE' JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
      LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      WHERE l.tenant_id = ${tenant()} AND r.property_id = ${pid} AND l.status = 'CHECKED_IN' ${lineId ? sql`AND l.id = ${lineId}` : sql``} ORDER BY l.id, a.created_at DESC`.execute(trx);
    return r.rows.sort((a, b) => a.room.localeCompare(b.room, 'en', { numeric: true }));
  }
  private prices(trx: Trx, pid: string, ids?: string[]) {
    return sql<Price>`SELECT id, name, wash_minor::text, press_minor::text, dry_clean_minor::text, active FROM laundry_price
      WHERE property_id = ${pid} ${ids ? sql`AND id = ANY(${ids}::uuid[])` : sql``} ORDER BY lower(name)`.execute(trx).then((r) => r.rows);
  }
  private async tickets(trx: Trx, b: Branch, where: RawBuilder<unknown>, order: RawBuilder<unknown>, forUpdate = false) {
    const rows = (await sql<TicketRow>`SELECT t.id, t.seq, t.status, t.reservation_id, t.reservation_room_id, ${roomNow} AS room, t.guest_name AS guest, t.taken_on::text, t.due_on::text, t.note, t.total_minor::text, t.currency,
        t.delivered_on::text, t.cancel_reason, l.departure::text AS leaves, cu.full_name AS by, du.full_name AS delivered_by, xu.full_name AS cancelled_by
      FROM laundry_ticket t JOIN reservation_room l ON l.tenant_id = t.tenant_id AND l.id = t.reservation_room_id
      LEFT JOIN staff_user cu ON cu.tenant_id = t.tenant_id AND cu.id = t.created_by LEFT JOIN staff_user du ON du.tenant_id = t.tenant_id AND du.id = t.delivered_by
      LEFT JOIN staff_user xu ON xu.tenant_id = t.tenant_id AND xu.id = t.cancelled_by
      WHERE t.property_id = ${b.id} AND ${where} ORDER BY ${order} ${forUpdate ? sql`FOR UPDATE OF t` : sql``}`.execute(trx)).rows;
    const ids = rows.map((r) => r.id);
    const ls = ids.length ? (await sql<LineRow>`SELECT x.id, x.ticket_id, x.price_id, x.name, x.service, x.qty, x.unit_minor::text, ${offBill} AS off_bill
      FROM laundry_ticket_line x WHERE x.ticket_id = ANY(${ids}::uuid[]) ORDER BY lower(x.name), x.service`.execute(trx)).rows : [];
    return rows.map((r) => {
      const mine = ls.filter((x) => x.ticket_id === r.id); const total = mine.reduce((s, x) => s + BigInt(x.unit_minor) * BigInt(x.qty), 0n);
      const off = mine.filter((x) => x.off_bill).reduce((s, x) => s + BigInt(x.unit_minor) * BigInt(x.qty), 0n);
      return {
        id: r.id, number: ticketNo(r.seq), status: r.status, lineId: r.reservation_room_id, reservationId: r.reservation_id, room: r.room, guest: r.guest, takenOn: r.taken_on, dueOn: r.due_on,
        late: r.status === 'OPEN' && r.due_on < b.today, leavesOn: r.leaves, leaving: r.status === 'OPEN' && r.leaves <= b.today, note: r.note, by: r.by,
        lines: mine.map((x) => ({ id: x.id, priceId: x.price_id, name: x.name, service: x.service, qty: x.qty, unit: this.money(x.unit_minor, r.currency)!, amount: this.money(BigInt(x.unit_minor) * BigInt(x.qty), r.currency)!, offBill: x.off_bill })),
        pieces: mine.reduce((s, x) => s + x.qty, 0), total: this.money(total, r.currency)!, totalMinor: total, offBillMinor: off, offBill: off > 0n ? this.money(off, r.currency) : null,
        deliveredOn: r.delivered_on, deliveredBy: r.delivered_by, cancelReason: r.cancel_reason, cancelledBy: r.cancelled_by, currency: r.currency,
      };
    });
  }
  private shown<T extends { totalMinor: bigint; offBillMinor: bigint; currency: string; reservationId: string }>(t: T) { const { totalMinor: _a, offBillMinor: _b, currency: _c, reservationId: _d, ...rest } = t; return rest; }

  /** What the screen opens with: the price list, the guests staying now and the bags that are out. */
  async overview(pid: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const open = await this.tickets(trx, b, sql`t.status = 'OPEN'`, sql`t.due_on, t.seq`);
      return {
        today: b.today, currency: b.currency, late: open.filter((t) => t.late).length,
        prices: (await this.prices(trx, pid)).map((p) => ({ id: p.id, name: p.name, wash: this.money(p.wash_minor, b.currency), press: this.money(p.press_minor, b.currency), dryClean: this.money(p.dry_clean_minor, b.currency), active: p.active })),
        stays: (await this.stays(trx, pid)).map((s) => ({ lineId: s.line_id, room: s.room, guest: s.guest, leavesOn: s.leaves })),
        open: open.map((t) => this.shown(t)),
      };
    });
  }

  /** A garment on the price list, new or changed. A change of price reaches new lines only: a ticket keeps the price it was written at. */
  async savePrice(pid: string, userId: string, id: string | null, i: z.infer<typeof PriceIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const v = { name: i.name, wash_minor: this.minor(i.wash, b.currency), press_minor: this.minor(i.press, b.currency), dry_clean_minor: this.minor(i.dryClean, b.currency) };
      const said = { name: i.name, wash: i.wash ?? null, press: i.press ?? null, dryClean: i.dryClean ?? null, active: i.active ?? true };
      try {
        if (!id) {
          const row = await trx.insertInto('laundry_price').values({ tenant_id: tenant(), property_id: pid, ...v, active: i.active ?? true, created_by: userId }).returning('id').executeTakeFirstOrThrow();
          await this.audit.record(trx, { action: 'laundry.price', resourceType: 'laundry_price', resourceId: row.id, propertyId: pid, after: said });
          return { id: row.id };
        }
        const was = (await this.prices(trx, pid, [id]))[0]; if (!was) throw err(404, 'NOT_FOUND', 'This garment is not on the price list');
        await trx.updateTable('laundry_price').set({ ...v, active: i.active ?? was.active, updated_by: userId, updated_at: new Date() }).where('id', '=', id).where('property_id', '=', pid).execute();
        await this.audit.record(trx, { action: 'laundry.price', resourceType: 'laundry_price', resourceId: id, propertyId: pid,
          before: { name: was.name, wash: this.money(was.wash_minor, b.currency), press: this.money(was.press_minor, b.currency), dryClean: this.money(was.dry_clean_minor, b.currency), active: was.active }, after: { ...said, active: i.active ?? was.active } });
        return { id };
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw err(409, 'LAUNDRY_ITEM_EXISTS', `${i.name} is already on the price list`);
        throw e;
      }
    });
  }

  /** The lines of a request against the price list: each garment and service once, on the list, still offered, at today's price unless the ticket already holds it. */
  private async priced(trx: Trx, pid: string, asked: z.infer<typeof lines>, kept: Map<string, { name: string; unit: string }> = new Map()) {
    const key = (l: { priceId: string; service: Service }) => `${l.priceId}:${l.service}`;
    if (new Set(asked.map(key)).size !== asked.length) throw err(400, 'LAUNDRY_LINE_TWICE', 'A garment is listed twice for the same service');
    const list = new Map((await this.prices(trx, pid, [...new Set(asked.map((l) => l.priceId))])).map((p) => [p.id, p]));
    return asked.map((l) => {
      const had = kept.get(key(l)); if (had) return { priceId: l.priceId, service: l.service, qty: l.qty, name: had.name, unit: had.unit };
      const p = list.get(l.priceId); if (!p) throw err(400, 'LAUNDRY_ITEM_UNKNOWN', 'A garment is not on this branch’s price list');
      if (!p.active) throw err(409, 'LAUNDRY_ITEM_OFF', `${p.name} is no longer on the price list`, { item: p.name });
      const unit = p[COLUMN[l.service]]; if (unit === null) throw err(409, 'LAUNDRY_NOT_OFFERED', `${p.name} has no price for this service`, { item: p.name, service: l.service });
      return { priceId: l.priceId, service: l.service, qty: l.qty, name: p.name, unit };
    });
  }
  private dueCheck(b: Branch, dueOn: string, leaves: string) {
    if (dueOn < b.today) throw err(400, 'LAUNDRY_DUE_PAST', 'The day it is due back cannot be before today');
    const last = leaves > b.today ? leaves : b.today;
    if (dueOn > last) throw err(400, 'LAUNDRY_DUE_AFTER_STAY', `The guest leaves on ${leaves}, so the bag has to be back by then`, { leavesOn: leaves });
  }
  private said(ls: Array<{ name: string; service: Service; qty: number; unit: string }>, cur: string) { return ls.map((l) => ({ item: l.name, service: l.service, qty: l.qty, unit: this.money(l.unit, cur) })); }

  /** A guest's bag is taken: a ticket for their stay, with the pieces by garment and service and the day it is due back. Nothing is charged yet. */
  async take(pid: string, userId: string, i: z.infer<typeof TicketIn>) {
    return this.tdb.tx(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`laundry:${tenant()}`}))`.execute(trx);
      const b = await this.branch(trx, pid); const stay = (await this.stays(trx, pid, i.lineId))[0];
      if (!stay) throw err(409, 'LAUNDRY_NO_STAY', 'Nobody is staying on this booking now, so there is no bill to charge');
      this.dueCheck(b, i.dueOn, stay.leaves);
      const ls = await this.priced(trx, pid, i.lines);
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM laundry_ticket`.execute(trx)).rows[0]!.n;
      const t = await trx.insertInto('laundry_ticket').values({ tenant_id: tenant(), property_id: pid, seq, reservation_id: stay.reservation_id, reservation_room_id: stay.line_id, room_number: stay.room, guest_name: stay.guest,
        taken_on: b.today, due_on: i.dueOn, note: i.note || null, currency: b.currency, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('laundry_ticket_line').values(ls.map((l) => ({ tenant_id: tenant(), ticket_id: t.id, price_id: l.priceId, name: l.name, service: l.service, qty: l.qty, unit_minor: l.unit }))).execute();
      await this.audit.record(trx, { action: 'laundry.ticket.take', resourceType: 'laundry_ticket', resourceId: t.id, propertyId: pid, after: { number: ticketNo(seq), room: stay.room, guest: stay.guest, dueOn: i.dueOn, items: this.said(ls, b.currency) }, note: i.note ?? undefined });
      return { id: t.id, number: ticketNo(seq), room: stay.room };
    });
  }

  private async one(trx: Trx, b: Branch, id: string) {
    const t = (await this.tickets(trx, b, sql`t.id = ${id}`, sql`t.seq`, true))[0];
    if (!t) throw err(404, 'NOT_FOUND', 'Laundry ticket not found');
    if (t.status !== 'OPEN') throw err(409, 'LAUNDRY_TICKET_CLOSED', `${t.number} is already ${t.status === 'DELIVERED' ? 'handed back and on the bill' : 'cancelled'}`, { status: t.status });
    return t;
  }

  /** An open ticket is put right: pieces added, taken off or counted again, or another day. A line that stays keeps the price it was written at. */
  async change(pid: string, userId: string, id: string, i: z.infer<typeof ChangeIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const t = await this.one(trx, b, id);
      if (i.dueOn !== t.dueOn) this.dueCheck(b, i.dueOn, t.leavesOn);
      const kept = new Map(t.lines.map((l) => [`${l.priceId}:${l.service}`, { name: l.name, unit: Money.parse(l.unit, t.currency).minor.toString() }]));
      const ls = await this.priced(trx, pid, i.lines, kept);
      await trx.deleteFrom('laundry_ticket_line').where('ticket_id', '=', id).execute();
      await trx.insertInto('laundry_ticket_line').values(ls.map((l) => ({ tenant_id: tenant(), ticket_id: id, price_id: l.priceId, name: l.name, service: l.service, qty: l.qty, unit_minor: l.unit }))).execute();
      await trx.updateTable('laundry_ticket').set({ due_on: i.dueOn, note: i.note || null, updated_by: userId, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'laundry.ticket.change', resourceType: 'laundry_ticket', resourceId: id, propertyId: pid,
        before: { dueOn: t.dueOn, items: t.lines.map((l) => ({ item: l.name, service: l.service, qty: l.qty, unit: l.unit })) }, after: { number: t.number, dueOn: i.dueOn, items: this.said(ls, t.currency) } });
      return { id, number: t.number };
    });
  }

  /**
   * The bag is handed back: each line goes on the guest's bill as a laundry charge, and the ticket is closed. The caller says the total they were shown,
   * so that a ticket somebody changed in the meantime is not charged unseen.
   */
  async deliver(pid: string, userId: string, id: string, i: z.infer<typeof DeliverIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const t = await this.one(trx, b, id);
      if (Money.parse(i.total, t.currency).minor !== t.totalMinor) throw err(409, 'LAUNDRY_TICKET_CHANGED', `${t.number} has changed: it now comes to ${t.total}`, { total: t.total });
      const folio = await this.folios.ensureGuestFolio(trx, pid, t.reservationId);
      if (folio.status !== 'OPEN') throw err(409, 'FOLIO_NOT_OPEN', 'The bill of this stay is closed, so the laundry cannot be put on it. Cancel the ticket, or reopen the stay at the desk first.');
      if (folio.currency !== t.currency) throw err(409, 'LAUNDRY_CURRENCY', `This bill is in ${folio.currency} and the price list in ${t.currency}. Put the laundry on the bill at the desk and cancel the ticket.`);
      for (const l of t.lines) {
        const unit = Money.parse(l.unit, t.currency).minor, amt = unit * BigInt(l.qty);
        const postingId = await this.folios.post(trx, { folioId: folio.id, propertyId: pid, currency: folio.currency, type: 'CHARGE', txnCode: 'LAUNDRY', amount: amt, quantity: l.qty, unitPrice: unit, businessDate: b.business_date,
          sourceType: 'LAUNDRY_TICKET', sourceRef: l.id, description: `Laundry ${t.number}: ${l.name} (${ON_BILL[l.service]})`, lineId: t.lineId, note: `Guest laundry ${t.number}`, userId });
        await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: folio.id, eventType: 'FolioPosted', propertyId: pid, businessDate: b.business_date, payload: { folioId: folio.id, postingId, txnCode: 'LAUNDRY', amountMinor: amt.toString(), currency: folio.currency } });
        await trx.updateTable('laundry_ticket_line').set({ posting_id: postingId }).where('id', '=', l.id).execute();
      }
      await trx.updateTable('laundry_ticket').set({ status: 'DELIVERED', total_minor: t.totalMinor.toString(), delivered_on: b.today, delivered_by: userId, delivered_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'laundry.ticket.deliver', resourceType: 'laundry_ticket', resourceId: id, propertyId: pid,
        after: { number: t.number, room: t.room, guest: t.guest, reservationId: t.reservationId, items: t.lines.map((l) => ({ item: l.name, service: l.service, qty: l.qty, amount: l.amount })), total: t.total } });
      return { id, number: t.number, room: t.room, total: t.total };
    });
  }

  /** The bag goes back unwashed, or was entered by mistake: the ticket is closed with the reason and nothing is charged. */
  async cancel(pid: string, userId: string, id: string, i: z.infer<typeof CancelIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const t = await this.one(trx, b, id);
      await trx.updateTable('laundry_ticket').set({ status: 'CANCELLED', cancelled_by: userId, cancelled_at: new Date(), cancel_reason: i.reason }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'laundry.ticket.cancel', resourceType: 'laundry_ticket', resourceId: id, propertyId: pid, after: { number: t.number, room: t.room, guest: t.guest, total: t.total }, note: i.reason });
      return { id, number: t.number };
    });
  }

  /** A month's closed tickets, newest first, with what the month's laundry brought in: by the day a bag was handed back, or taken if it was cancelled. */
  async closed(pid: string, m: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const rows = await this.tickets(trx, b, sql`t.status <> 'OPEN' AND to_char(coalesce(t.delivered_on, t.taken_on), 'YYYY-MM') = ${m}`, sql`coalesce(t.delivered_on, t.taken_on) DESC, t.seq DESC`);
      const done = rows.filter((t) => t.status === 'DELIVERED');
      const sum = (f: (t: (typeof done)[number]) => bigint) => done.reduce((s, t) => s + f(t), 0n);
      const byService = SERVICES.map((s) => {
        const ls = done.flatMap((t) => t.lines.filter((l) => l.service === s && !l.offBill).map((l) => ({ qty: l.qty, minor: Money.parse(l.amount, t.currency).minor })));
        return { service: s, pieces: ls.reduce((n, l) => n + l.qty, 0), amount: this.money(ls.reduce((n, l) => n + l.minor, 0n), b.currency)! };
      }).filter((s) => s.pieces > 0);
      return {
        month: m, currency: b.currency, delivered: done.length, cancelled: rows.length - done.length, pieces: done.reduce((n, t) => n + t.pieces, 0),
        charged: this.money(sum((t) => t.totalMinor), b.currency)!, offBill: sum((t) => t.offBillMinor) > 0n ? this.money(sum((t) => t.offBillMinor), b.currency) : null,
        kept: this.money(sum((t) => t.totalMinor - t.offBillMinor), b.currency)!, byService, items: rows.map((t) => this.shown(t)),
      };
    });
  }
}

@Controller('v1/properties/:propertyId/laundry')
export class GuestLaundryController {
  constructor(@Inject(GuestLaundryService) private readonly svc: GuestLaundryService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('laundry.view', P)
  overview(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.overview(pid); }
  @Post('prices') @RequirePermission('laundry.setup', P)
  addPrice(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.savePrice(pid, this.me(), null, parse(PriceIn, b)); }
  @Put('prices/:id') @RequirePermission('laundry.setup', P)
  savePrice(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.savePrice(pid, this.me(), id, parse(PriceIn, b)); }
  @Get('tickets') @RequirePermission('laundry.view', P)
  closed(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('month') m: unknown) { return this.svc.closed(pid, parse(month, m)); }
  @Post('tickets') @RequirePermission('laundry.manage', P)
  take(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.take(pid, this.me(), parse(TicketIn, b)); }
  @Put('tickets/:id') @RequirePermission('laundry.manage', P)
  change(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.change(pid, this.me(), id, parse(ChangeIn, b)); }
  @Post('tickets/:id/deliver') @HttpCode(200) @RequirePermission('laundry.manage', P)
  deliver(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.deliver(pid, this.me(), id, parse(DeliverIn, b)); }
  @Post('tickets/:id/cancel') @HttpCode(200) @RequirePermission('laundry.manage', P)
  cancel(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.cancel(pid, this.me(), id, parse(CancelIn, b)); }
}
