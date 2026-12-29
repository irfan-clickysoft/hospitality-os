import { sql } from 'kysely';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { Trx } from './folio.service.js';

/**
 * A paid-out's entry on the bill and, if it was moved to another window, the entries it became (each move reverses the old one and posts a new one).
 * The cash stands as paid out while one of them is not reversed; once the last is reversed it was taken back as a mistake and is in the drawer again.
 */
export const paidOutChain = sql`(WITH RECURSIVE c AS (SELECT p.id FROM folio_posting p WHERE p.tenant_id = o.tenant_id AND p.id = o.posting_id
  UNION ALL SELECT n.id FROM c JOIN folio_posting n ON n.tenant_id = o.tenant_id AND n.source_type = 'WINDOW_MOVE' AND n.source_ref = c.id::text) SELECT id FROM c)`;
export const paidOutStands = sql`EXISTS (SELECT 1 FROM ${paidOutChain} k WHERE NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = o.tenant_id AND x.reverses_posting_id = k.id))`;

export interface Tender { method: string; kind: string; n: number; total: string }
/** One foreign currency in a drawer (D6): cash taken from guests and bought at the exchange, and what should be there. */
export interface ForeignInDrawer { currency: string; payments: number; exchanges: number; taken: bigint; bought: bigint; expected: bigint }

/**
 * Everything that moved in a cashier's drawer, by tender. The branch's own currency and each foreign currency are kept apart: foreign cash a guest
 * paid with is in the drawer in that currency, the change given back for it and the money paid out at the exchange come out of the branch's own.
 */
export async function drawerFigures(trx: Trx, sessionId: string, openingFloat: string) {
  const t = currentTenant().tenantId;
  const rows = await sql<Tender>`SELECT method, kind, count(*)::int AS n, sum(amount_minor)::text AS total FROM payment
    WHERE tenant_id = ${t} AND cashier_session_id = ${sessionId} AND status = 'CAPTURED' AND tendered_currency IS NULL GROUP BY method, kind ORDER BY method, kind`.execute(trx);
  const drops = (await trx.selectFrom('cash_drop').select('amount_minor').where('cashier_session_id', '=', sessionId).execute()).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
  // security deposits are not payments, but cash taken or handed back for them is in the drawer all the same
  const hold = await sql<Tender>`SELECT method, 'DEPOSIT_HELD' AS kind, count(*)::int AS n, sum(amount_minor)::text AS total FROM security_deposit WHERE tenant_id = ${t} AND cashier_session_id = ${sessionId} GROUP BY method
    UNION ALL SELECT method, 'DEPOSIT_RETURNED', count(*)::int, sum(amount_minor)::text FROM security_deposit_event WHERE tenant_id = ${t} AND cashier_session_id = ${sessionId} AND kind = 'REFUND' GROUP BY method
    UNION ALL SELECT 'CASH', 'PAID_OUT', count(*)::int, sum(o.amount_minor)::text FROM paid_out o WHERE o.tenant_id = ${t} AND o.cashier_session_id = ${sessionId} AND ${paidOutStands} HAVING count(*) > 0`.execute(trx);   // cash paid out for guests (15.21), less any taken back as a mistake
  rows.rows.push(...hold.rows);
  // foreign cash (D6): what guests handed over, and the change given back in the branch's own currency
  const fp = await sql<{ currency: string; n: number; taken: string; change: string; value: string }>`SELECT tendered_currency AS currency, count(*)::int AS n, sum(tendered_minor)::text AS taken,
      sum(change_minor)::text AS change, sum(amount_minor)::text AS value FROM payment
    WHERE tenant_id = ${t} AND cashier_session_id = ${sessionId} AND status = 'CAPTURED' AND tendered_currency IS NOT NULL GROUP BY tendered_currency`.execute(trx);
  const ex = await sql<{ currency: string; n: number; bought: string; paid: string }>`SELECT e.currency, count(*)::int AS n, sum(e.foreign_minor)::text AS bought, sum(e.base_minor)::text AS paid FROM currency_exchange e
    WHERE e.tenant_id = ${t} AND e.cashier_session_id = ${sessionId} AND NOT EXISTS (SELECT 1 FROM currency_exchange_cancel c WHERE c.tenant_id = e.tenant_id AND c.exchange_id = e.id) GROUP BY e.currency`.execute(trx);
  let foreignValue = 0n, foreignN = 0;
  for (const r of fp.rows) { foreignValue += BigInt(r.value); foreignN += r.n; }
  if (foreignN) rows.rows.push({ method: 'CASH', kind: 'FOREIGN', n: foreignN, total: foreignValue.toString() });   // at the branch's own value, so the takings by tender still add up
  const change = fp.rows.reduce((a, r) => a + BigInt(r.change), 0n);
  const exchanged = ex.rows.reduce((a, r) => a + BigInt(r.paid), 0n);
  let cashIn = 0n, cashOut = 0n;
  for (const r of rows.rows) if (r.method === 'CASH' && r.kind !== 'FOREIGN') { if (r.kind === 'REFUND' || r.kind === 'DEPOSIT_RETURNED' || r.kind === 'PAID_OUT') cashOut += BigInt(r.total); else cashIn += BigInt(r.total); }
  const expected = BigInt(openingFloat) + cashIn - cashOut - drops - change - exchanged;
  const byCur = new Map<string, ForeignInDrawer>();
  const cur = (c: string) => { let x = byCur.get(c); if (!x) { x = { currency: c, payments: 0, exchanges: 0, taken: 0n, bought: 0n, expected: 0n }; byCur.set(c, x); } return x; };
  for (const r of fp.rows) { const x = cur(r.currency); x.payments = r.n; x.taken = BigInt(r.taken); }
  for (const r of ex.rows) { const x = cur(r.currency); x.exchanges = r.n; x.bought = BigInt(r.bought); }
  for (const x of byCur.values()) x.expected = x.taken + x.bought;
  return { tenders: rows.rows, cashIn, cashOut, drops, change, exchanged, expected, foreign: [...byCur.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    dropCount: (await trx.selectFrom('cash_drop').select('id').where('cashier_session_id', '=', sessionId).execute()).length };
}
export type DrawerFigures = Awaited<ReturnType<typeof drawerFigures>>;
