import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BookPostingService } from './book-posting.js';
import { branchesOf, place, placeJoin } from './cash-place.js';
import { FinanceScope, type Scope } from './scope.js';

const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01');
const amount = z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 15000');
const signed = z.string().trim().regex(/^-?\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 250000, or -5000 for an overdrawn account');
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const opt = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));

/** Which book: a bank account, a branch's cash, head office's cash (the Cash Book with no branch), or the cash of a cash account (kept with a person). In a bank or cash account the branch says which branch the money was for. */
const where = { accountId: uuid.optional(), branchId: uuid.optional(), headOffice: z.literal(true).optional(), cashAccountId: uuid.optional() };
const EntryIn = z.object({
  book: z.enum(['BANK', 'CASH']), ...where,
  kind: z.enum(['EXPENSE', 'RECEIPT']), date, amount, party: text(2, 120), category: opt(60), purpose: text(3, 300), reference: opt(80), ledgerAccountId: uuid.optional(),
}).strict();
const AccountIn = z.object({ accountId: uuid }).strict();
const Side = z.object({ book: z.enum(['BANK', 'CASH']), ...where }).strict();
const TransferIn = z.object({ from: Side, to: Side, date, amount, purpose: text(3, 300), reference: opt(80) }).strict();
const VoidIn = z.object({ reason: text(3, 300) }).strict();
const OpeningIn = z.object({ book: z.enum(['BANK', 'CASH']), ...where, asOf: date, amount: signed }).strict();
const BankQ = z.object({ accountId: uuid, from: date, to: date, branchId: uuid.optional() });
const CashQ = z.object({ branchId: uuid.optional(), headOffice: z.enum(['true']).optional(), cashAccountId: uuid.optional(), from: date, to: date });

type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];
type Book = 'BANK' | 'CASH';
/** One row of money moving, whatever recorded it. */
interface Move {
  src: 'PAYMENT' | 'COMPANY' | 'DEPOSIT' | 'DEPOSIT_REFUND' | 'OTA' | 'HANDOVER' | 'HANDOVER_IN' | 'PETTY_ISSUE' | 'ENTRY' | 'SETTLEMENT'; id: string; d: string; at: Date; branch_id: string | null; branch: string | null;
  party: string | null; what: string; doc: string | null; no: string | null; reference: string | null; method: string | null; inn: string; out: string;
  category: string | null; purpose: string | null; transfer_id: string | null; voided_at: Date | null; void_reason: string | null; files: number; by: string | null; seq: number | null;
}
export const PREFIX: Record<string, string> = { BANK: 'BB', CASH: 'CB', PETTY: 'PC' };
export const number = (book: string, seq: number) => `${PREFIX[book]}-${String(seq).padStart(4, '0')}`;
export const last4 = sql<string | null>`coalesce(a.last4, right(a.account_number, 4), right(a.iban, 4))`;
/** How the other book of a move calls a cash book. */
const cashLabel = (e: { cash_account: string | null; branch: string | null }) => `Cash · ${e.cash_account ?? e.branch ?? 'Head office'}`;
/** How staff recognise an account: the bank and its last four digits. */
export const accountLabel = (a: { name: string | null; bank_name: string | null; last4: string | null }) => `${a.bank_name ?? a.name ?? ''}${a.last4 ? ` ••••${a.last4}` : ''}`;

/**
 * The Bank Book (one hotel account) and the Cash Book (one branch's cash), the way the hotel keeps them in Excel: the opening balance,
 * every receipt with the guest or company and the branch, every payment, and the balance after each line.
 * Receipts come from what the desk already records once it is real money: guest payments after they are verified, company receipts,
 * security deposits and their refunds, OTA payouts and, for cash, what is handed to head office. Expenses, other receipts and moves
 * between bank and cash are entered here, each with its bills. Nothing is changed afterwards: a wrong entry is voided with a reason.
 * Head office keeps a Cash Book too (no branch): the cash the branches hand over comes in, and it goes out to the bank, on expenses or
 * as petty cash. Only company-wide roles see it. A cash account (cash a branch hands to somebody else, who keeps it) has a Cash Book of its
 * own in the same way; a branch role sees it when it covers every branch that hands its cash over there.
 */
