import { sql } from 'kysely';
import type { TenantDb } from '../db/tenant-db.js';

type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];

/** How one supplier bill compares with its purchase order. Quantities are in the order line's unit, amounts in paisa. */
export type Difference =
  | { kind: 'QTY'; lineId: string; what: string; billed: number; received: number; unit: string }      // billed, with the bills before it, for more than was received
  | { kind: 'PRICE'; lineId: string; what: string; billedMinor: bigint; agreedMinor: bigint }           // not the price the order was approved at
  | { kind: 'EXTRA'; lineId: null; what: string; billedMinor: bigint };                                 // a charge the order does not have
export interface MatchLine { id: string; what: string; unit: string; priceMinor: number; received: number }
export interface MatchBill { billId: string; accepted: boolean; lines: Array<{ orderLineId: string | null; what: string; qty: number | null; amountMinor: bigint }> }
export type MatchState = 'MATCHED' | 'DIFFERENT' | 'ACCEPTED';

/** Bills in the order they were recorded. A bill dearer or cheaper than agreed by less than `roundingMinor` (one rupee) on a line is only rounding. */
export function compare(lines: MatchLine[], bills: MatchBill[], roundingMinor = 100): Map<string, { state: MatchState; differences: Difference[] }> {
  const billed = new Map<string, number>(); const out = new Map<string, { state: MatchState; differences: Difference[] }>();
  for (const b of bills) {
    const differences: Difference[] = [];
    for (const l of b.lines) {
      const o = l.orderLineId ? lines.find((x) => x.id === l.orderLineId) : undefined;
      if (!o || l.qty === null) { differences.push({ kind: 'EXTRA', lineId: null, what: l.what, billedMinor: l.amountMinor }); continue; }
      const upTo = (billed.get(o.id) ?? 0) + l.qty; billed.set(o.id, upTo);
      if (upTo > o.received + 1e-6) differences.push({ kind: 'QTY', lineId: o.id, what: o.what, billed: Math.round(upTo * 1000) / 1000, received: o.received, unit: o.unit });
      const agreed = BigInt(Math.round(l.qty * o.priceMinor)); const gap = Number(l.amountMinor - agreed);
      if (Math.abs(gap) >= roundingMinor) differences.push({ kind: 'PRICE', lineId: o.id, what: o.what, billedMinor: l.amountMinor, agreedMinor: agreed });
    }
    out.set(b.billId, { state: !differences.length ? 'MATCHED' : b.accepted ? 'ACCEPTED' : 'DIFFERENT', differences });
  }
  return out;
}

export interface OrderBill { billId: string; orderId: string; orderNo: string; propertyId: string; state: MatchState; differences: Difference[] }
export const orderNo = (seq: number) => `PO-${String(seq).padStart(4, '0')}`;

/** The live bills of the purchase orders asked for (or of the orders behind the bills asked for; `open`: of every order with an unpaid bill whose difference, if any, nobody has accepted), each compared as things stand now: goods that arrive after the bill settle a quantity difference by themselves. A cancelled or reversed bill no longer counts. */
export async function orderBills(trx: Trx, q: { orderIds?: string[]; billIds?: string[]; open?: boolean }): Promise<Map<string, OrderBill>> {
  const out = new Map<string, OrderBill>();
  if (!q.open && !q.orderIds?.length && !q.billIds?.length) return out;
  const which = q.open ? sql`AND o.id IN (SELECT pb.order_id FROM purchase_bill pb JOIN supplier_bill sb ON sb.tenant_id = pb.tenant_id AND sb.id = pb.bill_id WHERE pb.accepted_at IS NULL AND NOT sb.reversed AND sb.paid_minor < sb.total_minor)` : q.orderIds ? sql`AND o.id IN (${sql.join(q.orderIds.map((i) => sql`${i}::uuid`))})` : sql`AND o.id IN (SELECT order_id FROM purchase_bill WHERE bill_id IN (${sql.join(q.billIds!.map((i) => sql`${i}::uuid`))}))`;
  const rows = (await sql<{ order_id: string; seq: number; property_id: string; bill_id: string; accepted: boolean; line_id: string | null; what: string; qty: string | null; amount: string }>`
    SELECT o.id AS order_id, o.seq, o.property_id, b.bill_id, b.accepted_at IS NOT NULL AS accepted, l.order_line_id AS line_id, l.description AS what, l.qty::text, l.amount_minor::text AS amount
    FROM purchase_bill b JOIN purchase_order o ON o.tenant_id = b.tenant_id AND o.id = b.order_id JOIN supplier_bill s ON s.tenant_id = b.tenant_id AND s.id = b.bill_id JOIN voucher v ON v.tenant_id = s.tenant_id AND v.id = s.voucher_id
      JOIN purchase_bill_line l ON l.tenant_id = b.tenant_id AND l.bill_id = b.bill_id
    WHERE NOT s.reversed AND v.status <> 'CANCELLED' ${which} ORDER BY b.created_at, b.bill_id`.execute(trx)).rows;
  if (!rows.length) return out;
  const orders = [...new Set(rows.map((r) => r.order_id))];
  const lines = (await sql<{ id: string; order_id: string; what: string; unit: string; price: string; received: string }>`
    SELECT l.id, l.order_id, l.description AS what, l.unit, l.price_minor::text AS price,
      coalesce((SELECT sum(g.qty) FROM goods_receipt_line g JOIN goods_receipt r ON r.tenant_id = g.tenant_id AND r.id = g.receipt_id WHERE g.tenant_id = l.tenant_id AND g.order_line_id = l.id AND r.voided_at IS NULL), 0)::text AS received
    FROM purchase_order_line l WHERE l.order_id IN (${sql.join(orders.map((i) => sql`${i}::uuid`))})`.execute(trx)).rows;
  for (const id of orders) {
    const mine = rows.filter((r) => r.order_id === id); const bills = new Map<string, MatchBill>();
    for (const r of mine) { const b = bills.get(r.bill_id) ?? { billId: r.bill_id, accepted: r.accepted, lines: [] }; b.lines.push({ orderLineId: r.line_id, what: r.what, qty: r.qty === null ? null : Number(r.qty), amountMinor: BigInt(r.amount) }); bills.set(r.bill_id, b); }
    const res = compare(lines.filter((l) => l.order_id === id).map((l) => ({ id: l.id, what: l.what, unit: l.unit, priceMinor: Number(l.price), received: Number(l.received) })), [...bills.values()]);
    for (const [billId, m] of res) out.set(billId, { billId, orderId: id, orderNo: orderNo(mine[0]!.seq), propertyId: mine[0]!.property_id, ...m });
  }
  return out;
}
