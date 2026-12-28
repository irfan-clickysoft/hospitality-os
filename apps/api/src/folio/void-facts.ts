import { sql } from 'kysely';
import { Money } from '@hos/domain-types';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { Trx } from './folio.service.js';

/**
 * Why a payment cannot be cancelled: it was never received (or already cancelled), the guest paid it through a payment gateway, part of it was refunded,
 * finance approved a refund from it that may already be on its way, the bank has already paid it into the hotel's bank account (a card settlement),
 * its cash belongs to a day that is closed, it was counted in the asker's own drawer, or the money went to another branch with the booking.
 */
export type VoidBlock = 'NOT_VOIDABLE' | 'MOVED' | 'PAID_ONLINE' | 'HAS_REFUNDS' | 'REFUND_APPROVED' | 'SETTLED' | 'USE_REFUND' | 'OWN_DRAWER';

/**
 * Whether payment `p` was on its bill when a branch move took the bill's money to the other branch (a BRANCH_TRANSFER_OUT after it, not taken back).
 * That money is the guest's credit at the other branch now: cancelling or refunding the payment here as well would give it back twice.
 */
const movedAway = (p: string) => sql<boolean>`EXISTS (SELECT 1 FROM folio_posting m JOIN folio_posting pp ON pp.tenant_id = m.tenant_id AND pp.folio_id = m.folio_id
    AND pp.payment_id = ${sql.ref(p)}.id AND pp.posting_type IN ('PAYMENT','DEPOSIT_RECEIVED')
  WHERE m.tenant_id = ${sql.ref(p)}.tenant_id AND m.folio_id = ${sql.ref(p)}.folio_id AND m.txn_code = 'BRANCH_TRANSFER_OUT' AND m.posting_type = 'ADJUSTMENT' AND m.seq > pp.seq
    AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = m.tenant_id AND x.reverses_posting_id = m.id))`;
/** Where the money of a payment moved with its booking went: the branch's name, or null when it did not move. */
export async function movedTo(trx: Trx, paymentId: string): Promise<string | null> {
  const r = await sql<{ name: string }>`SELECT coalesce(b.name, 'another branch') AS name FROM payment p
      JOIN folio_posting m ON m.tenant_id = p.tenant_id AND m.folio_id = p.folio_id AND m.txn_code = 'BRANCH_TRANSFER_OUT' AND m.posting_type = 'ADJUSTMENT'
      LEFT JOIN property b ON b.tenant_id = m.tenant_id AND b.id::text = m.source_ref
    WHERE p.tenant_id = ${currentTenant().tenantId} AND p.id = ${paymentId} AND ${movedAway('p')} ORDER BY m.seq DESC LIMIT 1`.execute(trx);
  return r.rows[0]?.name ?? null;
}
type Amount = { amount: string; currency: string };

/** What cancelling a payment would do now, for whoever decides it. */
export interface VoidFacts {
  can: boolean; why: VoidBlock | null;
  /** the card settlement that paid it into the bank (CS-0001), when that is why */ settledIn: string | null;
  /** the bill is closed: cancelling opens it again */ reopensBill: boolean;
  /** what the bill comes to once the payment is off it */ balanceAfter: Amount;
  /** the closed drawer this cash was counted in: counted less expected, as it stands and once this payment is taken out of what was expected */
  drawer: { register: string; cashier: string; closedAt: string; reviewed: boolean; counted: Amount; difference: Amount; differenceAfter: Amount } | null;
}

const fmt = (m: bigint | string, cur: string): Amount => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

/**
 * The rules for cancelling a payment, in one place for the check, the void itself and finance's list.
 * Cash can be cancelled while its business day is open: a drawer has to be closed before the night run, so a closed drawer must not stand in the way,
 * but once the day is closed its cash figures are final and the money can only go back as a refund.
 * A card payment the bank has already paid into the hotel's bank account (it is in a card settlement) is with the hotel's bank, not on the machine: it goes back as a refund, unless finance undoes the settlement first.
 * A deposit that a gateway confirmed is never a slip of the desk's: the guest's money is with the gateway, so it can only go back as a refund. Cancelling it would take it off the bill and leave nobody looking for it.
 * `decider`: who would cancel it. Cash in a closed drawer is never cancelled by its own cashier, nor by whoever counted it for them: they could otherwise keep the money and leave a drawer that still matches.
 * Leave it out where nobody is deciding yet (the cashier asking finance).
 */
