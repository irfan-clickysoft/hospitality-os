import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, LinenMoveKind, LinenPlace, LinenReason } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 3, work package G2, slice 1 (docs/opera-gap-analysis/04-phase-3-plan.md): the hotel's own linen (31.12).
 * A branch keeps its linen by item. Each item says how many pieces a made-up room takes and how many sets the branch should hold; with the number of
 * rooms that gives its par. Linen is in the store, on the floors or at the laundry, and every change is a movement of whole pieces between those places:
 * received into the store, issued to the floors, brought back, sent to the laundry in a batch and returned, or written off with a reason. A count of the
 * store or the floors sets the record right; what was short is a loss, what was over is found. Nothing is edited or deleted: a wrong entry is put
 * right by another. A laundry batch lists what went, what came back and what is missing, and the laundry's bill is checked against what came back.
 */
type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const tenant = () => currentTenant().tenantId;
export const batchNo = (seq: number) => `LB-${String(seq).padStart(4, '0')}`;
/** A branch's par for an item: pieces a room × rooms × sets to hold, rounded up to a whole piece. */
export const parOf = (perRoom: number, rooms: number, parSets: string | number) => Math.ceil((perRoom * rooms * Math.round(Number(parSets) * 10)) / 10);

const COLUMN: Record<LinenPlace, 'in_store' | 'on_floors' | 'at_laundry'> = { STORE: 'in_store', FLOOR: 'on_floors', LAUNDRY: 'at_laundry' };
const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 250 or 250.50');
const note = z.string().trim().max(300).nullish();
const qty = z.number().int().min(1).max(100_000);
const lines = z.array(z.object({ itemId: uuid, qty }).strict()).min(1).max(40);
const shelf = z.enum(['STORE', 'FLOOR']);

const ItemIn = z.object({
  name: z.string().trim().min(2).max(60), perRoom: z.number().int().min(0).max(50), parSets: z.number().min(1).max(9).multipleOf(0.5),
  cost: amount.nullish(), washPrice: amount.nullish(), active: z.boolean().optional(),
}).strict();
const MoveIn = z.object({ kind: z.enum(['RECEIVE', 'ISSUE', 'BACK', 'WRITE_OFF']), lines, place: shelf.optional(), reason: z.enum(['WORN', 'TORN', 'STAINED', 'LOST', 'GUEST', 'OTHER']).optional(), note }).strict()
  .refine((v) => v.kind === 'WRITE_OFF' || (!v.place && !v.reason), 'a place and a reason go with a write-off only');
const CountIn = z.object({ place: shelf, lines: z.array(z.object({ itemId: uuid, counted: z.number().int().min(0).max(100_000) }).strict()).min(1).max(40), note }).strict();
const SendIn = z.object({ laundry: z.string().trim().min(2).max(80), from: shelf.default('FLOOR'), dueOn: businessDate.nullish(), lines, note }).strict();
const ReturnIn = z.object({ lines, note }).strict();
const CloseIn = z.object({ missing: z.number().int().min(0), note }).strict();
const BillIn = z.object({ amount: amount.nullable(), ref: z.string().trim().max(60).nullish() }).strict();
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'month like 2026-09');
const year = z.coerce.number().int().min(2020).max(2100);

interface Item { id: string; name: string; per_room: number; par_sets: string; cost_minor: string | null; wash_price_minor: string | null; in_store: number; on_floors: number; at_laundry: number; active: boolean }
interface Branch { id: string; currency: string; today: string; rooms: number }
interface BatchRow { id: string; seq: number; laundry: string; sent_on: string; due_on: string | null; note: string | null; status: 'OPEN' | 'CLOSED'; bill_minor: string | null; bill_ref: string | null; close_note: string | null; closed_on: string | null; by: string | null }
interface LineRow { batch_id: string; item_id: string; name: string; sent: number; returned: number; missing: number; wash_price_minor: string | null }

