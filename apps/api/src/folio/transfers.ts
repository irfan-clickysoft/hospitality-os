import { BadRequestException, Controller, Get, Inject, Injectable, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { chequeView } from '../companies/cheques.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { fmt } from './folio.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The last four digits or letters of an account number or IBAN, as printed on the bank statement. */
const tail = (v: string | null | undefined) => { const s = (v ?? '').replace(/[^0-9A-Za-z]/g, ''); return s.length >= 4 ? s.slice(-4) : null; };

interface Item {
  id: string; source: 'GUEST' | 'COMPANY'; kind: 'PAYMENT' | 'DEPOSIT' | 'REFUND' | 'RECEIPT'; method: string; amount: { amount: string; currency: string }; minor: bigint; currency: string;
  date: string; createdAt: Date; reference: string | null; counterparty: string | null; senderBank: string | null; note: string | null;
  branch: { id: string; code: string; name: string } | null; guest: string | null; company: string | null; confirmationNo: string | null; reservationId: string | null; folioNo: string | null;
  withheld: { amount: string; currency: string } | null; slipCount: number; enteredBy: string | null; mine: boolean; paidInByMe?: boolean; accountId: string | null;
  /** The hotel account the guest said they paid into when they sent the slip from their booking page; it may differ from the one the desk recorded. */
  guestAccountId: string | null; guestAccount?: { name: string; bankName: string | null; last4: string | null } | null;
  /** A company's cheque or pay order: its bank, where it was paid in and by when its money should be there. `slipCount` is then its pictures. */
  cheque?: ReturnType<typeof chequeView>;
  /** Other bookings whose payment carries the same bank reference: one transfer must not be counted twice. */
  sameRef: string[];
}

/**
 * Every transfer still waiting for someone to match it against the bank statement, put under the hotel's account it was paid into.
 * Finance works one bank at a time: open that bank's statement, tick each line off here, and see how much is still to be checked.
 */
@Injectable()
export class TransfersService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  async pending(userId: string, propertyId?: string) {
    const [scope, companies] = await Promise.all([this.authz.allowedBranches(userId, 'payment.verify'), this.authz.holdsAnywhere(userId, 'ar.verify')]);
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      const branches = scope.all ? sql`` : scope.ids.length ? sql`AND p.property_id IN (${sql.join(scope.ids.map((i) => sql`${i}::uuid`))})` : sql`AND false`;
      const pays = (await sql<{ id: string; property_id: string; code: string; pname: string; kind: 'PAYMENT' | 'DEPOSIT' | 'REFUND'; method: string; amount: string; currency: string; reference: string | null; counterparty: string | null; note: string | null; bd: string; created_at: Date; created_by: string; who: string | null; folio_no: string; reservation_id: string | null; confirmation_no: string | null; guest: string | null; company: string | null; account_id: string | null; slips: number; sender_bank: string | null; guest_account_id: string | null; same_ref: string[] | null }>`
        SELECT p.id, p.property_id, pr.code, pr.name AS pname, p.kind, p.method, p.amount_minor::text AS amount, p.currency, p.reference, p.counterparty, p.note, p.business_date::text AS bd, p.created_at, p.created_by, u.full_name AS who,
          f.folio_no, r.id AS reservation_id, r.confirmation_no, coalesce(g.full_name, fg.full_name) AS guest, c.name AS company, p.payment_account_id AS account_id,
          (SELECT count(*) FROM payment_slip s WHERE s.tenant_id = p.tenant_id AND s.payment_id = p.id)::int AS slips,
          (SELECT s.bank FROM payment_slip s WHERE s.tenant_id = p.tenant_id AND s.payment_id = p.id AND s.bank IS NOT NULL ORDER BY s.submitted_at LIMIT 1) AS sender_bank,
          (SELECT s.payment_account_id FROM payment_slip s WHERE s.tenant_id = p.tenant_id AND s.payment_id = p.id AND s.payment_account_id IS NOT NULL ORDER BY s.submitted_at LIMIT 1) AS guest_account_id,
          (SELECT array_agg(coalesce(r2.confirmation_no, f2.folio_no) ORDER BY q.created_at) FROM payment q JOIN folio f2 ON f2.tenant_id = q.tenant_id AND f2.id = q.folio_id LEFT JOIN reservation r2 ON r2.tenant_id = f2.tenant_id AND r2.id = f2.reservation_id
            WHERE q.tenant_id = p.tenant_id AND q.id <> p.id AND p.kind <> 'REFUND' AND q.kind <> 'REFUND' AND q.status IN ('CAPTURED', 'PENDING_VERIFICATION') AND q.created_at > p.created_at - interval '180 days'
              AND length(regexp_replace(p.reference, '[[:space:]-]', '', 'g')) >= 5 AND upper(regexp_replace(q.reference, '[[:space:]-]', '', 'g')) = upper(regexp_replace(p.reference, '[[:space:]-]', '', 'g'))) AS same_ref
        FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id JOIN property pr ON pr.tenant_id = p.tenant_id AND pr.id = p.property_id
          LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id LEFT JOIN company c ON c.tenant_id = f.tenant_id AND c.id = coalesce(f.company_id, r.company_id)
          LEFT JOIN staff_user u ON u.tenant_id = p.tenant_id AND u.id = p.created_by
        WHERE p.tenant_id = ${t} AND p.status = 'PENDING_VERIFICATION' ${branches} ${propertyId ? sql`AND p.property_id = ${propertyId}::uuid` : sql``}
        ORDER BY p.business_date, p.created_at`.execute(trx)).rows;
      // a company's payment is not booked at a branch: it shows on the company-wide page, never on one branch's cashier screen
      const receipts = companies && !propertyId ? (await sql<{ id: string; method: string; amount: string; withheld: string; currency: string; reference: string; counterparty: string | null; note: string | null; received_on: string; created_at: Date; created_by: string; deposited_by: string | null; who: string | null; company: string; account_id: string | null; status: string; drawn_on: string | null; cheque_date: string | null; deposited_on: string | null; expected_on: string | null; files: number }>`
        SELECT r.status, r.drawn_on, r.cheque_date::text AS cheque_date, r.deposited_on::text AS deposited_on, r.expected_on::text AS expected_on,
          (SELECT count(*) FROM finance_attachment f WHERE f.tenant_id = r.tenant_id AND f.owner_type = 'AR_RECEIPT' AND f.owner_id = r.id AND f.removed_at IS NULL)::int AS files,
          r.id, r.method, r.amount_minor::text AS amount, r.withheld_minor::text AS withheld, r.currency, r.reference, r.counterparty, r.note, r.received_on::text AS received_on, r.created_at, r.created_by, r.deposited_by, u.full_name AS who, c.name AS company, r.payment_account_id AS account_id
        FROM ar_receipt r JOIN company c ON c.tenant_id = r.tenant_id AND c.id = r.company_id LEFT JOIN staff_user u ON u.tenant_id = r.tenant_id AND u.id = r.created_by
        WHERE r.tenant_id = ${t} AND r.status = 'PENDING_VERIFICATION' ORDER BY r.received_on, r.created_at`.execute(trx)).rows : [];

      const today = new Date(this.clock.now()).toISOString().slice(0, 10);
      const items: Item[] = [
        ...pays.map((x): Item => ({ id: x.id, source: 'GUEST', kind: x.kind, method: x.method, amount: fmt(x.amount, x.currency), minor: BigInt(x.amount), currency: x.currency, date: x.bd, createdAt: x.created_at, reference: x.reference, counterparty: x.counterparty, senderBank: x.sender_bank, note: x.note,
          branch: { id: x.property_id, code: x.code, name: x.pname }, guest: x.guest, company: x.company, confirmationNo: x.confirmation_no, reservationId: x.reservation_id, folioNo: x.folio_no, withheld: null, slipCount: x.slips, enteredBy: x.who, mine: x.created_by === userId, accountId: x.account_id, guestAccountId: x.guest_account_id, sameRef: x.same_ref ?? [] })),
        ...receipts.map((x): Item => ({ id: x.id, source: 'COMPANY', kind: 'RECEIPT', method: x.method, amount: fmt(x.amount, x.currency), minor: BigInt(x.amount), currency: x.currency, date: x.deposited_on ?? x.received_on, createdAt: x.created_at, reference: x.reference, counterparty: x.counterparty, senderBank: null, note: x.note,
          branch: null, guest: null, company: x.company, confirmationNo: null, reservationId: null, folioNo: null, withheld: BigInt(x.withheld) > 0n ? fmt(x.withheld, x.currency) : null, slipCount: x.files, enteredBy: x.who, mine: x.created_by === userId, paidInByMe: x.deposited_by === userId, accountId: x.account_id, guestAccountId: null, sameRef: [], cheque: chequeView({ ...x, cleared_on: null, returned: false }, today) })),
      ];
      const ids = [...new Set(items.flatMap((x) => [x.accountId, x.guestAccountId]).filter((x): x is string => !!x))];
      const accounts = new Map((ids.length ? await trx.selectFrom('payment_account').select(['id', 'kind', 'name', 'bank_name', 'account_title', 'last4', 'account_number', 'iban', 'owner_type', 'owner_name']).where('id', 'in', ids).execute() : []).map((a) => [a.id, a]));

      // one list per account (and currency); the oldest first, the order the bank statement shows them in
      const groups = new Map<string, { accountId: string | null; currency: string; inHand: boolean; items: Item[] }>();
      for (const x of items.sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.getTime() - b.createdAt.getTime())) {
        const inHand = x.cheque?.stage === 'IN_HAND';                    // still with the hotel: on no bank statement yet, whatever account was named
        const key = `${inHand ? 'hand' : x.accountId ?? '-'}|${x.currency}`;
        if (!groups.has(key)) groups.set(key, { accountId: inHand ? null : x.accountId, currency: x.currency, inHand, items: [] });
        groups.get(key)!.items.push(x);
      }
      const sums = (list: Item[], currency: string) => {
        const inn = list.filter((x) => x.kind !== 'REFUND'); const out = list.filter((x) => x.kind === 'REFUND');
        return { count: list.length, in: fmt(inn.reduce((a, x) => a + x.minor, 0n), currency), inCount: inn.length, out: fmt(out.reduce((a, x) => a + x.minor, 0n), currency), outCount: out.length };
      };
      const banks = [...groups.values()].map((g) => {
        const a = g.accountId ? accounts.get(g.accountId) : undefined;
        return {
          key: `${g.inHand ? 'hand' : g.accountId ?? 'none'}-${g.currency}`, currency: g.currency, inHand: g.inHand,
          account: a ? { id: a.id, kind: a.kind, name: a.name, bankName: a.bank_name, accountTitle: a.account_title, last4: a.last4 ?? tail(a.account_number) ?? tail(a.iban), ownerType: a.owner_type, ownerName: a.owner_name, flagged: a.owner_type !== 'COMPANY' } : null,
          ...sums(g.items, g.currency),
          items: g.items.map(({ minor: _m, currency: _c, accountId: _a, guestAccountId: gid, ...x }) => {
            // only worth showing when the guest named a different account from the one the desk recorded: then one of them is wrong
            const ga = gid && gid !== g.accountId ? accounts.get(gid) : undefined;
            return { ...x, guestAccount: ga ? { name: ga.name, bankName: ga.bank_name, last4: ga.last4 ?? tail(ga.account_number) ?? tail(ga.iban) } : null };
          }),
        };
      }).sort((a, b) => (a.account ? 0 : 1) - (b.account ? 0 : 1) || (a.account?.bankName ?? a.account?.name ?? '').localeCompare(b.account?.bankName ?? b.account?.name ?? '') || (a.account?.name ?? '').localeCompare(b.account?.name ?? '') || a.currency.localeCompare(b.currency));
      const currencies = [...new Set(items.map((x) => x.currency))].sort();
      return { totals: currencies.map((c) => ({ currency: c, ...sums(items.filter((x) => x.currency === c), c) })), count: items.length, banks, companies };
    });
  }
}

@Controller('v1/bank-transfers')
export class TransfersController {
  constructor(@Inject(TransfersService) private readonly svc: TransfersService) {}

  /** Transfers and other non-cash entries waiting to be checked, bank by bank, at every branch this person may verify for (or one branch with ?propertyId=). */
  @Get('pending') @RequirePermission('payment.verify', { anyScope: true })
  pending(@Query('propertyId') propertyId?: string) {
    if (propertyId !== undefined && !UUID.test(propertyId)) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'propertyId must be a branch id' });
    return this.svc.pending(currentTenant().actorId!, propertyId);
  }
}
