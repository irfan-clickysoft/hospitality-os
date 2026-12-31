import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { toBase } from '../recipes/costing.js';
import { UNITS } from '../recipes/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FinanceService } from './finance.js';
import { orderBills, orderNo, type Difference } from './purchase-match.js';
import { SuppliersService } from './suppliers.js';

const P = { scope: (req: { params: { propertyId: string } }) => ({ propertyId: req.params.propertyId }) } as const;
const err = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const amount = z.string().trim().regex(/^\d{1,11}(\.\d{1,2})?$/, 'Use an amount like 1500');
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => { const x = new Date(`${d}T00:00:00Z`); return !Number.isNaN(x.getTime()) && x.toISOString().slice(0, 10) === d; }, 'Not a date');
const qty = z.number().positive().max(1_000_000).refine((v) => Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-4, 'At most three decimals');
const text = (max: number) => z.string().trim().max(max);
const LineIn = z.object({ stockItemId: uuid.nullish(), description: text(200).optional(), qty, unit: z.string().trim().min(1).max(20), price: amount }).strict();
const OrderIn = z.object({ supplierId: uuid, expectedOn: date.nullish(), note: text(500).nullish(), lines: z.array(LineIn).min(1).max(50) }).strict();
const OrderEdit = OrderIn.extend({ version: z.number().int() }).strict();
const Decide = z.object({ approve: z.boolean(), version: z.number().int(), note: text(300).optional() }).strict();
const SendIn = z.object({ how: z.enum(['EMAIL', 'PRINT', 'PHONE']), to: z.string().trim().toLowerCase().max(254).regex(/^[^\s<>",;@]+@[^\s<>",;@]+\.[^\s<>",;@]+$/, 'Enter one email address').optional() }).strict();
const Reason = z.object({ reason: text(300).min(3, 'Say why') }).strict();
const ReceiveIn = z.object({ receivedOn: date.optional(), note: text(300).nullish(), more: z.boolean().optional(), lines: z.array(z.object({ lineId: uuid, qty }).strict()).min(1).max(50) }).strict();
const account = z.string().regex(/^[0-9]{4,8}$/);
const BillIn = z.object({ billNo: z.string().trim().min(1).max(60), billDate: date, dueDate: date.optional(),
  lines: z.array(z.union([z.object({ lineId: uuid, qty, amount, account }).strict(), z.object({ extra: text(200).min(2), amount, account }).strict()])).min(1).max(60) }).strict();
const Accept = z.object({ note: text(300).min(3, 'Say why it is accepted') }).strict();
const ListQ = z.object({ show: z.enum(['open', 'all']).default('open'), supplierId: uuid.optional() });
type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];
type Status = 'PENDING' | 'REJECTED' | 'APPROVED' | 'SENT' | 'RECEIVED' | 'CLOSED' | 'CANCELLED';
const LIVE_BILL = sql`EXISTS (SELECT 1 FROM purchase_bill b JOIN supplier_bill s ON s.tenant_id = b.tenant_id AND s.id = b.bill_id JOIN voucher v ON v.tenant_id = s.tenant_id AND v.id = s.voucher_id WHERE b.tenant_id = o.tenant_id AND b.order_id = o.id AND NOT s.reversed AND v.status <> 'CANCELLED')`;

/**
 * Purchase orders (Phase 3 G4, 31.11): raised by one person and approved by another above the amount the business sets, sent, received in parts into the branch's
 * stock, and billed. The supplier's bill is an ordinary draft bill in the books; until it agrees with the order and what arrived, or someone accepts the
 * difference, SuppliersService.pay refuses to pay it.
 */
@Injectable()
export class PurchasingService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService,
    @Inject(SuppliersService) private readonly suppliers: SuppliersService, @Inject(MailService) private readonly mail: MailService) {}

  private async branch(trx: Trx, id: string) {
    const p = (await sql<{ id: string; name: string; currency: string; today: string }>`SELECT id, name, currency, to_char(now() AT TIME ZONE timezone, 'YYYY-MM-DD') AS today FROM property WHERE id = ${id}`.execute(trx)).rows[0];
    if (!p) throw err(404, 'NOT_FOUND', 'No such branch'); return p;
  }
  private async lock(trx: Trx, propertyId: string, id: string) {
    const o = await trx.selectFrom('purchase_order').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!o) throw err(404, 'NOT_FOUND', 'No such purchase order'); return o;
  }
  private must(o: { status: string }, ...allowed: Status[]) {
    if (!(allowed as string[]).includes(o.status)) throw err(409, 'PURCHASE_STATUS', `This cannot be done to an order that is ${o.status.toLowerCase()}`, { status: o.status });
  }
  /** The supplier's bills are for those who approve orders or see the books. The kitchen orders and receives, and is told only that a bill exists. */
  private async seesBills(propertyId: string) {
    const can = async (permission: string) => (await this.authz.check(currentTenant().actorId!, { permission, scope: { propertyId } })).effect === 'ALLOW';
    return (await can('purchase.approve')) || (await can('finance.view'));
  }
  private names = async (trx: Trx, ids: Array<string | null>) => {
    const u = [...new Set(ids.filter((x): x is string => !!x))];
    return new Map(u.length ? (await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', u).execute()).map((x) => [x.id, x.full_name]) : []);
  };
  private async lines(trx: Trx, orderIds: string[]) {
    if (!orderIds.length) return [];
    return (await sql<{ id: string; order_id: string; line_no: number; stock_item_id: string | null; description: string; qty: string; unit: string; price_minor: string; total_minor: string; received: string; billed: string }>`
      SELECT l.id, l.order_id, l.line_no, l.stock_item_id, l.description, l.qty::text, l.unit, l.price_minor::text, l.total_minor::text,
        coalesce((SELECT sum(g.qty) FROM goods_receipt_line g JOIN goods_receipt r ON r.tenant_id = g.tenant_id AND r.id = g.receipt_id WHERE g.tenant_id = l.tenant_id AND g.order_line_id = l.id AND r.voided_at IS NULL), 0)::text AS received,
        coalesce((SELECT sum(bl.qty) FROM purchase_bill_line bl JOIN supplier_bill s ON s.tenant_id = bl.tenant_id AND s.id = bl.bill_id JOIN voucher v ON v.tenant_id = s.tenant_id AND v.id = s.voucher_id WHERE bl.tenant_id = l.tenant_id AND bl.order_line_id = l.id AND NOT s.reversed AND v.status <> 'CANCELLED'), 0)::text AS billed
      FROM purchase_order_line l WHERE l.order_id IN (${sql.join(orderIds.map((i) => sql`${i}::uuid`))}) ORDER BY l.order_id, l.line_no`.execute(trx)).rows;
  }

  /** What the order form needs: suppliers in use, the branch's stock with what is running low, and the amount above which a second person decides. */
  async options(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.branch(trx, propertyId); const s = await this.fin.settings(trx);
      const sup = await trx.selectFrom('supplier').select(['id', 'name', 'email']).where('status', '=', 'ACTIVE').orderBy('name').execute();
      const items = await trx.selectFrom('stock_item').select(['id', 'name', 'unit', 'on_hand', 'reorder_level', 'unit_cost_minor']).where('property_id', '=', propertyId).where('active', '=', true).orderBy('name').execute();
      return { today: p.today, currency: s.base_currency, limit: Money.ofMinor(BigInt(s.purchase_limit_minor), s.base_currency).toDecimalString(), suppliers: sup,
        stock: items.map((i) => { const big = i.unit === 'g' ? 'kg' : i.unit === 'ml' ? 'l' : 'pcs'; const f = toBase(1, big, i.unit as 'g')!;
          return { id: i.id, name: i.name, unit: i.unit, orderUnit: big, onHand: Number(i.on_hand) / f, reorderLevel: i.reorder_level === null ? null : Number(i.reorder_level) / f, low: i.reorder_level !== null && Number(i.on_hand) <= Number(i.reorder_level),
            price: Money.ofMinor(BigInt(Math.round(Number(i.unit_cost_minor) * f)), s.base_currency).toDecimalString() }; }) };
    });
  }

  async list(propertyId: string, q: z.infer<typeof ListQ>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.branch(trx, propertyId); const sees = await this.seesBills(propertyId);
      // an order still needs someone while it is not finished, or while its bill has not come or differs
      const rows = (await sql<{ id: string; seq: number; supplier: string; status: Status; currency: string; total_minor: string; ordered_on: string; expected_on: string | null; raised_by: string; has_bill: boolean }>`
        SELECT o.id, o.seq, s.name AS supplier, o.status, o.currency, o.total_minor::text, o.ordered_on::text, o.expected_on::text, o.raised_by, ${LIVE_BILL} AS has_bill
        FROM purchase_order o JOIN supplier s ON s.tenant_id = o.tenant_id AND s.id = o.supplier_id WHERE o.property_id = ${propertyId} ${q.supplierId ? sql`AND o.supplier_id = ${q.supplierId}` : sql``} ORDER BY o.seq DESC LIMIT 500`.execute(trx)).rows;
      const ls = await this.lines(trx, rows.map((r) => r.id)); const who = await this.names(trx, rows.map((r) => r.raised_by)); const match = rows.length ? [...(await orderBills(trx, { orderIds: rows.map((r) => r.id) })).values()] : [];
      const items = rows.map((r) => {
        const mine = ls.filter((l) => l.order_id === r.id); const got = mine.some((l) => Number(l.received) > 0); const waits = mine.some((l) => Number(l.received) > Number(l.billed) + 1e-6);
        const differs = match.some((m) => m.orderId === r.id && m.state === 'DIFFERENT');
        return { id: r.id, number: orderNo(r.seq), supplier: r.supplier, status: r.status, partly: r.status === 'SENT' && got, total: Money.ofMinor(BigInt(r.total_minor), r.currency).toDecimalString(), currency: r.currency, orderedOn: r.ordered_on, expectedOn: r.expected_on,
          late: r.status === 'SENT' && !!r.expected_on && r.expected_on < p.today, raisedBy: who.get(r.raised_by) ?? null, what: mine.map((l) => l.description).slice(0, 3).join(', ') + (mine.length > 3 ? ` +${mine.length - 3}` : ''),
          bill: !sees ? null : differs ? 'DIFFERENT' as const : got && waits ? 'AWAITED' as const : r.has_bill ? 'IN' as const : null };
      });
      return { today: p.today, items: q.show === 'all' ? items : items.filter((i) => ['PENDING', 'REJECTED', 'APPROVED', 'SENT'].includes(i.status) || i.bill === 'DIFFERENT' || i.bill === 'AWAITED') };
    });
  }

  async get(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const o = await trx.selectFrom('purchase_order as o').innerJoin('supplier as s', (j) => j.onRef('s.id', '=', 'o.supplier_id').onRef('s.tenant_id', '=', 'o.tenant_id')).selectAll('o').select(['s.name as supplier', 's.phone as supplier_phone', 's.email as supplier_email', 's.contact_name as supplier_contact']).where('o.id', '=', id).where('o.property_id', '=', propertyId).executeTakeFirst();
      if (!o) throw err(404, 'NOT_FOUND', 'No such purchase order');
      const f = (v: string | bigint) => Money.ofMinor(BigInt(v), o.currency).toDecimalString();
      const ls = await this.lines(trx, [id]);
      const gr = await trx.selectFrom('goods_receipt').selectAll().where('order_id', '=', id).orderBy('seq').execute();
      const gl = gr.length ? await trx.selectFrom('goods_receipt_line').selectAll().where('receipt_id', 'in', gr.map((g) => g.id)).execute() : [];
      const bills = (await sql<{ id: string; bill_no: string; bill_date: string; total: string; reversed: boolean; vstatus: string; voucher_id: string; created_by: string; accepted_by: string | null; accept_note: string | null; paid: string }>`
        SELECT s.id, s.bill_no, s.bill_date::text, s.total_minor::text AS total, s.paid_minor::text AS paid, s.reversed, v.status AS vstatus, v.id AS voucher_id, b.created_by, b.accepted_by, b.accept_note
        FROM purchase_bill b JOIN supplier_bill s ON s.tenant_id = b.tenant_id AND s.id = b.bill_id JOIN voucher v ON v.tenant_id = s.tenant_id AND v.id = s.voucher_id WHERE b.order_id = ${id} ORDER BY b.created_at`.execute(trx)).rows;
      const match = await orderBills(trx, { orderIds: [id] }); const sees = await this.seesBills(propertyId);
      const who = await this.names(trx, [o.raised_by, o.decided_by, o.sent_by, o.ended_by, ...gr.flatMap((g) => [g.received_by, g.voided_by]), ...bills.flatMap((b) => [b.created_by, b.accepted_by])]);
      const n = (x: string | null) => (x ? who.get(x) ?? null : null);
      const diff = (d: Difference) => (d.kind === 'QTY' ? { kind: d.kind, what: d.what, billed: String(d.billed), agreed: String(d.received), unit: d.unit } : { kind: d.kind, what: d.what, billed: f(d.billedMinor), agreed: d.kind === 'PRICE' ? f(d.agreedMinor) : null, unit: null });
      const me = currentTenant().actorId!;
      // the account each line's last bill went to, so the next one starts there
      const last = (await sql<{ line_id: string; code: string }>`SELECT DISTINCT ON (l.id) l.id AS line_id, bl.account_code AS code FROM purchase_order_line l JOIN purchase_order_line l2 ON l2.tenant_id = l.tenant_id AND ((l.stock_item_id IS NOT NULL AND l2.stock_item_id = l.stock_item_id) OR (l.stock_item_id IS NULL AND l2.stock_item_id IS NULL AND lower(l2.description) = lower(l.description))) JOIN purchase_bill_line bl ON bl.tenant_id = l2.tenant_id AND bl.order_line_id = l2.id JOIN purchase_bill pb ON pb.tenant_id = bl.tenant_id AND pb.bill_id = bl.bill_id WHERE l.order_id = ${id} ORDER BY l.id, pb.created_at DESC`.execute(trx)).rows;
      return { id: o.id, number: orderNo(o.seq), version: o.version, status: o.status, currency: o.currency, total: f(o.total_minor), orderedOn: o.ordered_on, expectedOn: o.expected_on, note: o.note,
        supplier: { id: o.supplier_id, name: o.supplier, phone: o.supplier_phone, email: o.supplier_email, contact: o.supplier_contact },
        raisedBy: n(o.raised_by), raisedAt: o.raised_at, mine: o.raised_by === me, decidedBy: n(o.decided_by), decidedAt: o.decided_at, decisionNote: o.decision_note, withinLimit: !o.decided_by && !['PENDING', 'REJECTED', 'CANCELLED'].includes(o.status),
        sentBy: n(o.sent_by), sentAt: o.sent_at, sentHow: o.sent_how, sentTo: o.sent_to, endedBy: n(o.ended_by), endedAt: o.ended_at, endReason: o.end_reason,
        lines: ls.map((l) => ({ id: l.id, stockItemId: l.stock_item_id, description: l.description, qty: Number(l.qty), unit: l.unit, price: f(l.price_minor), total: f(l.total_minor), received: Number(l.received), billed: sees ? Number(l.billed) : null, account: sees ? last.find((x) => x.line_id === l.id)?.code ?? null : null })),
        receipts: gr.map((g) => ({ id: g.id, number: `${orderNo(o.seq)}/${g.seq}`, on: g.received_on, note: g.note, by: n(g.received_by), voided: !!g.voided_at, voidReason: g.void_reason, voidedBy: n(g.voided_by),
          lines: gl.filter((x) => x.receipt_id === g.id).map((x) => { const l = ls.find((y) => y.id === x.order_line_id)!; return { lineId: l.id, description: l.description, unit: l.unit, qty: Number(x.qty) }; }) })),
        hasBill: match.size > 0, seesBills: sees,
        bills: (sees ? bills : []).map((b) => { const m = match.get(b.id); return { id: b.id, billNo: b.bill_no, billDate: b.bill_date, total: f(b.total), paid: f(b.paid), voucherId: b.voucher_id, voucherStatus: b.reversed ? 'REVERSED' : b.vstatus, state: m?.state ?? null, differences: (m?.differences ?? []).map(diff), recordedBy: n(b.created_by), mine: b.created_by === me, acceptedBy: n(b.accepted_by), acceptNote: b.accept_note }; }) };
    });
  }

  /** Checks the lines and works out what each comes to. A stock line takes the item's own name and must be ordered in a unit its stock can hold. */
  private async work(trx: Trx, propertyId: string, i: z.infer<typeof OrderIn>, cur: string) {
    const s = await trx.selectFrom('supplier').select('status').where('id', '=', i.supplierId).executeTakeFirst(); if (!s) throw err(404, 'NOT_FOUND', 'No such supplier'); if (s.status !== 'ACTIVE') throw err(409, 'SUPPLIER_INACTIVE', 'This supplier is switched off');
    const ids = i.lines.filter((l) => l.stockItemId).map((l) => l.stockItemId!); if (new Set(ids).size !== ids.length) throw err(400, 'PURCHASE_ITEM_TWICE', 'A stock item is on the order twice');
    const items = ids.length ? await trx.selectFrom('stock_item').select(['id', 'name', 'unit', 'active']).where('property_id', '=', propertyId).where('id', 'in', ids).execute() : [];
    const lines = i.lines.map((l, k) => {
      let what = l.description ?? '';
      if (l.stockItemId) {
        const it = items.find((x) => x.id === l.stockItemId); if (!it || !it.active) throw err(400, 'PURCHASE_ITEM_UNKNOWN', `Line ${k + 1}: this item is not in the branch’s stock`);
        if (!(UNITS as readonly string[]).includes(l.unit) || toBase(1, l.unit, it.unit as 'g') === null) throw err(422, 'UNIT_MISMATCH', `${it.name} is counted in ${it.unit}, not ${l.unit}`);
        what = it.name;
      } else if (!what) throw err(400, 'PURCHASE_LINE_NAME', `Line ${k + 1}: say what is ordered`);
      const price = Money.parse(l.price, cur).minor;
      return { stock_item_id: l.stockItemId ?? null, line_no: k + 1, description: what, qty: String(l.qty), unit: l.unit, price_minor: price.toString(), total_minor: String(Math.round(l.qty * Number(price))) };
    });
    const total = lines.reduce((t, l) => t + BigInt(l.total_minor), 0n); if (total <= 0n) throw err(400, 'AMOUNT_INVALID', 'The order must come to more than zero');
    return { lines, total };
  }
  /** Within the amount that needs no second person an order is approved as it is raised; otherwise it waits. */
  private async settle(trx: Trx, id: string, total: bigint) {
    const auto = total <= BigInt((await this.fin.settings(trx)).purchase_limit_minor);
    if (auto) await trx.updateTable('purchase_order').set({ status: 'APPROVED', decided_at: new Date(), decided_by: null, decision_note: null } as never).where('id', '=', id).execute();
    return auto ? 'APPROVED' as const : 'PENDING' as const;
  }
  async create(propertyId: string, userId: string, i: z.infer<typeof OrderIn>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.branch(trx, propertyId); const cur = (await this.fin.settings(trx)).base_currency; const w = await this.work(trx, propertyId, i, cur); const t = currentTenant().tenantId;
      if (i.expectedOn && i.expectedOn < p.today) throw err(400, 'PURCHASE_EXPECTED_PAST', 'The goods cannot be expected before today');
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`purchase:${t}`}))`.execute(trx);
      const seq = Number((await trx.selectFrom('purchase_order').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const o = await trx.insertInto('purchase_order').values({ tenant_id: t, seq, property_id: propertyId, supplier_id: i.supplierId, currency: cur, total_minor: w.total.toString(), ordered_on: p.today, expected_on: i.expectedOn ?? null, note: i.note || null, raised_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('purchase_order_line').values(w.lines.map((l) => ({ ...l, tenant_id: t, order_id: o.id })) as never).execute();
      const status = await this.settle(trx, o.id, w.total);
      await this.audit.record(trx, { action: 'purchase.raise', resourceType: 'purchase_order', resourceId: o.id, propertyId, after: { number: orderNo(seq), supplier: i.supplierId, total: w.total.toString(), status } });
      return { id: o.id, number: orderNo(seq), status };
    });
  }
  /** Changing an order puts it before the approver again, and makes whoever changed it the one who may not approve it. */
  async edit(propertyId: string, id: string, userId: string, i: z.infer<typeof OrderEdit>) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); this.must(o, 'PENDING', 'REJECTED');
      if (o.version !== i.version) throw err(409, 'PURCHASE_CHANGED', 'Someone changed this order meanwhile. Open it again.');
      const p = await this.branch(trx, propertyId); if (i.expectedOn && i.expectedOn < p.today) throw err(400, 'PURCHASE_EXPECTED_PAST', 'The goods cannot be expected before today');
      const w = await this.work(trx, propertyId, i, o.currency); const t = currentTenant().tenantId;
      await trx.deleteFrom('purchase_order_line').where('order_id', '=', id).execute();
      await trx.insertInto('purchase_order_line').values(w.lines.map((l) => ({ ...l, tenant_id: t, order_id: id })) as never).execute();
      await trx.updateTable('purchase_order').set({ supplier_id: i.supplierId, expected_on: i.expectedOn ?? null, note: i.note || null, total_minor: w.total.toString(), status: 'PENDING', version: o.version + 1, raised_by: userId, raised_at: new Date(), decided_by: null, decided_at: null, decision_note: null } as never).where('id', '=', id).execute();
      const status = await this.settle(trx, id, w.total);
      await this.audit.record(trx, { action: 'purchase.change', resourceType: 'purchase_order', resourceId: id, propertyId, before: { total: o.total_minor, supplier: o.supplier_id }, after: { total: w.total.toString(), supplier: i.supplierId, status } });
      return { id, status };
    });
  }
  async decide(propertyId: string, id: string, userId: string, i: z.infer<typeof Decide>) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); this.must(o, 'PENDING');
      if (o.raised_by === userId) throw err(403, 'PURCHASE_SELF_APPROVAL', 'You wrote this order, so someone else has to decide on it');
      if (o.version !== i.version) throw err(409, 'PURCHASE_CHANGED', 'Someone changed this order meanwhile. Open it again.');
      if (!i.approve && !i.note) throw err(400, 'NOTE_REQUIRED', 'Say why the order is sent back');
      const status = i.approve ? 'APPROVED' : 'REJECTED';
      await trx.updateTable('purchase_order').set({ status, decided_by: userId, decided_at: new Date(), decision_note: i.note || null } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: i.approve ? 'purchase.approve' : 'purchase.reject', resourceType: 'purchase_order', resourceId: id, propertyId, after: { total: o.total_minor, note: i.note ?? null } });
      return { status };
    });
  }

  /** By email the system sends it; printed or read out over the phone, the person says so. An order already sent can be sent again. */
  async send(propertyId: string, id: string, userId: string, i: z.infer<typeof SendIn>) {
    const d = await this.get(propertyId, id); this.must(d, 'APPROVED', 'SENT');
    let to: string | null = null;
    if (i.how === 'EMAIL') {
      to = i.to ?? d.supplier.email?.trim().toLowerCase() ?? null; if (!to) throw err(400, 'PURCHASE_NO_EMAIL', 'This supplier has no email address');
      const branch = await this.tdb.tx((trx) => this.branch(trx, propertyId));
      const body = [`Dear ${d.supplier.contact ?? d.supplier.name},`, '', `Please supply the following to ${branch.name}.`, '', `Purchase order: ${d.number}`, `Date: ${d.orderedOn}`, ...(d.expectedOn ? [`Needed by: ${d.expectedOn}`] : []), '',
        ...d.lines.map((l, k) => `${k + 1}. ${l.description}: ${l.qty} ${l.unit} at ${d.currency} ${l.price} = ${d.currency} ${l.total}`), '', `Total: ${d.currency} ${d.total}`, ...(d.note ? ['', d.note] : []), '', `Please quote ${d.number} on your delivery note and your bill.`, '', branch.name].join('\n');
      await this.mail.send(propertyId, userId, { purpose: 'PURCHASE', refId: id, to, subject: `Purchase order ${d.number} from ${branch.name}`.replace(/[\r\n]+/g, ' ').slice(0, 200), text: body });
    }
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id);
      if (o.status === 'APPROVED' || o.status === 'SENT') await trx.updateTable('purchase_order').set({ status: 'SENT', sent_by: userId, sent_at: new Date(), sent_how: i.how, sent_to: to } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'purchase.send', resourceType: 'purchase_order', resourceId: id, propertyId, after: { how: i.how, to } });
      return { status: o.status === 'APPROVED' ? 'SENT' : o.status };
    });
  }

  private async liveReceipts(trx: Trx, id: string) { return Number((await trx.selectFrom('goods_receipt').select((e) => e.fn.countAll().as('n')).where('order_id', '=', id).where('voided_at', 'is', null).executeTakeFirstOrThrow()).n); }
  /** Nothing has arrived: the order is dropped. */
  async cancel(propertyId: string, id: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); this.must(o, 'PENDING', 'REJECTED', 'APPROVED', 'SENT');
      if (await this.liveReceipts(trx, id) || (await orderBills(trx, { orderIds: [id] })).size) throw err(409, 'PURCHASE_HAS_GOODS', 'Goods or a bill are recorded against this order. Close it instead.');
      await trx.updateTable('purchase_order').set({ status: 'CANCELLED', ended_by: userId, ended_at: new Date(), end_reason: reason } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'purchase.cancel', resourceType: 'purchase_order', resourceId: id, propertyId, after: { reason } });
      return { status: 'CANCELLED' };
    });
  }
  /** Part of it arrived and the rest is not coming: nothing more is received, and what came can still be billed. */
  async close(propertyId: string, id: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); this.must(o, 'SENT');
      if (!(await this.liveReceipts(trx, id)) && !(await orderBills(trx, { orderIds: [id] })).size) throw err(409, 'PURCHASE_NOTHING_RECEIVED', 'Nothing has arrived on this order. Cancel it instead.');
      await trx.updateTable('purchase_order').set({ status: 'CLOSED', ended_by: userId, ended_at: new Date(), end_reason: reason } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'purchase.close', resourceType: 'purchase_order', resourceId: id, propertyId, after: { reason } });
      return { status: 'CLOSED' };
    });
  }

  /** Puts a quantity of an order line into the branch's stock (or, negative, takes back a wrong entry). */
  private async stock(trx: Trx, p: { id: string; currency: string }, userId: string, l: { stock_item_id: string; unit: string; price_minor: string }, q: number, cur: string, note: string) {
    const it = await trx.selectFrom('stock_item').select(['id', 'unit']).where('id', '=', l.stock_item_id).where('property_id', '=', p.id).forUpdate().executeTakeFirstOrThrow();
    const f = toBase(1, l.unit, it.unit as 'g')!; const delta = Math.round(q * f * 1000) / 1000;
    const cost = q > 0 && p.currency === cur && Number(l.price_minor) > 0 ? String(Number(l.price_minor) / f) : null;            // the order's price becomes the item's cost, as when it is received by hand
    await trx.insertInto('stock_movement').values({ tenant_id: currentTenant().tenantId, property_id: p.id, item_id: it.id, kind: q > 0 ? 'RECEIVE' : 'ADJUST', qty: String(delta), unit_cost_minor: cost, note, created_by: userId } as never).execute();
    await trx.updateTable('stock_item').set({ on_hand: sql`on_hand + ${delta}`, ...(cost ? { unit_cost_minor: cost } : {}), version: sql`version + 1` } as never).where('id', '=', it.id).execute();
  }
  async receive(propertyId: string, id: string, userId: string, i: z.infer<typeof ReceiveIn>) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); if (o.status === 'APPROVED') throw err(409, 'PURCHASE_NOT_SENT', 'This order has not been sent to the supplier yet'); this.must(o, 'SENT');
      const p = await this.branch(trx, propertyId); const on = i.receivedOn ?? p.today; if (on > p.today) throw err(400, 'PURCHASE_DATE_FUTURE', 'Goods cannot be received after today');
      if (new Set(i.lines.map((l) => l.lineId)).size !== i.lines.length) throw err(400, 'VALIDATION_FAILED', 'A line appears twice');
      const ls = await this.lines(trx, [id]); const over: string[] = [];
      for (const r of i.lines) { const l = ls.find((x) => x.id === r.lineId); if (!l) throw err(404, 'NOT_FOUND', 'One of the lines is not on this order'); if (Number(l.received) + r.qty > Number(l.qty) + 1e-6) over.push(`${l.description}: ${Math.round((Number(l.received) + r.qty) * 1000) / 1000} of ${Number(l.qty)} ${l.unit}`); }
      if (over.length && !i.more) throw err(409, 'PURCHASE_MORE_THAN_ORDERED', `More than was ordered. ${over.join('; ')}`);
      const seq = Number((await trx.selectFrom('goods_receipt').select((e) => e.fn.max('seq').as('m')).where('order_id', '=', id).executeTakeFirst())?.m ?? 0) + 1; const t = currentTenant().tenantId; const no = `${orderNo(o.seq)}/${seq}`;
      const g = await trx.insertInto('goods_receipt').values({ tenant_id: t, order_id: id, seq, received_on: on, note: i.note || null, received_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('goods_receipt_line').values(i.lines.map((l) => ({ tenant_id: t, receipt_id: g.id, order_line_id: l.lineId, qty: String(l.qty) })) as never).execute();
      for (const r of [...i.lines].sort((a, b) => (a.lineId < b.lineId ? -1 : 1))) { const l = ls.find((x) => x.id === r.lineId)!; if (l.stock_item_id) await this.stock(trx, p, userId, { ...l, stock_item_id: l.stock_item_id }, r.qty, o.currency, no); }
      const full = ls.every((l) => Number(l.received) + (i.lines.find((r) => r.lineId === l.id)?.qty ?? 0) >= Number(l.qty) - 1e-6);
      if (full) await trx.updateTable('purchase_order').set({ status: 'RECEIVED' } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'purchase.receive', resourceType: 'purchase_order', resourceId: id, propertyId, after: { number: no, on, lines: i.lines.map((r) => ({ what: ls.find((l) => l.id === r.lineId)!.description, qty: r.qty })), over } });
      return { id: g.id, number: no, status: full ? 'RECEIVED' : 'SENT' };
    });
  }
  async voidReceipt(propertyId: string, id: string, receiptId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); const g = await trx.selectFrom('goods_receipt').selectAll().where('id', '=', receiptId).where('order_id', '=', id).executeTakeFirst(); if (!g) throw err(404, 'NOT_FOUND', 'No such entry');
      if (g.voided_at) throw err(409, 'PURCHASE_RECEIPT_VOID', 'This entry is already voided');
      if ((await orderBills(trx, { orderIds: [id] })).size) throw err(409, 'PURCHASE_BILLED', 'A bill is recorded against this order, so what arrived can no longer change. Cancel or reverse the bill first.');
      const p = await this.branch(trx, propertyId); const ls = await this.lines(trx, [id]); const gl = await trx.selectFrom('goods_receipt_line').selectAll().where('receipt_id', '=', receiptId).orderBy('order_line_id').execute();
      for (const r of gl) { const l = ls.find((x) => x.id === r.order_line_id)!; if (l.stock_item_id) await this.stock(trx, p, userId, { ...l, stock_item_id: l.stock_item_id }, -Number(r.qty), o.currency, `${orderNo(o.seq)}/${g.seq} voided: ${reason}`.slice(0, 200)); }
      await trx.updateTable('goods_receipt').set({ voided_by: userId, voided_at: new Date(), void_reason: reason } as never).where('id', '=', receiptId).execute();
      if (o.status === 'RECEIVED') await trx.updateTable('purchase_order').set({ status: 'SENT' } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'purchase.receipt_void', resourceType: 'purchase_order', resourceId: id, propertyId, after: { number: `${orderNo(o.seq)}/${g.seq}`, reason } });
      return { voided: true };
    });
  }

  /** Records the supplier's bill against the order's lines. In the books it is an ordinary draft bill, submitted and approved like any other. */
  async bill(propertyId: string, id: string, userId: string, i: z.infer<typeof BillIn>) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); this.must(o, 'SENT', 'RECEIVED', 'CLOSED'); const ls = await this.lines(trx, [id]);
      const used = i.lines.flatMap((l) => ('lineId' in l ? [l.lineId] : [])); if (new Set(used).size !== used.length) throw err(400, 'VALIDATION_FAILED', 'A line appears twice');
      const rows = i.lines.map((l) => { const m = Money.parse(l.amount, o.currency).minor; if (m <= 0n) throw err(400, 'AMOUNT_INVALID', 'Each amount must be more than zero');
        if (!('lineId' in l)) return { order_line_id: null, description: l.extra, qty: null, amount: l.amount, amount_minor: m.toString(), account_code: l.account };
        const x = ls.find((y) => y.id === l.lineId); if (!x) throw err(404, 'NOT_FOUND', 'One of the lines is not on this order');
        return { order_line_id: x.id, description: x.description, qty: String(l.qty), amount: l.amount, amount_minor: m.toString(), account_code: l.account }; });
      const b = await this.suppliers.addBill(userId, { supplierId: o.supplier_id, branchId: propertyId, billNo: i.billNo, billDate: i.billDate, ...(i.dueDate ? { dueDate: i.dueDate } : {}), narration: `Purchase order ${orderNo(o.seq)}`, lines: rows.map((r) => ({ account: r.account_code, amount: r.amount, description: r.description })) });
      const t = currentTenant().tenantId;
      await trx.insertInto('purchase_bill').values({ tenant_id: t, bill_id: b.id, order_id: id, created_by: userId } as never).execute();
      await trx.insertInto('purchase_bill_line').values(rows.map(({ amount: _a, ...r }) => ({ ...r, tenant_id: t, bill_id: b.id })) as never).execute();
      const m = (await orderBills(trx, { orderIds: [id] })).get(b.id)!;
      await this.audit.record(trx, { action: 'purchase.bill', resourceType: 'purchase_order', resourceId: id, propertyId, after: { billId: b.id, billNo: i.billNo, state: m.state, differences: m.differences.map((d) => `${d.kind}: ${d.what}`) } });
      return { billId: b.id, voucherId: b.voucherId, state: m.state };
    });
  }
  /** Accepting a difference is the approver's: not for whoever recorded the bill, unless it is within the amount they may approve themselves. */
  async accept(propertyId: string, id: string, billId: string, userId: string, note: string) {
    return this.tdb.tx(async (trx) => {
      const o = await this.lock(trx, propertyId, id); const b = await trx.selectFrom('purchase_bill as b').innerJoin('supplier_bill as s', (j) => j.onRef('s.id', '=', 'b.bill_id').onRef('s.tenant_id', '=', 'b.tenant_id')).select(['b.created_by', 's.total_minor', 's.bill_no']).where('b.bill_id', '=', billId).where('b.order_id', '=', id).executeTakeFirst();
      if (!b) throw err(404, 'NOT_FOUND', 'No such bill on this order');
      const m = (await orderBills(trx, { orderIds: [id] })).get(billId); if (!m || m.state !== 'DIFFERENT') throw err(409, 'PURCHASE_NO_DIFFERENCE', 'There is no difference waiting on this bill');
      if (b.created_by === userId && BigInt(b.total_minor) > BigInt((await this.fin.settings(trx)).self_approve_limit_minor)) throw err(403, 'PURCHASE_SELF_ACCEPT', 'You recorded this bill, so someone else has to accept the difference');
      await trx.updateTable('purchase_bill').set({ accepted_by: userId, accepted_at: new Date(), accept_note: note } as never).where('bill_id', '=', billId).execute();
      await this.audit.record(trx, { action: 'purchase.accept_difference', resourceType: 'purchase_order', resourceId: id, propertyId, after: { order: orderNo(o.seq), billNo: b.bill_no, note, differences: m.differences.map((d) => (d.kind === 'QTY' ? `${d.what}: billed ${d.billed}, received ${d.received}` : d.kind === 'PRICE' ? `${d.what}: billed ${d.billedMinor}, agreed ${d.agreedMinor}` : `${d.what}: ${d.billedMinor} not on the order`)) } });
      return { state: 'ACCEPTED' };
    });
  }
}

const ID = () => new ParseUUIDPipe();
@Controller('v1/properties/:propertyId/purchase-orders')
export class PurchasingController {
  constructor(@Inject(PurchasingService) private readonly svc: PurchasingService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('purchase.view', P) list(@Param('propertyId', ID()) p: string, @Query() q: unknown) { return this.svc.list(p, parse(ListQ, q)); }
  @Get('options') @RequirePermission('purchase.view', P) options(@Param('propertyId', ID()) p: string) { return this.svc.options(p); }
  @Get(':id') @RequirePermission('purchase.view', P) get(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string) { return this.svc.get(p, id); }
  @Post() @RequirePermission('purchase.raise', P) create(@Param('propertyId', ID()) p: string, @Body() b: unknown) { return this.svc.create(p, this.me(), parse(OrderIn, b)); }
  @Put(':id') @RequirePermission('purchase.raise', P) edit(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.edit(p, id, this.me(), parse(OrderEdit, b)); }
  @Post(':id/decide') @RequirePermission('purchase.approve', P) decide(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.decide(p, id, this.me(), parse(Decide, b)); }
  @Post(':id/send') @RequirePermission('purchase.raise', P) send(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.send(p, id, this.me(), parse(SendIn, b)); }
  @Post(':id/cancel') @RequirePermission('purchase.raise', P) cancel(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.cancel(p, id, this.me(), parse(Reason, b).reason); }
  @Post(':id/close') @RequirePermission('purchase.raise', P) close(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.close(p, id, this.me(), parse(Reason, b).reason); }
  @Post(':id/receipts') @RequirePermission('purchase.receive', P) receive(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.receive(p, id, this.me(), parse(ReceiveIn, b)); }
  @Post(':id/receipts/:receiptId/void') @RequirePermission('purchase.receive', P) voidReceipt(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Param('receiptId', ID()) r: string, @Body() b: unknown) { return this.svc.voidReceipt(p, id, r, this.me(), parse(Reason, b).reason); }
  @Post(':id/bills') @RequirePermission('finance.prepare', P) bill(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Body() b: unknown) { return this.svc.bill(p, id, this.me(), parse(BillIn, b)); }
  @Post(':id/bills/:billId/accept') @RequirePermission('finance.approve', P) accept(@Param('propertyId', ID()) p: string, @Param('id', ID()) id: string, @Param('billId', ID()) bill: string, @Body() b: unknown) { return this.svc.accept(p, id, bill, this.me(), parse(Accept, b).note); }
}