@Injectable()
export class LinenService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The branch: its currency, its own date today and how many rooms it lets. */
  private async branch(trx: Trx, pid: string): Promise<Branch> {
    const b = (await sql<Branch>`SELECT p.id, p.currency, to_char(now() AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS today,
      (SELECT count(*)::int FROM room r WHERE r.tenant_id = p.tenant_id AND r.property_id = p.id AND r.status = 'ACTIVE') AS rooms FROM property p WHERE p.id = ${pid}`.execute(trx)).rows[0];
    if (!b) throw err(404, 'NOT_FOUND', 'Property not found');
    return b;
  }
  private money(minor: string | bigint | null, cur: string) { return minor === null ? null : Money.ofMinor(BigInt(minor), cur).toDecimalString(); }
  private minor(v: string | null | undefined, cur: string) { return v === null || v === undefined ? null : Money.parse(v, cur).minor.toString(); }

  /** The items named in a request, locked so two entries at once cannot both take the same pieces. */
  private async take(trx: Trx, pid: string, ids: string[]): Promise<Map<string, Item>> {
    if (new Set(ids).size !== ids.length) throw err(400, 'LINEN_ITEM_TWICE', 'An item is listed twice');
    const rows = (await sql<Item>`SELECT id, name, per_room, par_sets::text, cost_minor::text, wash_price_minor::text, in_store, on_floors, at_laundry, active FROM linen_item
      WHERE property_id = ${pid} AND id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`.execute(trx)).rows;
    if (rows.length !== ids.length) throw err(404, 'NOT_FOUND', 'No such linen item at this branch');
    return new Map(rows.map((r) => [r.id, r]));
  }
  /** One movement: the pieces leave one place and arrive at another, and the ledger says so. */
  private async move(trx: Trx, b: Branch, userId: string, it: Item, m: { kind: LinenMoveKind; qty: number; from: LinenPlace | null; to: LinenPlace | null; reason?: LinenReason | null; note?: string | null; batchId?: string | null }) {
    if (m.from) {
      const there = it[COLUMN[m.from]];
      if (there < m.qty) throw err(409, 'LINEN_NOT_THERE', `Only ${there} of ${it.name} are there by the record. Count that place first if the record is wrong.`, { item: it.name, place: m.from, there });
      it[COLUMN[m.from]] -= m.qty;
    }
    if (m.to) it[COLUMN[m.to]] += m.qty;
    await sql`UPDATE linen_item SET in_store = ${it.in_store}, on_floors = ${it.on_floors}, at_laundry = ${it.at_laundry} WHERE id = ${it.id}`.execute(trx);
    await trx.insertInto('linen_move').values({ tenant_id: tenant(), property_id: b.id, item_id: it.id, kind: m.kind, qty: m.qty, from_place: m.from, to_place: m.to, reason: m.reason ?? null, note: m.note || null,
      batch_id: m.batchId ?? null, cost_minor: it.cost_minor, day: b.today, created_by: userId }).execute();
  }

  /** Stock against par: every item with what is in each place, and what the branch should hold. */
  async list(pid: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const rows = (await sql<Item>`SELECT id, name, per_room, par_sets::text, cost_minor::text, wash_price_minor::text, in_store, on_floors, at_laundry, active FROM linen_item
        WHERE property_id = ${pid} ORDER BY active DESC, lower(name)`.execute(trx)).rows;
      const open = (await sql<{ n: number; late: number }>`SELECT count(*)::int AS n, count(*) FILTER (WHERE due_on < ${b.today}::date)::int AS late FROM linen_batch WHERE property_id = ${pid} AND status = 'OPEN'`.execute(trx)).rows[0]!;
      const laundries = (await sql<{ laundry: string }>`SELECT laundry FROM (SELECT DISTINCT ON (lower(laundry)) laundry, created_at FROM linen_batch WHERE property_id = ${pid} ORDER BY lower(laundry), created_at DESC) x ORDER BY created_at DESC LIMIT 8`.execute(trx)).rows;
      return {
        today: b.today, currency: b.currency, rooms: b.rooms, openBatches: open.n, lateBatches: open.late, laundries: laundries.map((l) => l.laundry),
        items: rows.map((r) => {
          const total = r.in_store + r.on_floors + r.at_laundry; const par = parOf(r.per_room, b.rooms, r.par_sets);
          return { id: r.id, name: r.name, perRoom: r.per_room, parSets: Number(r.par_sets), cost: this.money(r.cost_minor, b.currency), washPrice: this.money(r.wash_price_minor, b.currency), active: r.active,
            inStore: r.in_store, onFloors: r.on_floors, atLaundry: r.at_laundry, total, par, short: Math.max(0, par - total) };
        }),
      };
    });
  }

  async saveItem(pid: string, userId: string, id: string | null, i: z.infer<typeof ItemIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const twin = (await sql<{ id: string }>`SELECT id FROM linen_item WHERE property_id = ${pid} AND lower(btrim(name)) = lower(${i.name}) ${id ? sql`AND id <> ${id}` : sql``}`.execute(trx)).rows[0];
      if (twin) throw err(409, 'LINEN_ITEM_EXISTS', 'This branch already has a linen item with that name');
      const values = { name: i.name, per_room: i.perRoom, par_sets: i.parSets, cost_minor: this.minor(i.cost, b.currency), wash_price_minor: this.minor(i.washPrice, b.currency) };
      if (!id) {
        const r = await trx.insertInto('linen_item').values({ tenant_id: tenant(), property_id: pid, ...values, created_by: userId }).returning('id').executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'linen.item', resourceType: 'linen_item', resourceId: r.id, propertyId: pid, after: { name: i.name, perRoom: i.perRoom, parSets: i.parSets, cost: i.cost ?? null, washPrice: i.washPrice ?? null } });
        return { id: r.id };
      }
      const it = (await this.take(trx, pid, [id])).get(id)!; const active = i.active ?? it.active;
      if (!active && it.in_store + it.on_floors + it.at_laundry > 0) throw err(409, 'LINEN_ITEM_IN_USE', 'Some of this item is still on the record. Write off or count what is left before putting the item away.');
      await trx.updateTable('linen_item').set({ ...values, active, updated_by: userId, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'linen.item', resourceType: 'linen_item', resourceId: id, propertyId: pid,
        before: { name: it.name, perRoom: it.per_room, parSets: Number(it.par_sets), cost: this.money(it.cost_minor, b.currency), washPrice: this.money(it.wash_price_minor, b.currency), active: it.active },
        after: { name: i.name, perRoom: i.perRoom, parSets: i.parSets, cost: i.cost ?? null, washPrice: i.washPrice ?? null, active } });
      return { id };
    });
  }

  /** New linen into the store, an issue to the floors, clean linen brought back, or a write-off with its reason. */
  async record(pid: string, userId: string, i: z.infer<typeof MoveIn>) {
    if (i.kind === 'WRITE_OFF') {
      if (!i.place || !i.reason) throw err(400, 'LINEN_REASON_NEEDED', 'Say where the linen was and why it is written off');
      if (i.reason === 'OTHER' && !i.note) throw err(400, 'NOTE_REQUIRED', 'Say what happened to it');
    }
    const route: Record<typeof i.kind, [LinenPlace | null, LinenPlace | null]> = { RECEIVE: [null, 'STORE'], ISSUE: ['STORE', 'FLOOR'], BACK: ['FLOOR', 'STORE'], WRITE_OFF: [i.place ?? null, null] };
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const items = await this.take(trx, pid, i.lines.map((l) => l.itemId)); const [from, to] = route[i.kind]; const done = [];
      for (const l of i.lines) {
        const it = items.get(l.itemId)!; if (!it.active) throw err(409, 'LINEN_ITEM_OFF', `${it.name} is no longer kept`);
        await this.move(trx, b, userId, it, { kind: i.kind, qty: l.qty, from, to, reason: i.reason ?? null, note: i.note });
        done.push({ item: it.name, qty: l.qty });
      }
      await this.audit.record(trx, { action: `linen.${i.kind.toLowerCase()}`, resourceType: 'property', resourceId: pid, propertyId: pid, after: { items: done, ...(i.place ? { place: i.place } : {}), ...(i.reason ? { reason: i.reason } : {}) }, note: i.note ?? undefined });
      return { moved: done.length };
    });
  }

  /**
   * A count of the store or the floors: the record becomes what was counted, and the difference is kept as short or found. The first time a place is
   * counted for an item, with nothing ever entered there, what is counted is its opening stock: it was always there, so it is not "found".
   */
  async count(pid: string, userId: string, i: z.infer<typeof CountIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const ids = i.lines.map((l) => l.itemId); const items = await this.take(trx, pid, ids); const diffs = [];
      const known = new Set((await sql<{ item_id: string }>`SELECT DISTINCT item_id FROM linen_move WHERE item_id = ANY(${ids}::uuid[]) AND (from_place = ${i.place} OR to_place = ${i.place})`.execute(trx)).rows.map((r) => r.item_id));
      for (const l of i.lines) {
        const it = items.get(l.itemId)!; if (!it.active) throw err(409, 'LINEN_ITEM_OFF', `${it.name} is no longer kept`);
        const was = it[COLUMN[i.place]]; const diff = l.counted - was; const opening = diff > 0 && !known.has(it.id);
        if (diff < 0) await this.move(trx, b, userId, it, { kind: 'COUNT', qty: -diff, from: i.place, to: null, note: i.note });
        if (diff > 0) await this.move(trx, b, userId, it, { kind: opening ? 'OPENING' : 'COUNT', qty: diff, from: null, to: i.place, note: i.note });
        diffs.push({ itemId: it.id, item: it.name, was, counted: l.counted, difference: diff, opening });
      }
      await this.audit.record(trx, { action: 'linen.count', resourceType: 'property', resourceId: pid, propertyId: pid, after: { place: i.place, items: diffs.map(({ item, was, counted }) => ({ item, was, counted })) }, note: i.note ?? undefined });
      return { place: i.place, items: diffs };
    });
  }

  private async batch(trx: Trx, pid: string, id: string) {
    const r = (await sql<{ id: string; seq: number; status: 'OPEN' | 'CLOSED'; laundry: string }>`SELECT id, seq, status, laundry FROM linen_batch WHERE id = ${id} AND property_id = ${pid} FOR UPDATE`.execute(trx)).rows[0];
    if (!r) throw err(404, 'NOT_FOUND', 'No such laundry batch at this branch');
    return r;
  }
  private batchLines(trx: Trx, ids: string[]) {
    return sql<LineRow>`SELECT l.batch_id, l.item_id, i.name, l.sent, l.returned, l.missing, l.wash_price_minor::text FROM linen_batch_line l JOIN linen_item i ON i.tenant_id = l.tenant_id AND i.id = l.item_id
      WHERE l.batch_id = ANY(${ids}::uuid[]) ORDER BY lower(i.name)`.execute(trx).then((r) => r.rows);
  }

  /** Linen leaves for the laundry in a batch: what went, from where, to whom and when it is due back. */
  async send(pid: string, userId: string, i: z.infer<typeof SendIn>) {
    return this.tdb.tx(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`linen:${tenant()}`}))`.execute(trx);
      const b = await this.branch(trx, pid); const items = await this.take(trx, pid, i.lines.map((l) => l.itemId));
      if (i.dueOn && i.dueOn < b.today) throw err(400, 'LINEN_DUE_PAST', 'The day it is due back cannot be before today');
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM linen_batch`.execute(trx)).rows[0]!.n;
      const batch = await trx.insertInto('linen_batch').values({ tenant_id: tenant(), property_id: pid, seq, laundry: i.laundry, sent_on: b.today, due_on: i.dueOn ?? null, note: i.note || null, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      const sent = [];
      for (const l of i.lines) {
        const it = items.get(l.itemId)!; if (!it.active) throw err(409, 'LINEN_ITEM_OFF', `${it.name} is no longer kept`);
        await trx.insertInto('linen_batch_line').values({ tenant_id: tenant(), batch_id: batch.id, item_id: it.id, sent: l.qty, wash_price_minor: it.wash_price_minor }).execute();
        await this.move(trx, b, userId, it, { kind: 'SEND', qty: l.qty, from: i.from, to: 'LAUNDRY', batchId: batch.id, note: i.note });
        sent.push({ item: it.name, qty: l.qty });
      }
      await this.audit.record(trx, { action: 'linen.batch.send', resourceType: 'linen_batch', resourceId: batch.id, propertyId: pid, after: { number: batchNo(seq), laundry: i.laundry, from: i.from, dueOn: i.dueOn ?? null, items: sent } });
      return { id: batch.id, number: batchNo(seq) };
    });
  }

  /** Linen comes back from the laundry into the store; a batch may come back in parts. */
  async receiveBack(pid: string, userId: string, id: string, i: z.infer<typeof ReturnIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const batch = await this.batch(trx, pid, id);
      if (batch.status !== 'OPEN') throw err(409, 'LINEN_BATCH_CLOSED', 'This batch is closed. Linen that turns up later is entered at the next count of the store.');
      const items = await this.take(trx, pid, i.lines.map((l) => l.itemId)); const byItem = new Map((await this.batchLines(trx, [id])).map((l) => [l.item_id, l])); const back = [];
      for (const l of i.lines) {
        const line = byItem.get(l.itemId); const it = items.get(l.itemId)!;
        if (!line) throw err(400, 'LINEN_NOT_IN_BATCH', `${it.name} was not sent in this batch`);
        const out = line.sent - line.returned;
        if (l.qty > out) throw err(409, 'LINEN_MORE_THAN_SENT', `Only ${out} of ${it.name} are still out in this batch`, { item: it.name, outstanding: out });
        await sql`UPDATE linen_batch_line SET returned = returned + ${l.qty} WHERE batch_id = ${id} AND item_id = ${it.id}`.execute(trx);
        await this.move(trx, b, userId, it, { kind: 'RETURN', qty: l.qty, from: 'LAUNDRY', to: 'STORE', batchId: id, note: i.note });
        back.push({ item: it.name, qty: l.qty });
      }
      await this.audit.record(trx, { action: 'linen.batch.return', resourceType: 'linen_batch', resourceId: id, propertyId: pid, after: { number: batchNo(batch.seq), items: back }, note: i.note ?? undefined });
      return { id, number: batchNo(batch.seq) };
    });
  }

  /** Closing a batch: whatever has not come back is missing at the laundry and leaves the record as a loss. */
  async close(pid: string, userId: string, id: string, i: z.infer<typeof CloseIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const batch = await this.batch(trx, pid, id);
      if (batch.status !== 'OPEN') throw err(409, 'LINEN_BATCH_CLOSED', 'This batch is already closed');
      const out = (await this.batchLines(trx, [id])).filter((l) => l.sent > l.returned); const missing = out.reduce((t, l) => t + l.sent - l.returned, 0);
      if (missing !== i.missing) throw err(409, 'LINEN_OUTSTANDING_CHANGED', `${missing} pieces are still out in this batch. Look at it again before closing.`, { outstanding: missing });
      const items = await this.take(trx, pid, out.map((l) => l.item_id));
      for (const l of out) {
        const n = l.sent - l.returned;
        await sql`UPDATE linen_batch_line SET missing = ${n} WHERE batch_id = ${id} AND item_id = ${l.item_id}`.execute(trx);
        await this.move(trx, b, userId, items.get(l.item_id)!, { kind: 'WRITE_OFF', qty: n, from: 'LAUNDRY', to: null, reason: 'LAUNDRY', batchId: id, note: i.note });
      }
      await trx.updateTable('linen_batch').set({ status: 'CLOSED', closed_by: userId, closed_at: new Date(), close_note: i.note || null }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'linen.batch.close', resourceType: 'linen_batch', resourceId: id, propertyId: pid, after: { number: batchNo(batch.seq), missing: out.map((l) => ({ item: l.name, qty: l.sent - l.returned })) }, note: i.note ?? undefined });
      return { id, number: batchNo(batch.seq), missing };
    });
  }

  /** The laundry's bill for a batch, as typed from the paper, to set beside what the batch says it should be. */
  async bill(pid: string, userId: string, id: string, i: z.infer<typeof BillIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const batch = await this.batch(trx, pid, id); const minor = this.minor(i.amount, b.currency);
      await trx.updateTable('linen_batch').set({ bill_minor: minor, bill_ref: minor === null ? null : i.ref || null, bill_by: minor === null ? null : userId, bill_at: minor === null ? null : new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'linen.batch.bill', resourceType: 'linen_batch', resourceId: id, propertyId: pid, after: { number: batchNo(batch.seq), bill: i.amount, ref: i.ref ?? null } });
      return { id };
    });
  }

  /** Laundry batches: the open ones first, then the latest closed ones, each with what went, what came back, what is missing and the bill check. */
  async batches(pid: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const rows = (await sql<BatchRow>`SELECT x.id, x.seq, x.laundry, x.sent_on::text, x.due_on::text, x.note, x.status, x.bill_minor::text, x.bill_ref, x.close_note,
        to_char(x.closed_at AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS closed_on, u.full_name AS by
        FROM linen_batch x JOIN property p ON p.tenant_id = x.tenant_id AND p.id = x.property_id LEFT JOIN staff_user u ON u.tenant_id = x.tenant_id AND u.id = x.created_by
        WHERE x.property_id = ${pid} ORDER BY (x.status = 'OPEN') DESC, x.seq DESC LIMIT 100`.execute(trx)).rows;
      const all = rows.length ? await this.batchLines(trx, rows.map((r) => r.id)) : [];
      return {
        today: b.today, currency: b.currency,
        items: rows.map((r) => {
          const ls = all.filter((l) => l.batch_id === r.id); const sum = (f: (l: LineRow) => number) => ls.reduce((t, l) => t + f(l), 0);
          const expected = ls.reduce((t, l) => t + BigInt(l.wash_price_minor ?? 0) * BigInt(l.returned), 0n); const bill = r.bill_minor === null ? null : BigInt(r.bill_minor);
          return {
            id: r.id, number: batchNo(r.seq), laundry: r.laundry, sentOn: r.sent_on, dueOn: r.due_on, note: r.note, status: r.status, late: r.status === 'OPEN' && r.due_on !== null && r.due_on < b.today, closedOn: r.closed_on, closeNote: r.close_note, by: r.by,
            lines: ls.map((l) => ({ itemId: l.item_id, name: l.name, sent: l.sent, returned: l.returned, missing: l.missing, outstanding: r.status === 'OPEN' ? l.sent - l.returned : 0, washPrice: this.money(l.wash_price_minor, b.currency) })),
            sent: sum((l) => l.sent), returned: sum((l) => l.returned), missing: sum((l) => l.missing), outstanding: r.status === 'OPEN' ? sum((l) => l.sent - l.returned) : 0,
            // the laundry is paid for what it brought back, at the price on the day the linen went
            expected: this.money(expected, b.currency), unpriced: ls.some((l) => l.returned > 0 && l.wash_price_minor === null),
            bill: this.money(bill, b.currency), billRef: r.bill_ref, difference: bill === null ? null : this.signed(bill - expected, b.currency),
          };
        }),
      };
    });
  }
  private signed(minor: bigint, cur: string) { return `${minor < 0n ? '-' : ''}${Money.ofMinor(minor < 0n ? -minor : minor, cur).toDecimalString()}`; }

  /** The ledger for a month, newest first. */
  async moves(pid: string, m: string) {
    return this.tdb.tx(async (trx) => {
      await this.branch(trx, pid);
      const rows = (await sql<{ id: string; day: string; at: Date; kind: LinenMoveKind; item: string; qty: number; from_place: LinenPlace | null; to_place: LinenPlace | null; reason: LinenReason | null; note: string | null; seq: number | null; by: string | null }>`
        SELECT m.id, m.day::text, m.created_at AS at, m.kind, i.name AS item, m.qty, m.from_place, m.to_place, m.reason, m.note, x.seq, u.full_name AS by
        FROM linen_move m JOIN linen_item i ON i.tenant_id = m.tenant_id AND i.id = m.item_id LEFT JOIN linen_batch x ON x.tenant_id = m.tenant_id AND x.id = m.batch_id LEFT JOIN staff_user u ON u.tenant_id = m.tenant_id AND u.id = m.created_by
        WHERE m.property_id = ${pid} AND m.day >= ${`${m}-01`}::date AND m.day < (${`${m}-01`}::date + interval '1 month') ORDER BY m.created_at DESC, i.name LIMIT 500`.execute(trx)).rows;
      return { month: m, items: rows.map((r) => ({ id: r.id, day: r.day, at: r.at.toISOString(), kind: r.kind, item: r.item, qty: r.qty, from: r.from_place, to: r.to_place, reason: r.reason, note: r.note, batch: r.seq === null ? null : batchNo(r.seq), by: r.by })) };
    });
  }

  /** Losses for a year: what was written off or found short at a count, by month, by item and by reason, valued at what a piece cost on the day. */
  async losses(pid: string, y: number) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid);
      const rows = (await sql<{ m: string; item_id: string; name: string; reason: string; lost: number; value: string; unpriced: number }>`
        SELECT to_char(m.day, 'YYYY-MM') AS m, m.item_id, i.name, coalesce(m.reason, 'COUNT') AS reason, sum(m.qty)::int AS lost, sum(m.qty * coalesce(m.cost_minor, 0))::text AS value, count(*) FILTER (WHERE m.cost_minor IS NULL)::int AS unpriced
        FROM linen_move m JOIN linen_item i ON i.tenant_id = m.tenant_id AND i.id = m.item_id
        WHERE m.property_id = ${pid} AND m.to_place IS NULL AND m.day >= ${`${y}-01-01`}::date AND m.day <= ${`${y}-12-31`}::date GROUP BY 1, 2, 3, 4`.execute(trx)).rows;
      const found = (await sql<{ m: string; n: number }>`SELECT to_char(day, 'YYYY-MM') AS m, sum(qty)::int AS n FROM linen_move WHERE property_id = ${pid} AND kind = 'COUNT' AND from_place IS NULL
        AND day >= ${`${y}-01-01`}::date AND day <= ${`${y}-12-31`}::date GROUP BY 1`.execute(trx)).rows;
      const group = <K extends string>(key: (r: (typeof rows)[number]) => K) => {
        const out = new Map<K, { lost: number; value: bigint }>();
        for (const r of rows) { const g = out.get(key(r)) ?? { lost: 0, value: 0n }; g.lost += r.lost; g.value += BigInt(r.value); out.set(key(r), g); }
        return out;
      };
      const byMonth = group((r) => r.m); const byReason = group((r) => r.reason); const byItem = group((r) => r.item_id); const names = new Map(rows.map((r) => [r.item_id, r.name]));
      const total = rows.reduce((t, r) => ({ lost: t.lost + r.lost, value: t.value + BigInt(r.value) }), { lost: 0, value: 0n });
      return {
        year: y, currency: b.currency, lost: total.lost, value: this.money(total.value, b.currency), unpriced: rows.some((r) => r.unpriced > 0),
        months: Array.from({ length: 12 }, (_, k) => `${y}-${String(k + 1).padStart(2, '0')}`).map((m) => ({ month: m, lost: byMonth.get(m)?.lost ?? 0, value: this.money(byMonth.get(m)?.value ?? 0n, b.currency), found: found.find((f) => f.m === m)?.n ?? 0 })),
        items: [...byItem].map(([id, g]) => ({ itemId: id, name: names.get(id)!, lost: g.lost, value: this.money(g.value, b.currency) })).sort((a, c) => c.lost - a.lost || a.name.localeCompare(c.name)),
        reasons: [...byReason].map(([reason, g]) => ({ reason, lost: g.lost, value: this.money(g.value, b.currency) })).sort((a, c) => c.lost - a.lost || a.reason.localeCompare(c.reason)),
      };
    });
  }
}