export async function loadVoidFacts(trx: Trx, paymentIds: string[], decider: string | null): Promise<Map<string, VoidFacts>> {
  const out = new Map<string, VoidFacts>();
  if (!paymentIds.length) return out;
  const r = await sql<{ id: string; kind: string; status: string; method: string; amount: string; currency: string; bd: string; today: string; folio_status: string; balance: string; moved: boolean; refunded: boolean; online: boolean; refund_approved: boolean; settled: number | null;
    drawer: string | null; cashier_id: string | null; closed_by: string | null; register_name: string | null; cashier: string | null; closed_at: Date | null; counted: string | null; variance: string | null }>`
    SELECT p.id, p.kind, p.status, p.method, p.amount_minor::text AS amount, p.currency, p.business_date::text AS bd, pr.business_date::text AS today, f.status AS folio_status, f.balance_minor::text AS balance,
      ${movedAway('p')} AS moved,
      EXISTS (SELECT 1 FROM payment x WHERE x.tenant_id = p.tenant_id AND x.refund_of_payment_id = p.id AND x.status IN ('CAPTURED','PENDING_VERIFICATION')) AS refunded,
      EXISTS (SELECT 1 FROM online_payment_request o WHERE o.tenant_id = p.tenant_id AND o.payment_id = p.id) AS online,
      -- an approved bank or wallet refund may already have been sent: finance records it as sent or turns it down before the payment can go (one only asked for is answered by the cancellation)
      EXISTS (SELECT 1 FROM refund_request q WHERE q.tenant_id = p.tenant_id AND q.payment_id = p.id AND q.kind = 'REFUND' AND q.status = 'APPROVED') AS refund_approved,
      (SELECT s.seq FROM card_settlement_item i JOIN card_settlement s ON s.tenant_id = i.tenant_id AND s.id = i.settlement_id WHERE i.tenant_id = p.tenant_id AND i.source = 'PAYMENT' AND i.source_id = p.id AND i.live) AS settled,
      s.status AS drawer, s.user_id AS cashier_id, s.closed_by, s.register_name, u.full_name AS cashier, s.closed_at, s.counted_minor::text AS counted, s.variance_minor::text AS variance
    FROM payment p JOIN property pr ON pr.tenant_id = p.tenant_id AND pr.id = p.property_id JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
      LEFT JOIN cashier_session s ON s.tenant_id = p.tenant_id AND s.id = p.cashier_session_id LEFT JOIN staff_user u ON u.tenant_id = s.tenant_id AND u.id = s.user_id
    WHERE p.tenant_id = ${currentTenant().tenantId} AND p.id = ANY(${paymentIds}::uuid[])`.execute(trx);
  for (const x of r.rows) {
    const cash = x.method === 'CASH'; const amount = BigInt(x.amount);
    const why: VoidBlock | null = x.status !== 'CAPTURED' || x.kind === 'REFUND' ? 'NOT_VOIDABLE' : x.moved ? 'MOVED' : x.online ? 'PAID_ONLINE' : x.refunded ? 'HAS_REFUNDS' : x.refund_approved ? 'REFUND_APPROVED' : x.settled !== null ? 'SETTLED' : cash && (!x.drawer || (x.drawer !== 'OPEN' && x.bd !== x.today)) ? 'USE_REFUND'
      : cash && x.drawer !== 'OPEN' && decider !== null && (x.cashier_id === decider || x.closed_by === decider) ? 'OWN_DRAWER' : null;
    out.set(x.id, {
      can: why === null, why, settledIn: why === 'SETTLED' ? `CS-${String(x.settled).padStart(4, '0')}` : null, reopensBill: why === null && x.folio_status === 'CLOSED', balanceAfter: fmt(BigInt(x.balance) + (why === null ? amount : 0n), x.currency),
      drawer: why === null && cash && x.drawer !== 'OPEN' ? { register: x.register_name!, cashier: x.cashier ?? '', closedAt: x.closed_at!.toISOString(), reviewed: x.drawer === 'REVIEWED',
        counted: fmt(x.counted ?? '0', x.currency), difference: fmt(x.variance ?? '0', x.currency), differenceAfter: fmt(BigInt(x.variance ?? '0') + amount, x.currency) } : null,
    });
  }
  return out;
}