@Injectable()
export class BooksService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceScope) private readonly scope: FinanceScope, @Inject(CLOCK) private readonly clock: ClockLike, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  // ───────────── what there is to keep a book of ─────────────
  async setup() {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      const props = await trx.selectFrom('property').select(['id', 'code', 'name', 'currency', 'business_date']).where('status', '!=', 'ARCHIVED').orderBy('name').execute();
      const branches = props.filter((p) => this.scope.allows(sc, p.id));
      const accts = await trx.selectFrom('payment_account as a').select(['a.id', 'a.kind', 'a.name', 'a.bank_name', 'a.account_title', 'a.currency', 'a.status', 'a.owner_type', 'a.owner_name', last4.as('last4')]).orderBy('a.name').execute();
      const links = await trx.selectFrom('payment_account_branch').select(['payment_account_id', 'property_id']).execute();
      const own = await trx.selectFrom('payment_account').select(['id', 'property_id']).execute();
      const where = (id: string) => { const l = links.filter((x) => x.payment_account_id === id).map((x) => x.property_id); const p = own.find((x) => x.id === id)?.property_id; return l.length ? l : p ? [p] : props.map((x) => x.id); };
      const used = new Set((await trx.selectFrom('book_entry').select('payment_account_id').distinct().where('book', '=', 'BANK').execute()).map((x) => x.payment_account_id));
      const opens = await trx.selectFrom('book_opening').selectAll().execute();
      const op = (o: (typeof opens)[number] | undefined) => (o ? { asOf: o.as_of, amount: fmt(o.amount_minor, o.currency) } : null);
      const banks = accts.filter((a) => (a.status === 'ACTIVE' || used.has(a.id)) && (sc.all || where(a.id).some((b) => this.scope.allows(sc, b))))
        .map((a) => ({ id: a.id, kind: a.kind, name: a.name, label: accountLabel(a), bankName: a.bank_name, title: a.account_title, last4: a.last4, currency: a.currency, closed: a.status !== 'ACTIVE', personal: a.owner_type !== 'COMPANY' ? a.owner_name : null, branches: where(a.id), opening: op(opens.find((o) => o.book === 'BANK' && o.payment_account_id === a.id)) }));
      const cats = (await trx.selectFrom('book_entry').select('category').distinct().where('category', 'is not', null).where('voided_at', 'is', null).execute()).map((x) => x.category!).sort((a, b) => a.localeCompare(b));
      const ho = opens.find((o) => o.book === 'CASH' && o.property_id === null && !o.cash_account_id);
      const kept = await trx.selectFrom('cash_account').select(['id', 'name', 'keeper_name', 'keeper_title', 'currency', 'status']).orderBy('name').execute();
      const from = await trx.selectFrom('cash_account_branch').select(['cash_account_id', 'property_id']).execute();
      const handers = (id: string) => from.filter((x) => x.cash_account_id === id).map((x) => x.property_id);
      return {
        banks, categories: cats, companyWide: sc.all, ledger: await this.posting.ledger(trx),
        cashAccounts: kept.filter((a) => this.covers(sc, handers(a.id))).map((a) => ({ id: a.id, name: a.name, keeper: a.keeper_name, title: a.keeper_title, currency: a.currency.trim(), closed: a.status !== 'ACTIVE', branches: handers(a.id), opening: op(opens.find((o) => o.cash_account_id === a.id)) })),
        headOffice: sc.all ? { currency: await this.hoCurrency(trx), opening: op(ho) } : null,
        branches: branches.map((p) => ({ id: p.id, code: p.code, name: p.name, currency: p.currency, businessDate: p.business_date, opening: op(opens.find((o) => o.book === 'CASH' && o.property_id === p.id)) })),
      };
    });
  }

  /** A cash account's book belongs to the branches that hand their cash over there, together: a branch role has it when it covers them all. */
  private covers(sc: Scope, branches: string[]) { return sc.all || (branches.length > 0 && branches.every((b) => this.scope.allows(sc, b))); }
  /** Refuses unless the person may do this with the cash account's book. Returns the branch its money belongs to, when it is one branch's. */
  async assertCashAccount(trx: Trx, permission: string, id: string): Promise<string | null> {
    const of = await branchesOf(trx, id);
    if (!this.covers(await this.scope.of(permission), of)) throw err(403, 'BRANCH_NOT_ALLOWED', 'You do not have this permission for every branch that hands its cash over to that cash account.');
    return of.length === 1 ? of[0]! : null;
  }

  // ───────────── the books ─────────────
  async bank(q: z.infer<typeof BankQ>) {
    if (q.to < q.from) throw err(400, 'VALIDATION_FAILED', 'The end date is before the start date');
    const sc = await this.scope.of('books.view');
    if (q.branchId && !this.scope.allows(sc, q.branchId)) throw err(403, 'BRANCH_NOT_ALLOWED', 'You do not have this permission for that branch.');
    return this.tdb.tx(async (trx) => {
      const a = await trx.selectFrom('payment_account as a').select(['a.id', 'a.name', 'a.bank_name', 'a.account_title', 'a.currency', 'a.kind', last4.as('last4')]).where('a.id', '=', q.accountId).executeTakeFirst();
      if (!a) throw err(404, 'NOT_FOUND', 'No such account');
      const o = await trx.selectFrom('book_opening').selectAll().where('book', '=', 'BANK').where('payment_account_id', '=', a.id).executeTakeFirst();
      // an account used only by the person's own branches is theirs to see whole; in an account other branches share they see their own
      // lines, and a branch's share has no balance of its own: only the full book does
      const linked = (await trx.selectFrom('payment_account_branch').select('property_id').where('payment_account_id', '=', a.id).execute()).map((x) => x.property_id);
      const own = (await trx.selectFrom('payment_account').select('property_id').where('id', '=', a.id).executeTakeFirst())?.property_id;
      const usedBy = linked.length ? linked : own ? [own] : null;                                   // none named: every branch may use it
      const mine = sc.all || (usedBy !== null && usedBy.every((b) => this.scope.allows(sc, b)));
      const partial = !!q.branchId || !mine;
      const branches = q.branchId ? [q.branchId] : mine ? null : (sc as { ids: string[] }).ids;
      const moves = this.bankMoves(a.id, a.currency);
      const book = await this.assemble(trx, 'BANK', moves, a.currency, q.from, q.to, o ? { asOf: o.as_of, minor: BigInt(o.amount_minor) } : null, branches, partial);
      const pend = (await sql<{ n: number; s: string }>`SELECT count(*)::int AS n, coalesce(sum(amount_minor),0)::text AS s FROM (
          SELECT p.amount_minor FROM payment p WHERE p.payment_account_id = ${a.id} AND p.status = 'PENDING_VERIFICATION' AND p.kind <> 'REFUND' AND p.currency = ${a.currency} ${branches ? sql`AND p.property_id IN (${sql.join(branches.map((b) => sql`${b}::uuid`))})` : sql``}
          UNION ALL SELECT r.amount_minor FROM ar_receipt r WHERE r.payment_account_id = ${a.id} AND r.status = 'PENDING_VERIFICATION' AND r.method NOT IN ('CHEQUE', 'PAY_ORDER') AND r.currency = ${a.currency} ${branches ? sql`AND false` : sql``}) x`.execute(trx)).rows[0]!;
      // cheques paid in and not in the account yet: money to come, never part of the balance
      const chq = branches ? { n: 0, s: '0', by: null } : (await sql<{ n: number; s: string; by: string | null }>`SELECT count(*)::int AS n, coalesce(sum(amount_minor), 0)::text AS s, max(expected_on)::text AS by FROM ar_receipt
          WHERE payment_account_id = ${a.id} AND status = 'PENDING_VERIFICATION' AND method IN ('CHEQUE', 'PAY_ORDER') AND deposited_on IS NOT NULL AND currency = ${a.currency}`.execute(trx)).rows[0]!;
      return { book: 'BANK' as const, account: { id: a.id, kind: a.kind, label: accountLabel(a), name: a.name, title: a.account_title }, branchId: q.branchId ?? null, ...book, pending: pend.n ? { count: pend.n, amount: fmt(pend.s, a.currency) } : null, clearing: chq.n ? { count: chq.n, amount: fmt(chq.s, a.currency), by: chq.by } : null };
    });
  }

  async cash(q: z.infer<typeof CashQ>) {
    if (q.to < q.from) throw err(400, 'VALIDATION_FAILED', 'The end date is before the start date');
    if ([q.branchId, q.headOffice, q.cashAccountId].filter(Boolean).length !== 1) throw err(400, 'VALIDATION_FAILED', 'Choose the branch, head office or a cash account');
    if (q.cashAccountId) return this.tdb.tx(async (trx) => {
      await this.assertCashAccount(trx, 'books.view', q.cashAccountId!);
      const a = await trx.selectFrom('cash_account').select(['id', 'name', 'keeper_name', 'currency']).where('id', '=', q.cashAccountId!).executeTakeFirst(); if (!a) throw err(404, 'NOT_FOUND', 'No such cash account');
      const o = await trx.selectFrom('book_opening').selectAll().where('cash_account_id', '=', a.id).executeTakeFirst(); const cur = a.currency.trim();
      const book = await this.assemble(trx, 'CASH', this.accountMoves(a.id, cur), cur, q.from, q.to, o ? { asOf: o.as_of, minor: BigInt(o.amount_minor) } : null, null, false);
      return { book: 'CASH' as const, branch: null, cashAccount: { id: a.id, name: a.name, keeper: a.keeper_name }, ...book };
    });
    await this.scope.assert('books.view', [q.branchId ?? null]);
    if (q.headOffice) return this.tdb.tx(async (trx) => {
      const cur = await this.hoCurrency(trx);
      const o = await trx.selectFrom('book_opening').selectAll().where('book', '=', 'CASH').where('property_id', 'is', null).where('cash_account_id', 'is', null).executeTakeFirst();
      const book = await this.assemble(trx, 'CASH', this.headOfficeMoves(cur), cur, q.from, q.to, o ? { asOf: o.as_of, minor: BigInt(o.amount_minor) } : null, null, false);
      return { book: 'CASH' as const, branch: null, headOffice: true, ...book };
    });
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['id', 'name', 'code', 'currency']).where('id', '=', q.branchId!).executeTakeFirst();
      if (!p) throw err(404, 'NOT_FOUND', 'No such branch');
      const o = await trx.selectFrom('book_opening').selectAll().where('book', '=', 'CASH').where('property_id', '=', p.id).executeTakeFirst();
      const book = await this.assemble(trx, 'CASH', this.cashMoves(p.id, p.currency), p.currency, q.from, q.to, o ? { asOf: o.as_of, minor: BigInt(o.amount_minor) } : null, null, false);
      return { book: 'CASH' as const, branch: { id: p.id, name: p.name, code: p.code }, ...book };
    });
  }

  /** Every movement into or out of one hotel account. A card settlement takes a branch's card payments out of the card account (src SETTLEMENT, one line per branch, id the branch's share) and puts what arrived into the bank. */
  bankMoves(accountId: string, cur: string) {
    return sql`
      SELECT 'PAYMENT' AS src, p.id, p.business_date::text AS d, p.created_at AS at, p.property_id AS branch_id, pr.name AS branch, coalesce(g.full_name, fg.full_name, c.name) AS party, p.kind AS what,
        coalesce(r.confirmation_no, f.folio_no) AS doc, p.receipt_no AS no, p.reference, p.method, CASE WHEN p.kind = 'REFUND' THEN 0 ELSE p.amount_minor END AS inn, CASE WHEN p.kind = 'REFUND' THEN p.amount_minor ELSE 0 END AS out,
        NULL::text AS category, NULL::text AS purpose, NULL::uuid AS transfer_id, NULL::timestamptz AS voided_at, NULL::text AS void_reason, 0 AS files, NULL::text AS by, NULL::int AS seq
      FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id JOIN property pr ON pr.tenant_id = p.tenant_id AND pr.id = p.property_id
        LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id LEFT JOIN company c ON c.tenant_id = f.tenant_id AND c.id = coalesce(f.company_id, r.company_id)
      WHERE p.payment_account_id = ${accountId} AND p.status = 'CAPTURED' AND p.currency = ${cur}
      UNION ALL
      SELECT 'COMPANY', x.id, coalesce(x.cleared_on, x.received_on)::text, x.created_at, NULL, NULL, co.name, 'COMPANY_RECEIPT', NULL, NULL, x.reference, x.method, x.amount_minor, 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL
      FROM ar_receipt x JOIN company co ON co.tenant_id = x.tenant_id AND co.id = x.company_id
      WHERE x.payment_account_id = ${accountId} AND x.status = 'CAPTURED' AND x.currency = ${cur}
      UNION ALL ${this.depositMoves(sql`d.payment_account_id = ${accountId}`, sql`e.payment_account_id = ${accountId}`, cur)}
      UNION ALL
      SELECT 'OTA', e.id, e.business_date::text, e.at, o.property_id, pr.name, coalesce(o.guest_name, o.source), 'OTA_PAYOUT', o.confirmation_no, NULL, e.reference, NULL, e.amount_minor, 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL
      FROM ota_receivable_event e JOIN ota_receivable o ON o.tenant_id = e.tenant_id AND o.id = e.receivable_id JOIN property pr ON pr.tenant_id = o.tenant_id AND pr.id = o.property_id
      WHERE e.action = 'RECEIVE' AND e.payment_account_id = ${accountId} AND e.amount_minor > 0 AND o.currency = ${cur}
      UNION ALL
      SELECT 'SETTLEMENT', sh.id, s.settled_on::text, s.created_at, sh.property_id, pr.name, CASE WHEN s.from_account_id = ${accountId} THEN ba.name ELSE fa.name END,
        CASE WHEN s.from_account_id = ${accountId} THEN 'SETTLED_OUT' ELSE 'SETTLED_IN' END, 'CS-' || lpad(s.seq::text, 4, '0'), NULL, s.reference, NULL,
        CASE WHEN s.from_account_id = ${accountId} THEN greatest(-sh.gross_minor, 0) ELSE greatest(sh.net_minor, 0) END,
        CASE WHEN s.from_account_id = ${accountId} THEN greatest(sh.gross_minor, 0) ELSE greatest(-sh.net_minor, 0) END,
        NULL, s.note, s.id, s.undone_at, s.undo_reason, 0, u.full_name, s.seq
      FROM card_settlement_share sh JOIN card_settlement s ON s.tenant_id = sh.tenant_id AND s.id = sh.settlement_id LEFT JOIN property pr ON pr.tenant_id = sh.tenant_id AND pr.id = sh.property_id
        JOIN payment_account fa ON fa.tenant_id = s.tenant_id AND fa.id = s.from_account_id JOIN payment_account ba ON ba.tenant_id = s.tenant_id AND ba.id = s.bank_account_id
        LEFT JOIN staff_user u ON u.tenant_id = s.tenant_id AND u.id = s.created_by
      WHERE (s.from_account_id = ${accountId} OR s.bank_account_id = ${accountId}) AND s.currency = ${cur}
      UNION ALL ${this.entryMoves(sql`e.book = 'BANK' AND e.payment_account_id = ${accountId}`)}`;
  }

  /** Every movement of one branch's cash. */
  private cashMoves(branchId: string, cur: string) {
    return sql`
      SELECT 'PAYMENT' AS src, p.id, p.business_date::text AS d, p.created_at AS at, p.property_id AS branch_id, pr.name AS branch, coalesce(g.full_name, fg.full_name, c.name) AS party, p.kind AS what,
        coalesce(r.confirmation_no, f.folio_no) AS doc, p.receipt_no AS no, p.reference, p.method, CASE WHEN p.kind = 'REFUND' THEN 0 ELSE p.amount_minor END AS inn, CASE WHEN p.kind = 'REFUND' THEN p.amount_minor ELSE 0 END AS out,
        NULL::text AS category, NULL::text AS purpose, NULL::uuid AS transfer_id, NULL::timestamptz AS voided_at, NULL::text AS void_reason, 0 AS files, NULL::text AS by, NULL::int AS seq
      FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id JOIN property pr ON pr.tenant_id = p.tenant_id AND pr.id = p.property_id
        LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id LEFT JOIN company c ON c.tenant_id = f.tenant_id AND c.id = coalesce(f.company_id, r.company_id)
      WHERE p.property_id = ${branchId} AND p.method = 'CASH' AND p.status = 'CAPTURED' AND p.currency = ${cur}
      UNION ALL ${this.depositMoves(sql`d.property_id = ${branchId} AND d.method = 'CASH'`, sql`e.property_id = ${branchId} AND e.method = 'CASH'`, cur)}
      UNION ALL
      SELECT 'HANDOVER', h.id, h.business_date::text, h.created_at, h.property_id, pr.name, h.received_by_name, CASE WHEN ca.id IS NULL THEN 'HANDOVER' ELSE 'HANDOVER_TO' END, ca.name, NULL, NULL, 'CASH', 0, h.amount_minor, NULL, h.note, NULL, NULL, NULL, 0, u.full_name, NULL
      FROM cash_handover h ${placeJoin} LEFT JOIN cash_account ca ON ca.tenant_id = h.tenant_id AND ca.id = ${place} JOIN property pr ON pr.tenant_id = h.tenant_id AND pr.id = h.property_id LEFT JOIN staff_user u ON u.tenant_id = h.tenant_id AND u.id = h.created_by
      WHERE h.property_id = ${branchId} AND h.currency = ${cur} AND h.amount_minor > 0
      UNION ALL ${this.entryMoves(sql`e.book = 'CASH' AND e.property_id = ${branchId} AND e.cash_account_id IS NULL`)}`;
  }

  /** The cash the branches handed over to head office, or to a cash account (its id). */
  private handedIn(to: string | null, cur: string) {
    return sql`
      SELECT 'HANDOVER_IN' AS src, h.id, h.business_date::text AS d, h.created_at AS at, h.property_id AS branch_id, pr.name AS branch, coalesce(u.full_name, pr.name) AS party, 'HANDOVER_IN' AS what,
        h.received_by_name AS doc, NULL::text AS no, NULL::text AS reference, 'CASH'::text AS method, h.amount_minor AS inn, 0::bigint AS out,
        NULL::text AS category, h.note AS purpose, NULL::uuid AS transfer_id, NULL::timestamptz AS voided_at, NULL::text AS void_reason, 0 AS files, u.full_name AS by, NULL::int AS seq
      FROM cash_handover h ${placeJoin} JOIN property pr ON pr.tenant_id = h.tenant_id AND pr.id = h.property_id LEFT JOIN staff_user u ON u.tenant_id = h.tenant_id AND u.id = h.created_by
      WHERE h.currency = ${cur} AND h.amount_minor > 0 AND ${to ? sql`${place} = ${to}::uuid` : sql`${place} IS NULL`}`;
  }
  /** Every movement of a cash account's cash: what its branches handed over, and what was paid from it or moved in and out. */
  private accountMoves(id: string, cur: string) { return sql`${this.handedIn(id, cur)} UNION ALL ${this.entryMoves(sql`e.book = 'CASH' AND e.cash_account_id = ${id}`)}`; }
  /** What a cash account holds now: its opening balance and everything since. */
  async cashAccountBalance(trx: Trx, id: string): Promise<bigint> {
    const cur = (await trx.selectFrom('cash_account').select('currency').where('id', '=', id).executeTakeFirstOrThrow()).currency.trim();
    const o = await trx.selectFrom('book_opening').select(['as_of', 'amount_minor']).where('cash_account_id', '=', id).executeTakeFirst();
    const s = (await sql<{ s: string }>`SELECT coalesce(sum(m.inn - m.out), 0)::text AS s FROM (${this.accountMoves(id, cur)}) m WHERE m.voided_at IS NULL ${o ? sql`AND m.d >= ${o.as_of}` : sql``}`.execute(trx)).rows[0]!.s;
    return BigInt(s) + BigInt(o?.amount_minor ?? 0);
  }
  /** Every movement of head office's cash: what each branch handed over, and what head office entered (banked, spent, issued as petty cash). */
  private headOfficeMoves(cur: string) {
    return sql`
      ${this.handedIn(null, cur)}
      UNION ALL
      -- petty cash issued from head office cash before head office kept this book: only the petty cash side was written
      SELECT 'PETTY_ISSUE', e.id, e.entry_date::text, e.created_at, e.property_id, pr.name, pr.name, 'PETTY_ISSUE', NULL, NULL, e.reference, 'CASH', 0, e.amount_minor, NULL, e.purpose, NULL, NULL, NULL, 0, u.full_name, NULL
      FROM book_entry e JOIN property pr ON pr.tenant_id = e.tenant_id AND pr.id = e.property_id LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.created_by
      WHERE e.book = 'PETTY' AND e.kind = 'TRANSFER' AND e.direction = 'IN' AND e.voided_at IS NULL AND e.currency = ${cur}
        AND NOT EXISTS (SELECT 1 FROM book_entry o WHERE o.tenant_id = e.tenant_id AND o.transfer_id = e.transfer_id AND o.id <> e.id)
      UNION ALL ${this.entryMoves(sql`e.book = 'CASH' AND e.property_id IS NULL AND e.cash_account_id IS NULL`)}`;
  }

  private depositMoves(taken: ReturnType<typeof sql>, refunded: ReturnType<typeof sql>, cur: string) {
    return sql`
      SELECT 'DEPOSIT', d.id, d.business_date::text, d.created_at, d.property_id, pr.name, g.full_name, 'SECURITY_DEPOSIT', r.confirmation_no, NULL, d.reference, d.method, d.amount_minor, 0, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL
      FROM security_deposit d JOIN property pr ON pr.tenant_id = d.tenant_id AND pr.id = d.property_id JOIN reservation r ON r.tenant_id = d.tenant_id AND r.id = d.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      WHERE ${taken} AND d.currency = ${cur}
      UNION ALL
      SELECT 'DEPOSIT_REFUND', e.id, e.business_date::text, e.created_at, e.property_id, pr.name, g.full_name, 'SECURITY_DEPOSIT_REFUND', r.confirmation_no, NULL, e.reference, e.method, 0, e.amount_minor, NULL, e.reason, NULL, NULL, NULL, 0, NULL, NULL
      FROM security_deposit_event e JOIN security_deposit d ON d.tenant_id = e.tenant_id AND d.id = e.deposit_id JOIN property pr ON pr.tenant_id = e.tenant_id AND pr.id = e.property_id
        JOIN reservation r ON r.tenant_id = d.tenant_id AND r.id = d.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
      WHERE e.kind = 'REFUND' AND ${refunded} AND d.currency = ${cur}`;
  }

  private entryMoves(where: ReturnType<typeof sql>) {
    return sql`
      SELECT 'ENTRY', e.id, e.entry_date::text, e.created_at, e.property_id, pr.name, e.party, e.kind, NULL, NULL, e.reference, NULL,
        CASE WHEN e.direction = 'IN' THEN e.amount_minor ELSE 0 END, CASE WHEN e.direction = 'OUT' THEN e.amount_minor ELSE 0 END, e.category, e.purpose, e.transfer_id, e.voided_at, e.void_reason,
        (SELECT count(*) FROM finance_attachment fa WHERE fa.tenant_id = e.tenant_id AND fa.owner_type = 'BOOK_ENTRY' AND fa.owner_id = e.id AND fa.removed_at IS NULL)::int, u.full_name, e.seq
      FROM book_entry e LEFT JOIN property pr ON pr.tenant_id = e.tenant_id AND pr.id = e.property_id LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.created_by
      WHERE ${where}`;
  }

  /** The opening balance, the lines of the period with the balance after each, the totals and (for a cash book) a line per day. */
  private async assemble(trx: Trx, book: Book, moves: ReturnType<typeof sql>, cur: string, from: string, to: string, opening: { asOf: string; minor: bigint } | null, branches: string[] | null, partial: boolean) {
    const only = branches ? sql`AND m.branch_id IN (${branches.length ? sql.join(branches.map((b) => sql`${b}::uuid`)) : sql`NULL`})` : sql``;
    const start = opening && opening.asOf > from ? opening.asOf : from;
    const since = opening ? sql`AND m.d >= ${opening.asOf}` : sql``;
    const before = partial ? 0n : BigInt((await sql<{ s: string }>`SELECT coalesce(sum(m.inn - m.out),0)::text AS s FROM (${moves}) m WHERE m.voided_at IS NULL AND m.d < ${start} ${since} ${only}`.execute(trx)).rows[0]!.s);
    const rows = (await sql<Move>`SELECT * FROM (${moves}) m WHERE m.d >= ${start} AND m.d <= ${to} ${since} ${only} ORDER BY m.d, m.at, m.id`.execute(trx)).rows;
    // the other half of a move between books, so each says where the money came from or went to
    const tids = [...new Set(rows.filter((r) => r.src === 'ENTRY').map((r) => r.transfer_id).filter((x): x is string => !!x))];
    const halves = tids.length ? await trx.selectFrom('book_entry as e').leftJoin('payment_account as a', 'a.id', 'e.payment_account_id').leftJoin('property as p', 'p.id', 'e.property_id').leftJoin('cash_account as c', 'c.id', 'e.cash_account_id')
      .select(['e.id', 'e.transfer_id', 'e.book', 'p.name as branch', 'c.name as cash_account', 'a.name', 'a.bank_name', last4.as('last4')]).where('e.transfer_id', 'in', tids).execute() : [];
    // a card settlement's line says what arrived in the bank and what the bank kept, for that branch
    const sids = rows.filter((r) => r.src === 'SETTLEMENT').map((r) => r.id);
    const shares = new Map((sids.length ? await trx.selectFrom('card_settlement_share').select(['id', 'gross_minor', 'fee_minor', 'net_minor']).where('id', 'in', sids).execute() : []).map((x) => [x.id, x]));
    const openMinor = (opening && opening.asOf <= start ? opening.minor : 0n) + before;
    let run = openMinor; let tin = 0n; let tout = 0n;
    const days = new Map<string, { inn: bigint; out: bigint }>();
    const lines = rows.map((m) => {
      const live = !m.voided_at; const i = BigInt(m.inn); const o = BigInt(m.out);
      if (live) { run += i - o; tin += i; tout += o; const d = days.get(m.d) ?? { inn: 0n, out: 0n }; d.inn += i; d.out += o; days.set(m.d, d); }
      const other = m.transfer_id ? halves.find((h) => h.transfer_id === m.transfer_id && h.id !== m.id) : undefined;
      return {
        key: `${m.src}:${m.id}`, source: m.src, id: m.id, date: m.d, branch: m.branch_id ? { id: m.branch_id, name: m.branch } : null, party: m.party, what: m.what, doc: m.doc, receiptNo: m.no, reference: m.reference, method: m.method,
        in: i > 0n ? fmt(i, cur) : null, out: o > 0n ? fmt(o, cur) : null, balance: live ? fmt(run, cur) : null,
        entry: m.src === 'ENTRY' ? { id: m.id, number: number(book, m.seq!), category: m.category, purpose: m.purpose, files: m.files, by: m.by, voided: m.voided_at ? { at: m.voided_at, reason: m.void_reason } : null, transferWith: other ? (other.book === 'BANK' ? accountLabel(other) : other.book === 'CASH' ? cashLabel(other) : `Petty cash · ${other.branch ?? ''}`) : null }
          : null,
        settlement: m.src === 'SETTLEMENT' ? { id: m.transfer_id!, number: m.doc!, gross: fmt(shares.get(m.id)?.gross_minor ?? 0, cur), fee: fmt(shares.get(m.id)?.fee_minor ?? 0, cur), received: fmt(shares.get(m.id)?.net_minor ?? 0, cur), by: m.by, undone: m.voided_at ? { at: m.voided_at, reason: m.void_reason } : null } : null,
        note: m.src !== 'ENTRY' ? m.purpose : null,
      };
    });
    const led = await this.posting.info(trx, rows.filter((m) => m.src === 'ENTRY').map((m) => ({ id: m.id, transfer_id: m.transfer_id, date: m.d, voided: !!m.voided_at })));
    for (const l of lines) if (l.entry) Object.assign(l.entry, { ledger: led.get(l.id) ?? null });
    let day = openMinor;
    const perDay = [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, v]) => { const o = day; day += v.inn - v.out; return { date: d, opening: fmt(o, cur), in: fmt(v.inn, cur), out: fmt(v.out, cur), closing: fmt(day, cur) }; });
    return {
      currency: cur, from, to, startsOn: opening?.asOf ?? null, partial,
      opening: partial ? null : fmt(openMinor, cur), closing: partial ? null : fmt(run, cur), net: fmt(tin - tout, cur), totals: { in: fmt(tin, cur), out: fmt(tout, cur) },
      lines, days: perDay,
    };
  }

  // ───────────── entering money ─────────────
  /** The book an entry or a transfer side goes into: the account or branch it names, checked, and its currency. */
  async side(trx: Trx, s: { book: Book; accountId?: string; branchId?: string; headOffice?: true; cashAccountId?: string }) {
    if (s.cashAccountId && (s.book === 'BANK' || s.headOffice)) throw err(400, 'VALIDATION_FAILED', 'A cash account is a cash book of its own');
    if (s.cashAccountId) {
      // held until this entry is in: closing the account waits for it, and then finds the money
      const a = await trx.selectFrom('cash_account').select(['id', 'name', 'currency', 'status']).where('id', '=', s.cashAccountId).forKeyShare().executeTakeFirst();
      if (!a) throw err(404, 'NOT_FOUND', 'No such cash account'); if (a.status !== 'ACTIVE') throw err(409, 'ACCOUNT_CLOSED', 'That cash account is closed');
      if (s.branchId && !(await trx.selectFrom('property').select('id').where('id', '=', s.branchId).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      const o = await trx.selectFrom('book_opening').select('as_of').where('cash_account_id', '=', a.id).executeTakeFirst();
      return { book: 'CASH' as const, accountId: null, branchId: s.branchId ?? null, cashAccountId: a.id, currency: a.currency.trim(), label: `Cash · ${a.name}`, startsOn: o?.as_of ?? null };
    }
    if (s.headOffice && (s.book === 'BANK' || s.branchId)) throw err(400, 'VALIDATION_FAILED', 'Head office is a cash book of its own: choose it, or a branch, not both');
    if (s.headOffice) {
      const o = await trx.selectFrom('book_opening').select('as_of').where('book', '=', 'CASH').where('property_id', 'is', null).where('cash_account_id', 'is', null).executeTakeFirst();
      return { book: 'CASH' as const, accountId: null, branchId: null, cashAccountId: null, currency: await this.hoCurrency(trx), label: 'Cash · Head office', startsOn: o?.as_of ?? null };
    }
    if (s.book === 'BANK') {
      if (!s.accountId) throw err(400, 'VALIDATION_FAILED', 'Choose the bank account');
      const a = await trx.selectFrom('payment_account as a').select(['a.id', 'a.name', 'a.bank_name', 'a.currency', 'a.status', last4.as('last4')]).where('a.id', '=', s.accountId).executeTakeFirst();
      if (!a) throw err(404, 'NOT_FOUND', 'No such account'); if (a.status !== 'ACTIVE') throw err(409, 'ACCOUNT_CLOSED', 'That account is closed');
      if (s.branchId && !(await trx.selectFrom('property').select('id').where('id', '=', s.branchId).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      const o = await trx.selectFrom('book_opening').select('as_of').where('book', '=', 'BANK').where('payment_account_id', '=', a.id).executeTakeFirst();
      return { book: 'BANK' as const, accountId: a.id, branchId: s.branchId ?? null, cashAccountId: null, currency: a.currency, label: accountLabel(a), startsOn: o?.as_of ?? null };
    }
    if (!s.branchId) throw err(400, 'VALIDATION_FAILED', 'Choose the branch, or head office');
    const p = await trx.selectFrom('property').select(['id', 'name', 'currency']).where('id', '=', s.branchId).executeTakeFirst(); if (!p) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
    const o = await trx.selectFrom('book_opening').select('as_of').where('book', '=', 'CASH').where('property_id', '=', p.id).executeTakeFirst();
    return { book: 'CASH' as const, accountId: null, branchId: p.id, cashAccountId: null, currency: p.currency, label: `Cash · ${p.name}`, startsOn: o?.as_of ?? null };
  }
  /** Head office keeps its cash in the company's base currency (the ledger's), else the currency the branches use. */
  async hoCurrency(trx: Trx): Promise<string> {
    return (await sql<{ c: string }>`SELECT coalesce((SELECT base_currency FROM gl_settings LIMIT 1), (SELECT currency FROM property WHERE status <> 'ARCHIVED' ORDER BY created_at LIMIT 1), 'PKR') AS c`.execute(trx)).rows[0]!.c.trim();
  }
  /** Today at the latest, and not before the book's opening balance, where it would never be counted. */
  async checkDate(trx: Trx, d: string, startsOn: string | null) {
    // a day ahead of UTC covers Pakistan's evening; a branch whose business day has already moved on may enter that day too
    const bd = (await sql<{ d: string | null }>`SELECT max(business_date)::text AS d FROM property`.execute(trx)).rows[0]!.d;
    const real = new Date(this.clock.now() + 14 * 3600_000).toISOString().slice(0, 10);
    if (d > (bd && bd > real ? bd : real)) throw err(400, 'DATE_IN_FUTURE', 'The date cannot be in the future');
    if (startsOn && d < startsOn) throw err(400, 'BEFORE_BOOK_START', `This book starts on ${startsOn}, with its opening balance`);
  }
  async nextSeq(trx: Trx, book: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`book_entry:${currentTenant().tenantId}:${book}`}))`.execute(trx);
    return Number((await trx.selectFrom('book_entry').select((e) => e.fn.max('seq').as('m')).where('book', '=', book as never).executeTakeFirst())?.m ?? 0) + 1;
  }

  async record(userId: string, i: z.infer<typeof EntryIn>) {
    if (i.book === 'CASH' && !i.branchId && !i.headOffice && !i.cashAccountId) throw err(400, 'VALIDATION_FAILED', 'Choose the branch, or head office');
    await this.scope.assert('books.record', [i.branchId ?? null]);
    return this.tdb.tx(async (trx) => {
      if (i.cashAccountId) await this.assertCashAccount(trx, 'books.record', i.cashAccountId);
      const s = await this.side(trx, i); await this.checkDate(trx, i.date, s.startsOn);
      const minor = Money.parse(i.amount, s.currency).minor; if (minor <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      const gl = await this.posting.accountFor(trx, i.kind, i.date, i.ledgerAccountId, i.category);
      const seq = await this.nextSeq(trx, s.book);
      const r = await trx.insertInto('book_entry').values({
        tenant_id: currentTenant().tenantId, seq, book: s.book, payment_account_id: s.accountId, property_id: s.branchId, cash_account_id: s.cashAccountId, direction: i.kind === 'EXPENSE' ? 'OUT' : 'IN', kind: i.kind,
        entry_date: i.date, amount_minor: minor.toString(), currency: s.currency, party: i.party, category: i.category ?? null, purpose: i.purpose, reference: i.reference ?? null, gl_account_id: gl, created_by: userId,
      } as never).returning('id').executeTakeFirstOrThrow();
      await this.posting.onEntry(trx, r.id);
      await this.audit.record(trx, { action: 'books.entry.add', resourceType: 'book_entry', resourceId: r.id, propertyId: s.branchId ?? undefined, after: { book: s.book, number: number(s.book, seq), kind: i.kind, amount: i.amount, party: i.party, date: i.date, account: s.accountId ?? s.cashAccountId } });
      return { id: r.id, number: number(s.book, seq) };
    });
  }

  private async fromPayroll(trx: Trx, id: string) {
    return !!(await trx.selectFrom('payroll_payment').select('id').where('book_entry_id', '=', id).executeTakeFirst()) || !!(await trx.selectFrom('payroll_advance').select('id').where('book_entry_id', '=', id).executeTakeFirst());
  }
  /** An entry another part of the system makes inside its own change (payroll), for a branch. The caller has checked who may, and records it in the audit trail. */
  async enter(trx: Trx, userId: string, i: { book: Book; accountId?: string; cashAccountId?: string; branchId: string; kind: 'EXPENSE' | 'RECEIPT'; date: string; minor: bigint; currency: string; party: string; category: string; purpose: string; reference: string | null; gl: string | null }) {
    if (i.cashAccountId) await this.assertCashAccount(trx, 'books.record', i.cashAccountId);
    const s = await this.side(trx, { book: i.book, accountId: i.accountId, cashAccountId: i.cashAccountId, branchId: i.branchId });
    if (s.currency.trim() !== i.currency.trim()) throw err(400, 'CURRENCY_MISMATCH', `Choose an account kept in ${i.currency}`);
    await this.checkDate(trx, i.date, s.startsOn); const seq = await this.nextSeq(trx, s.book);
    const r = await trx.insertInto('book_entry').values({
      tenant_id: currentTenant().tenantId, seq, book: s.book, payment_account_id: s.accountId, property_id: i.branchId, cash_account_id: s.cashAccountId, direction: i.kind === 'EXPENSE' ? 'OUT' : 'IN', kind: i.kind,
      entry_date: i.date, amount_minor: i.minor.toString(), currency: s.currency, party: i.party, category: i.category, purpose: i.purpose.slice(0, 300), reference: i.reference, gl_account_id: i.gl, created_by: userId,
    } as never).returning('id').executeTakeFirstOrThrow();
    await this.posting.onEntry(trx, r.id); return { id: r.id, number: number(s.book, seq) };
  }
  /** Voids an entry made with `enter`, in the book and the ledger. */
  /** A closed cash account stays empty: nothing voided or undone may bring money back into it, or take money out. Each open one is held until the change is in, so it cannot be closed meanwhile. */
  async openCashAccounts(trx: Trx, ids: Array<string | null | undefined>) {
    for (const id of [...new Set(ids.filter((x): x is string => !!x))].sort()) {
      const a = await trx.selectFrom('cash_account').select(['name', 'status']).where('id', '=', id).forKeyShare().executeTakeFirst();
      if (a && a.status !== 'ACTIVE') throw err(409, 'ACCOUNT_CLOSED', `${a.name} is closed: no money can come into it or go out of it. Enter a correction in another book instead.`);
    }
  }
  async voidEntry(trx: Trx, userId: string, e: { id: string; property_id: string }, reason: string) {
    await this.openCashAccounts(trx, [(await trx.selectFrom('book_entry').select('cash_account_id').where('id', '=', e.id).executeTakeFirst())?.cash_account_id]);
    await trx.updateTable('book_entry').set({ voided_by: userId, voided_at: sql`now()`, void_reason: reason } as never).where('id', '=', e.id).where('voided_at', 'is', null).execute();
    await this.posting.onVoid(trx, { ...e, transfer_id: null }, reason);
  }

  /** Money moved between books: cash deposited in the bank, cash drawn from it, or between two accounts. Both halves are entered at once. */
  async transfer(userId: string, i: z.infer<typeof TransferIn>) {
    const key = (x: z.infer<typeof Side>) => `${x.book}:${x.headOffice ? 'HO' : x.cashAccountId ?? x.accountId ?? x.branchId ?? ''}`;
    if (key(i.from) === key(i.to)) throw err(400, 'SAME_BOOK', 'Choose two different books');
    return this.tdb.tx(async (trx) => {
      // the money in a cash account belongs to the branch that handed it over, when that is one branch: a move says so unless it names another
      for (const x of [i.from, i.to]) if (x.cashAccountId) x.branchId ??= (await this.assertCashAccount(trx, 'books.record', x.cashAccountId)) ?? undefined;
      const touches = (x: z.infer<typeof Side>, other: z.infer<typeof Side>) => (x.cashAccountId && !x.branchId ? [] : [x.book === 'CASH' ? x.branchId ?? null : x.branchId ?? other.branchId ?? null]);
      await this.scope.assert('books.record', [...touches(i.from, i.to), ...touches(i.to, i.from)]);
      const a = await this.side(trx, i.from); const b = await this.side(trx, i.to);
      if (a.currency !== b.currency) throw err(400, 'CURRENCY_MISMATCH', 'Both books must be in the same currency');
      await this.checkDate(trx, i.date, a.startsOn); await this.checkDate(trx, i.date, b.startsOn);
      const minor = Money.parse(i.amount, a.currency).minor; if (minor <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      // a bank half says which branch's cash it was, so the Bank Book shows where a deposit came from
      const branchOf = (x: typeof a, y: typeof b) => x.branchId ?? (x.book === 'BANK' && y.book === 'CASH' ? y.branchId : null);
      const tid = (await sql<{ id: string }>`SELECT gen_random_uuid()::text AS id`.execute(trx)).rows[0]!.id;
      const out: Array<{ id: string; number: string }> = [];
      for (const [s, other, dir] of [[a, b, 'OUT'], [b, a, 'IN']] as const) {
        const seq = await this.nextSeq(trx, s.book);
        const r = await trx.insertInto('book_entry').values({
          tenant_id: currentTenant().tenantId, seq, book: s.book, payment_account_id: s.accountId, property_id: branchOf(s, other), cash_account_id: s.cashAccountId, direction: dir, kind: 'TRANSFER', entry_date: i.date, amount_minor: minor.toString(), currency: s.currency,
          party: other.label.slice(0, 120), category: null, purpose: i.purpose, reference: i.reference ?? null, transfer_id: tid, created_by: userId,
        } as never).returning('id').executeTakeFirstOrThrow();
        out.push({ id: r.id, number: number(s.book, seq) });
      }
      await this.posting.onTransfer(trx, tid);
      await this.audit.record(trx, { action: 'books.transfer', resourceType: 'book_entry', resourceId: out[0]!.id, after: { from: a.label, to: b.label, amount: i.amount, date: i.date, entries: out.map((x) => x.number) } });
      return { transferId: tid, entries: out };
    });
  }

  /** A wrong entry is not changed or deleted: it is voided with a reason, stays visible, and stops counting. Both halves of a move go together. */
  async void(userId: string, id: string, i: z.infer<typeof VoidIn>) {
    return this.tdb.tx(async (trx) => {
      const first = await trx.selectFrom('book_entry').select(['transfer_id']).where('id', '=', id).executeTakeFirst(); if (!first) throw err(404, 'NOT_FOUND', 'No such entry');
      // the entry, with every side of a move between books, locked in one order: a second void, or a change of head, waits and then sees this one
      const all = await trx.selectFrom('book_entry').selectAll().where(first.transfer_id ? 'transfer_id' : 'id', '=', first.transfer_id ?? id).orderBy('id').forUpdate().execute();
      const e = all.find((x) => x.id === id)!;
      if (e.book === 'PETTY') throw err(409, 'WRONG_BOOK', 'Petty cash entries are voided from the petty cash screen');
      if (e.voided_at) throw err(409, 'ALREADY_VOIDED', 'This entry is already voided');
      await this.openCashAccounts(trx, all.map((x) => x.cash_account_id));
      if (all.some((x) => x.book === 'PETTY')) throw err(409, 'PETTY_ISSUE', 'This money went into petty cash. Undo the issue from Petty Cash, so the branch’s petty cash is corrected too');
      if (await this.fromPayroll(trx, id)) throw err(409, 'PAYROLL_PAYMENT', 'This entry comes from Payroll. Undo it there, on its pay run or under Advances, so the staff record is corrected too');
      for (const x of all) if (x.cash_account_id) await this.assertCashAccount(trx, 'books.record', x.cash_account_id);
      await this.scope.assert('books.record', all.filter((x) => !x.cash_account_id).map((x) => x.property_id));
      await trx.updateTable('book_entry').set({ voided_by: userId, voided_at: sql`now()`, void_reason: i.reason } as never).where('id', 'in', all.map((x) => x.id)).where('voided_at', 'is', null).execute();
      await this.posting.onVoid(trx, e, i.reason);
      for (const x of all) await this.audit.record(trx, { action: 'books.entry.void', resourceType: 'book_entry', resourceId: x.id, propertyId: x.property_id ?? undefined, before: { number: number(x.book, x.seq), amount: fmt(x.amount_minor, x.currency).amount }, after: { reason: i.reason } });
      return { voided: all.map((x) => number(x.book, x.seq)) };
    });
  }

  /** The expense head (ledger account) of an expense or other receipt is corrected; if it is already in the ledger, a journal moves it. Works for petty cash entries too. */
  async setAccount(userId: string, id: string, i: z.infer<typeof AccountIn>) {
    return this.tdb.tx(async (trx) => {
      const e = await trx.selectFrom('book_entry').select(['id', 'seq', 'book', 'kind', 'direction', 'property_id', 'cash_account_id', 'transfer_id', 'gl_account_id', 'category', 'voided_at']).where('id', '=', id).forUpdate().executeTakeFirst(); if (!e) throw err(404, 'NOT_FOUND', 'No such entry');
      if (e.voided_at) throw err(409, 'ALREADY_VOIDED', 'This entry is voided');
      if (e.kind === 'TRANSFER') throw err(409, 'NOT_FOR_TRANSFER', 'A move between books has no expense head: it goes from one money account to the other');
      if (e.cash_account_id) await this.assertCashAccount(trx, 'books.record', e.cash_account_id); else await this.scope.assert('books.record', [e.property_id]);
      if (await this.fromPayroll(trx, id)) throw err(409, 'PAYROLL_PAYMENT', 'This entry comes from Payroll, which sets its account');
      const to = await this.posting.check(trx, i.accountId);      // the entry is locked: two changes at once take turns, so the second moves the amount from where the first put it
      if (e.gl_account_id === to.id) return { id, account: { code: to.code, name: to.name } };
      const was = e.gl_account_id ? await trx.selectFrom('gl_account').select(['code', 'name']).where('id', '=', e.gl_account_id).executeTakeFirst() : undefined;
      // a category that was just the old account's name follows the account
      const cat = !e.category || (was && e.category === was.name) ? to.name.slice(0, 60) : e.category;
      await trx.updateTable('book_entry').set({ gl_account_id: to.id, category: cat } as never).where('id', '=', id).execute();
      await this.posting.reclass(trx, e, e.gl_account_id, to.id, userId);
      await this.audit.record(trx, { action: 'books.entry.account', resourceType: 'book_entry', resourceId: id, propertyId: e.property_id ?? undefined, before: { number: number(e.book, e.seq), account: was ? `${was.code} ${was.name}` : null }, after: { account: `${to.code} ${to.name}` } });
      return { id, account: { code: to.code, name: to.name } };
    });
  }

  /** Where a book starts: the balance on its first day, from the bank statement or the cash counted. Nothing earlier is counted. */
  async setOpening(userId: string, i: z.infer<typeof OpeningIn>) {
    if (i.book === 'BANK') await this.scope.requireAll('books.record', 'A bank account’s opening balance'); else if (!i.cashAccountId) await this.scope.assert('books.record', [i.headOffice ? null : i.branchId ?? null]);
    return this.tdb.tx(async (trx) => {
      if (i.cashAccountId) await this.assertCashAccount(trx, 'books.record', i.cashAccountId);
      const s = await this.side(trx, { book: i.book, accountId: i.accountId, branchId: i.book === 'CASH' && !i.cashAccountId ? i.branchId : undefined, headOffice: i.book === 'CASH' ? i.headOffice : undefined, cashAccountId: i.cashAccountId });
      const own = s.book === 'BANK' ? sql<boolean>`payment_account_id = ${s.accountId}` : s.cashAccountId ? sql<boolean>`cash_account_id = ${s.cashAccountId}` : s.branchId ? sql<boolean>`property_id = ${s.branchId} AND cash_account_id IS NULL` : sql<boolean>`property_id IS NULL AND cash_account_id IS NULL`;      // head office: no branch
      const minor = Money.parse(i.amount.replace(/^-/, ''), s.currency).minor * (i.amount.startsWith('-') ? -1n : 1n);
      const early = await trx.selectFrom('book_entry').select(['seq']).where('book', '=', s.book).where(own).where('entry_date', '<', i.asOf).where('voided_at', 'is', null).executeTakeFirst();
      if (early) throw err(409, 'ENTRIES_BEFORE_START', `Entry ${number(s.book, early.seq)} is dated before ${i.asOf}; it would stop counting. Void it or choose an earlier date.`);
      const was = await trx.selectFrom('book_opening').selectAll().where('book', '=', s.book).where(own).executeTakeFirst();
      if (was) await trx.updateTable('book_opening').set({ as_of: i.asOf, amount_minor: minor.toString(), currency: s.currency, set_by: userId, set_at: sql`now()` } as never).where('id', '=', was.id).execute();
      else await trx.insertInto('book_opening').values({ tenant_id: currentTenant().tenantId, book: s.book, payment_account_id: s.accountId, property_id: s.book === 'CASH' ? s.branchId : null, cash_account_id: s.cashAccountId, as_of: i.asOf, amount_minor: minor.toString(), currency: s.currency, set_by: userId } as never).execute();
      await this.audit.record(trx, { action: 'books.opening.set', resourceType: 'book_opening', resourceId: s.accountId ?? s.cashAccountId ?? s.branchId ?? 'HEAD_OFFICE', propertyId: s.book === 'CASH' ? s.branchId ?? undefined : undefined, before: was ? { asOf: was.as_of, amount: fmt(was.amount_minor, was.currency).amount } : undefined, after: { book: s.book, asOf: i.asOf, amount: i.amount } });
      return { asOf: i.asOf, amount: fmt(minor, s.currency) };
    });
  }
}

@Controller('v1/books')
export class BooksController {
  constructor(@Inject(BooksService) private readonly svc: BooksService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('books.view', ANY) setup() { return this.svc.setup(); }
  @Get('bank') @RequirePermission('books.view', ANY) bank(@Query() q: unknown) { return this.svc.bank(parse(BankQ, q)); }
  @Get('cash') @RequirePermission('books.view', ANY) cash(@Query() q: unknown) { return this.svc.cash(parse(CashQ, q)); }
  @Post('entries') @RequirePermission('books.record', ANY) record(@Body() b: unknown) { return this.svc.record(this.me(), parse(EntryIn, b)); }
  @Post('transfers') @RequirePermission('books.record', ANY) transfer(@Body() b: unknown) { return this.svc.transfer(this.me(), parse(TransferIn, b)); }
  @Post('entries/:id/void') @HttpCode(200) @RequirePermission('books.record', ANY) void(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.void(this.me(), id, parse(VoidIn, b)); }
  @Put('entries/:id/account') @RequirePermission('books.record', ANY) account(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.setAccount(this.me(), id, parse(AccountIn, b)); }
  @Put('openings') @RequirePermission('books.record', ANY) opening(@Body() b: unknown) { return this.svc.setOpening(this.me(), parse(OpeningIn, b)); }
}