@Controller('v1/properties/:propertyId/linen')
export class LinenController {
  constructor(@Inject(LinenService) private readonly svc: LinenService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('linen.view', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.list(pid); }
  @Post('items') @RequirePermission('linen.setup', P)
  addItem(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.saveItem(pid, this.me(), null, parse(ItemIn, b)); }
  @Put('items/:id') @RequirePermission('linen.setup', P)
  saveItem(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.saveItem(pid, this.me(), id, parse(ItemIn, b)); }
  @Post('moves') @HttpCode(200) @RequirePermission('linen.manage', P)
  record(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.record(pid, this.me(), parse(MoveIn, b)); }
  @Get('moves') @RequirePermission('linen.view', P)
  moves(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('month') m: unknown) { return this.svc.moves(pid, parse(month, m)); }
  @Post('count') @HttpCode(200) @RequirePermission('linen.manage', P)
  count(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.count(pid, this.me(), parse(CountIn, b)); }
  @Get('batches') @RequirePermission('linen.view', P)
  batches(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.batches(pid); }
  @Post('batches') @RequirePermission('linen.manage', P)
  send(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.send(pid, this.me(), parse(SendIn, b)); }
  @Post('batches/:id/return') @HttpCode(200) @RequirePermission('linen.manage', P)
  receiveBack(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.receiveBack(pid, this.me(), id, parse(ReturnIn, b)); }
  @Post('batches/:id/close') @HttpCode(200) @RequirePermission('linen.manage', P)
  close(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.close(pid, this.me(), id, parse(CloseIn, b)); }
  @Put('batches/:id/bill') @RequirePermission('linen.manage', P)
  bill(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.bill(pid, this.me(), id, parse(BillIn, b)); }
  @Get('losses') @RequirePermission('linen.view', P)
  losses(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('year') y: unknown) { return this.svc.losses(pid, parse(year, y)); }
}
