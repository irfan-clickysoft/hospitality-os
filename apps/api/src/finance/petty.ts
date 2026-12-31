import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BookPostingService } from './book-posting.js';
import { BooksService, number } from './books.js';
import { FinanceScope } from './scope.js';

const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01');
const amount = z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 15000');
const opt = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));

const FundIn = z.object({ issueAmount: amount, refillPct: z.number().int().min(10).max(100).default(80), keeper: opt(80), openingBalance: amount.default('0'), openingDate: date }).strict();
const EntryIn = z.object({
  branchId: uuid, kind: z.enum(['EXPENSE', 'RECEIPT']), date, amount, party: z.string().trim().min(2).max(120), category: opt(60), purpose: z.string().trim().min(3).max(300),
  reference: opt(80), noBillReason: z.string().trim().min(3).max(200).optional(), ledgerAccountId: uuid.optional(),
}).strict();
const VoidIn = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const ClaimIn = z.object({ branchId: uuid, note: opt(500) }).strict();
const DecideIn = z.object({ approve: z.boolean(), note: opt(500) }).strict();
const IssueIn = z.object({
  branchId: uuid, issueId: uuid.optional(), amount: amount.optional(), source: z.enum(['BANK', 'BRANCH_CASH', 'HEAD_OFFICE_CASH', 'CASH_ACCOUNT']), accountId: uuid.optional(), cashAccountId: uuid.optional(), date, reference: opt(80),
}).strict();
const BookQ = z.object({ from: date, to: date });

type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];
const claimNo = (seq: number) => `PCS-${String(seq).padStart(4, '0')}`;
const pct = (part: bigint, whole: bigint) => (whole > 0n ? Number((part * 1000n) / whole) / 10 : 0);

/**
 * Petty cash, the way Sunset runs it: each branch is issued a fixed sum (PKR 100,000) and keeps its small expenses, each with its bill.
 * When 80% of an issue is spent the branch sends a summary of those expenses; the CEO reviews it online, bills and all, and approves it
 * or sends it back. Once it is approved the branch applies for the next issue, and finance records it, paid from a bank account, from the
 * branch's own cash, or in cash from head office or a cash account. The issue is added to what is left. Nothing is edited afterwards: a wrong entry is voided.
 */
@Injectable()
export class PettyService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceScope) private readonly scope: FinanceScope, @Inject(BooksService) private readonly books: BooksService, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  private async fund(trx: Trx, branchId: string) {
    const f = await trx.selectFrom('petty_fund as f').innerJoin('property as p', (j) => j.onRef('p.id', '=', 'f.property_id').onRef('p.tenant_id', '=', 'f.tenant_id'))
      .select(['f.id', 'f.property_id', 'f.issue_minor', 'f.refill_pct', 'f.currency', 'f.keeper', 'f.opening_minor', 'f.opening_date', 'p.name as branch']).where('f.property_id', '=', branchId).executeTakeFirst();
    if (!f) throw err(404, 'NO_PETTY_FUND', 'Petty cash is not set up for this branch yet');
    return f;
  }
  /** Where a fund stands: what is in hand, what has been spent since the last summary, and whether the summary can go. */
  private async position(trx: Trx, f: Awaited<ReturnType<PettyService['fund']>>) {
    const r = (await sql<{ bal: string; spent: string; back: string; open: number; nobill: number; first: string | null; last: string | null }>`
      SELECT
        (${f.opening_minor}::bigint + coalesce(sum(CASE WHEN e.direction = 'IN' THEN e.amount_minor ELSE -e.amount_minor END), 0))::text AS bal,
        coalesce(sum(e.amount_minor) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind = 'EXPENSE'), 0)::text AS spent,
        coalesce(sum(e.amount_minor) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind = 'RECEIPT'), 0)::text AS back,
        count(*) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind <> 'TRANSFER')::int AS open,
        count(*) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind = 'EXPENSE' AND e.no_bill_reason IS NULL AND NOT EXISTS (
          SELECT 1 FROM finance_attachment a WHERE a.tenant_id = e.tenant_id AND a.owner_type = 'BOOK_ENTRY' AND a.owner_id = e.id AND a.removed_at IS NULL))::int AS nobill,
        min(e.entry_date) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind <> 'TRANSFER')::text AS first, max(e.entry_date) FILTER (WHERE e.petty_claim_id IS NULL AND e.kind <> 'TRANSFER')::text AS last
      FROM book_entry e WHERE e.book = 'PETTY' AND e.property_id = ${f.property_id} AND e.voided_at IS NULL AND e.entry_date >= ${f.opening_date}`.execute(trx)).rows[0]!;
    const issue = BigInt(f.issue_minor); const net = BigInt(r.spent) - BigInt(r.back);
    const waiting = await trx.selectFrom('petty_claim').select(['id', 'seq', 'status']).where('fund_id', '=', f.id).where('status', '=', 'SUBMITTED').executeTakeFirst();
    const issues = await trx.selectFrom('petty_issue as i').leftJoin('petty_claim as c', (j) => j.onRef('c.id', '=', 'i.claim_id').onRef('c.tenant_id', '=', 'i.tenant_id'))
      .select(['i.id', 'i.status', 'i.amount_minor', 'i.claim_id', 'c.seq', 'i.requested_at', 'i.requested_by', 'i.issued_at']).where('i.fund_id', '=', f.id).execute();
    // an approved summary the branch has not yet applied on
    const approved = await trx.selectFrom('petty_claim').select(['id', 'seq', 'decided_at']).where('fund_id', '=', f.id).where('status', '=', 'APPROVED')
      .where(({ not, exists, selectFrom }) => not(exists(selectFrom('petty_issue as i').select('i.id').whereRef('i.claim_id', '=', 'petty_claim.id')))).orderBy('seq').execute();
    const requested = issues.filter((i) => i.status === 'REQUESTED');
    return {
      balance: BigInt(r.bal), spent: net, used: pct(net, issue), openEntries: r.open, withoutBills: r.nobill, first: r.first, last: r.last,
      due: pct(net, issue) >= f.refill_pct, waiting, approvedToApply: approved, requested, everIssued: issues.length > 0,
    };
  }
  private fundView(f: Awaited<ReturnType<PettyService['fund']>>, p: Awaited<ReturnType<PettyService['position']>>, userId: string) {
    const cur = f.currency;
    return {
      branchId: f.property_id, branch: f.branch, issueAmount: fmt(f.issue_minor, cur), refillPct: f.refill_pct, keeper: f.keeper, opening: { date: f.opening_date, amount: fmt(f.opening_minor, cur) },
      balance: fmt(p.balance, cur), spentSinceSummary: fmt(p.spent, cur), usedPct: p.used, due: p.due, openEntries: p.openEntries, withoutBills: p.withoutBills,
      waiting: p.waiting ? { id: p.waiting.id, number: claimNo(p.waiting.seq) } : null,
      toApply: p.approvedToApply.map((c) => ({ id: c.id, number: claimNo(c.seq), approvedAt: c.decided_at })),
      requested: p.requested.map((i) => ({ id: i.id, amount: fmt(i.amount_minor, cur), after: i.seq ? claimNo(i.seq) : null, requestedAt: i.requested_at, mine: i.requested_by === userId })),
      firstIssueDue: !p.everIssued,
    };
  }

  // ───────────── what there is ─────────────
  async overview(userId: string) {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      const props = await trx.selectFrom('property').select(['id', 'name', 'currency', 'business_date']).where('status', '!=', 'ARCHIVED').orderBy('name').execute();
      const funds = [];
      for (const p of props.filter((x) => this.scope.allows(sc, x.id))) {
        const f = await trx.selectFrom('petty_fund').select('id').where('property_id', '=', p.id).executeTakeFirst();
        if (!f) { funds.push({ branchId: p.id, branch: p.name, businessDate: p.business_date, setUp: false as const }); continue; }
        const full = await this.fund(trx, p.id);
        funds.push({ ...this.fundView(full, await this.position(trx, full), userId), businessDate: p.business_date, setUp: true as const });
      }
      const waiting = await this.claimRows(trx, sql`c.status = 'SUBMITTED'`);
      return { funds, waiting: waiting.filter((c) => this.scope.allows(sc, c.property_id)).map((c) => this.claimView(c, userId)), ledger: await this.posting.ledger(trx) };
    });
  }

  private claimRows(trx: Trx, where: ReturnType<typeof sql>) {
    return sql<{ id: string; seq: number; property_id: string; branch: string; status: string; spent_minor: string; entry_count: number; first_date: string; last_date: string; balance_minor: string; note: string | null;
      submitted_by: string; submitter: string | null; submitted_at: Date; decided_by: string | null; decider: string | null; decided_at: Date | null; decision_note: string | null; currency: string; issue_status: string | null; issue_minor: string | null; issued_at: Date | null }>`
      SELECT c.id, c.seq, c.property_id, p.name AS branch, c.status, c.spent_minor::text, c.entry_count, c.first_date::text, c.last_date::text, c.balance_minor::text, c.note, c.submitted_by, su.full_name AS submitter, c.submitted_at,
        c.decided_by, du.full_name AS decider, c.decided_at, c.decision_note, f.currency, i.status AS issue_status, i.amount_minor::text AS issue_minor, i.issued_at
      FROM petty_claim c JOIN petty_fund f ON f.tenant_id = c.tenant_id AND f.id = c.fund_id JOIN property p ON p.tenant_id = c.tenant_id AND p.id = c.property_id
        LEFT JOIN staff_user su ON su.tenant_id = c.tenant_id AND su.id = c.submitted_by LEFT JOIN staff_user du ON du.tenant_id = c.tenant_id AND du.id = c.decided_by
        LEFT JOIN petty_issue i ON i.tenant_id = c.tenant_id AND i.claim_id = c.id
      WHERE ${where} ORDER BY c.seq DESC`.execute(trx).then((r) => r.rows);
  }
  private claimView(c: Awaited<ReturnType<PettyService['claimRows']>>[number], userId: string) {
    return {
      id: c.id, number: claimNo(c.seq), branchId: c.property_id, branch: c.branch, status: c.status, spent: fmt(c.spent_minor, c.currency), count: c.entry_count, from: c.first_date, to: c.last_date,
      balanceWhenSent: fmt(c.balance_minor, c.currency), note: c.note, submittedBy: c.submitter, submittedAt: c.submitted_at, mine: c.submitted_by === userId,
      decidedBy: c.decider, decidedAt: c.decided_at, decisionNote: c.decision_note, nextIssue: c.issue_status ? { status: c.issue_status, amount: fmt(c.issue_minor!, c.currency), issuedAt: c.issued_at } : null,
    };
  }

  /** One summary as the approver sees it: every expense with its bills, the totals by category, and where the fund stands. */
  async claim(userId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const c = (await this.claimRows(trx, sql`c.id = ${id}`))[0]; if (!c) throw err(404, 'NOT_FOUND', 'No such summary');
      await this.scope.assert('books.view', [c.property_id]);
      const f = await this.fund(trx, c.property_id);
      const entries = await this.entryRows(trx, sql`e.petty_claim_id = ${id}`);
      const files = await this.filesOf(trx, entries.map((e) => e.id));
      const byCat = new Map<string, bigint>();
      for (const e of entries) if (!e.voided_at && e.kind === 'EXPENSE') byCat.set(e.category ?? '', (byCat.get(e.category ?? '') ?? 0n) + BigInt(e.amount_minor));
      return {
        ...this.claimView(c, userId), issueAmount: fmt(f.issue_minor, f.currency), refillPct: f.refill_pct, usedPct: pct(BigInt(c.spent_minor), BigInt(f.issue_minor)),
        entries: entries.map((e) => ({ ...this.entryView(e, f.currency), files: files.get(e.id) ?? [] })),
        categories: [...byCat.entries()].sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([k, v]) => ({ category: k || null, amount: fmt(v, f.currency) })),
      };
    });
  }

  private entryRows(trx: Trx, where: ReturnType<typeof sql>) {
    return sql<{ id: string; seq: number; entry_date: string; direction: 'IN' | 'OUT'; kind: string; amount_minor: string; party: string; category: string | null; purpose: string; reference: string | null; no_bill_reason: string | null;
      voided_at: Date | null; void_reason: string | null; petty_claim_id: string | null; claim_seq: number | null; claim_status: string | null; by: string | null; files: number; issue_id: string | null; transfer_id: string | null; created_at: Date }>`
      SELECT e.id, e.seq, e.entry_date::text, e.direction, e.kind, e.amount_minor::text, e.party, e.category, e.purpose, e.reference, e.no_bill_reason, e.voided_at, e.void_reason, e.petty_claim_id, c.seq AS claim_seq, c.status AS claim_status,
        u.full_name AS by, (SELECT count(*) FROM finance_attachment a WHERE a.tenant_id = e.tenant_id AND a.owner_type = 'BOOK_ENTRY' AND a.owner_id = e.id AND a.removed_at IS NULL)::int AS files,
        (SELECT i.id FROM petty_issue i WHERE i.tenant_id = e.tenant_id AND i.entry_id = e.id) AS issue_id, e.transfer_id, e.created_at
      FROM book_entry e LEFT JOIN petty_claim c ON c.tenant_id = e.tenant_id AND c.id = e.petty_claim_id LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.created_by
      WHERE e.book = 'PETTY' AND ${where} ORDER BY e.entry_date, e.created_at, e.seq`.execute(trx).then((r) => r.rows);
  }
  private entryView(e: Awaited<ReturnType<PettyService['entryRows']>>[number], cur: string) {
    return {
      id: e.id, number: number('PETTY', e.seq), date: e.entry_date, kind: e.kind, issue: !!e.issue_id, issueId: e.issue_id, party: e.party, category: e.category, purpose: e.purpose, reference: e.reference, noBillReason: e.no_bill_reason,
      in: e.direction === 'IN' ? fmt(e.amount_minor, cur) : null, out: e.direction === 'OUT' ? fmt(e.amount_minor, cur) : null, files: e.files, by: e.by,
      voided: e.voided_at ? { at: e.voided_at, reason: e.void_reason } : null, claim: e.claim_seq ? { id: e.petty_claim_id, number: claimNo(e.claim_seq), status: e.claim_status } : null,
    };
  }
  private async filesOf(trx: Trx, ids: string[]) {
    const m = new Map<string, Array<{ id: string; name: string; contentType: string }>>(); if (!ids.length) return m;
    const rows = await trx.selectFrom('finance_attachment').select(['id', 'owner_id', 'original_name', 'content_type']).where('owner_type', '=', 'BOOK_ENTRY').where('owner_id', 'in', ids).where('removed_at', 'is', null).orderBy('uploaded_at').execute();
    for (const r of rows) m.set(r.owner_id, [...(m.get(r.owner_id) ?? []), { id: r.id, name: r.original_name, contentType: r.content_type }]);
    return m;
  }

  /** The petty cash book of one branch for a period: opening, every receipt and payment with its bills, the balance after each, and the closing; the totals by category; and its summaries. */
  async book(userId: string, branchId: string, q: z.infer<typeof BookQ>) {
    if (q.to < q.from) throw err(400, 'VALIDATION_FAILED', 'The end date is before the start date');
    await this.scope.assert('books.view', [branchId]);
    return this.tdb.tx(async (trx) => {
      const f = await this.fund(trx, branchId); const cur = f.currency;
      const start = f.opening_date > q.from ? f.opening_date : q.from;
      const before = BigInt((await sql<{ s: string }>`SELECT coalesce(sum(CASE WHEN direction = 'IN' THEN amount_minor ELSE -amount_minor END), 0)::text AS s FROM book_entry
        WHERE book = 'PETTY' AND property_id = ${branchId} AND voided_at IS NULL AND entry_date >= ${f.opening_date} AND entry_date < ${start}`.execute(trx)).rows[0]!.s);
      const opening = BigInt(f.opening_minor) + before;
      const rows = await this.entryRows(trx, sql`e.property_id = ${branchId} AND e.entry_date >= ${start} AND e.entry_date <= ${q.to}`);
      const files = await this.filesOf(trx, rows.map((e) => e.id));
      let run = opening; let issued = 0n; let other = 0n; let paid = 0n; const byCat = new Map<string, bigint>();
      const lines = rows.map((e) => {
        const a = BigInt(e.amount_minor); const live = !e.voided_at;
        if (live) { if (e.direction === 'IN') { run += a; if (e.kind === 'TRANSFER') issued += a; else other += a; } else { run -= a; paid += a; byCat.set(e.category ?? '', (byCat.get(e.category ?? '') ?? 0n) + a); } }
        return { ...this.entryView(e, cur), balance: live ? fmt(run, cur) : null, bills: files.get(e.id) ?? [] };
      });
      const led = await this.posting.info(trx, rows.map((e) => ({ id: e.id, transfer_id: e.transfer_id, date: e.entry_date, voided: !!e.voided_at })));
      for (const l of lines) Object.assign(l, { ledger: led.get(l.id) ?? null });
      const claims = await this.claimRows(trx, sql`c.property_id = ${branchId}`);
      const p = await this.position(trx, f);
      return {
        fund: { ...this.fundView(f, p, userId), setUp: true as const }, from: q.from, to: q.to, startsOn: f.opening_date, currency: cur,
        opening: fmt(opening, cur), issued: fmt(issued, cur), otherReceipts: fmt(other, cur), paid: fmt(paid, cur), closing: fmt(run, cur), lines,
        categories: [...byCat.entries()].sort((a, b) => (b[1] > a[1] ? 1 : -1)).map(([k, v]) => ({ category: k || null, amount: fmt(v, cur) })),
        claims: claims.map((c) => this.claimView(c, userId)),
      };
    });
  }

  // ───────────── setting up ─────────────
  /** The sum issued each time, the share spent before the next is applied for, who keeps it, and what was already in hand. Head office decides these. */
  async setFund(userId: string, branchId: string, i: z.infer<typeof FundIn>) {
    await this.scope.requireAll('books.record', 'Setting up a branch’s petty cash');
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['id', 'currency']).where('id', '=', branchId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such branch');
      const issue = Money.parse(i.issueAmount, p.currency).minor; if (issue <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount issued must be more than zero');
      const opening = Money.parse(i.openingBalance, p.currency).minor;
      const early = await trx.selectFrom('book_entry').select('seq').where('book', '=', 'PETTY').where('property_id', '=', branchId).where('voided_at', 'is', null).where('entry_date', '<', i.openingDate).executeTakeFirst();
      if (early) throw err(409, 'ENTRIES_BEFORE_START', `Entry ${number('PETTY', early.seq)} is dated before ${i.openingDate}; it would stop counting. Choose an earlier date.`);
      const was = await trx.selectFrom('petty_fund').selectAll().where('property_id', '=', branchId).executeTakeFirst();
      const v = { issue_minor: issue.toString(), refill_pct: i.refillPct, keeper: i.keeper ?? null, opening_minor: opening.toString(), opening_date: i.openingDate };
      if (was) await trx.updateTable('petty_fund').set({ ...v, updated_by: userId, updated_at: sql`now()` } as never).where('id', '=', was.id).execute();
      else await trx.insertInto('petty_fund').values({ tenant_id: currentTenant().tenantId, property_id: branchId, currency: p.currency, created_by: userId, ...v } as never).execute();
      await this.audit.record(trx, { action: 'petty.fund.set', resourceType: 'petty_fund', resourceId: branchId, propertyId: branchId, before: was ? { issue: fmt(was.issue_minor, was.currency).amount, refillPct: was.refill_pct, opening: fmt(was.opening_minor, was.currency).amount, openingDate: was.opening_date } : undefined, after: i });
      return { set: true };
    });
  }

  // ───────────── the branch ─────────────
  async record(userId: string, i: z.infer<typeof EntryIn>) {
    await this.scope.assert('pettycash.keep', [i.branchId]);
    return this.tdb.tx(async (trx) => {
      const f = await this.fund(trx, i.branchId); await this.books.checkDate(trx, i.date, f.opening_date);
      const minor = Money.parse(i.amount, f.currency).minor; if (minor <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (i.kind === 'EXPENSE') {
        const p = await this.position(trx, f);
        if (minor > p.balance) throw err(409, 'PETTY_SHORT', `Only ${fmt(p.balance, f.currency).amount} is left in petty cash. Apply for the next issue, or pay this another way.`);
      }
      const gl = await this.posting.accountFor(trx, i.kind, i.date, i.ledgerAccountId, i.category);
      const seq = await this.books.nextSeq(trx, 'PETTY');
      const r = await trx.insertInto('book_entry').values({
        tenant_id: currentTenant().tenantId, seq, book: 'PETTY', payment_account_id: null, property_id: i.branchId, direction: i.kind === 'EXPENSE' ? 'OUT' : 'IN', kind: i.kind, entry_date: i.date, amount_minor: minor.toString(),
        currency: f.currency, party: i.party, category: i.category ?? null, purpose: i.purpose, reference: i.reference ?? null, no_bill_reason: i.kind === 'EXPENSE' ? i.noBillReason ?? null : null, gl_account_id: gl, created_by: userId,
      } as never).returning('id').executeTakeFirstOrThrow();
      await this.posting.onEntry(trx, r.id);
      await this.audit.record(trx, { action: 'petty.entry.add', resourceType: 'book_entry', resourceId: r.id, propertyId: i.branchId, after: { number: number('PETTY', seq), kind: i.kind, amount: i.amount, party: i.party, date: i.date, noBill: i.noBillReason ?? null } });
      return { id: r.id, number: number('PETTY', seq) };
    });
  }

  /** A wrong entry is voided with a reason while it is still open; once it is in a summary that was sent, it waits for the summary to come back. */
  async void(userId: string, id: string, i: z.infer<typeof VoidIn>) {
    return this.tdb.tx(async (trx) => {
      const e = await trx.selectFrom('book_entry').selectAll().where('id', '=', id).where('book', '=', 'PETTY').forUpdate().executeTakeFirst(); if (!e) throw err(404, 'NOT_FOUND', 'No such entry');
      await this.scope.assert('pettycash.keep', [e.property_id]);
      if (e.voided_at) throw err(409, 'ALREADY_VOIDED', 'This entry is already voided');
      if (e.kind === 'TRANSFER') throw err(409, 'PETTY_ISSUE', 'This is an issue of petty cash; finance undoes it');
      if (e.petty_claim_id) throw err(409, 'IN_SUMMARY', 'This entry is in a summary that was sent for approval. Ask for it to be sent back to correct it.');
      await trx.updateTable('book_entry').set({ voided_by: userId, voided_at: sql`now()`, void_reason: i.reason } as never).where('id', '=', id).execute();
      await this.posting.onVoid(trx, e, i.reason);
      await this.audit.record(trx, { action: 'petty.entry.void', resourceType: 'book_entry', resourceId: id, propertyId: e.property_id ?? undefined, before: { number: number('PETTY', e.seq), amount: fmt(e.amount_minor, e.currency).amount }, after: { reason: i.reason } });
      return { voided: number('PETTY', e.seq) };
    });
  }

  /** The summary of what was spent since the last one, sent for approval once the refill point (80%) is reached. Every expense needs its bill, or a reason why there is none. */
  async submit(userId: string, i: z.infer<typeof ClaimIn>) {
    await this.scope.assert('pettycash.keep', [i.branchId]);
    return this.tdb.tx(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`petty:${currentTenant().tenantId}:${i.branchId}`}))`.execute(trx);
      const f = await this.fund(trx, i.branchId); const p = await this.position(trx, f);
      if (p.waiting) throw err(409, 'SUMMARY_WAITING', `Summary ${claimNo(p.waiting.seq)} is still waiting for approval`);
      if (p.openEntries === 0) throw err(409, 'NOTHING_TO_SUMMARISE', 'There are no expenses since the last summary');
      if (!p.due) throw err(409, 'NOT_YET_DUE', `${p.used}% of ${fmt(f.issue_minor, f.currency).amount} is spent. The summary can be sent once ${f.refill_pct}% is spent.`);
      if (p.withoutBills > 0) {
        const miss = await sql<{ seq: number }>`SELECT e.seq FROM book_entry e WHERE e.book = 'PETTY' AND e.property_id = ${i.branchId} AND e.petty_claim_id IS NULL AND e.voided_at IS NULL AND e.kind = 'EXPENSE' AND e.no_bill_reason IS NULL
          AND NOT EXISTS (SELECT 1 FROM finance_attachment a WHERE a.tenant_id = e.tenant_id AND a.owner_type = 'BOOK_ENTRY' AND a.owner_id = e.id AND a.removed_at IS NULL) ORDER BY e.seq`.execute(trx);
        throw err(409, 'BILLS_MISSING', `Add the bill to ${miss.rows.map((x) => number('PETTY', x.seq)).join(', ')}, or say why there is none, before sending the summary`);
      }
      const seq = Number((await trx.selectFrom('petty_claim').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const c = await trx.insertInto('petty_claim').values({
        tenant_id: currentTenant().tenantId, seq, fund_id: f.id, property_id: i.branchId, spent_minor: p.spent.toString(), entry_count: p.openEntries, first_date: p.first!, last_date: p.last!, balance_minor: p.balance.toString(), note: i.note ?? null, submitted_by: userId,
      } as never).returning('id').executeTakeFirstOrThrow();
      // the open entries (not issues, not voided ones: those stay where they are) go into it
      await sql`UPDATE book_entry SET petty_claim_id = ${c.id} WHERE book = 'PETTY' AND property_id = ${i.branchId} AND petty_claim_id IS NULL AND kind <> 'TRANSFER' AND voided_at IS NULL AND entry_date >= ${f.opening_date}`.execute(trx);
      await this.audit.record(trx, { action: 'petty.claim.submit', resourceType: 'petty_claim', resourceId: c.id, propertyId: i.branchId, after: { number: claimNo(seq), spent: fmt(p.spent, f.currency).amount, entries: p.openEntries, usedPct: p.used } });
      return { id: c.id, number: claimNo(seq) };
    });
  }

  /** The CEO's decision. Approving lets the branch apply for the next issue; sending back (with the reason) returns the expenses to the branch to correct and send again. */
  async decide(userId: string, id: string, i: z.infer<typeof DecideIn>) {
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('petty_claim').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(); if (!c) throw err(404, 'NOT_FOUND', 'No such summary');
      await this.scope.assert('pettycash.approve', [c.property_id]);
      if (c.status !== 'SUBMITTED') throw err(409, 'ALREADY_DECIDED', 'This summary has already been decided');
      if (c.submitted_by === userId) throw err(403, 'OWN_SUMMARY', 'The person who sent a summary cannot approve it');
      if (!i.approve && (!i.note || i.note.length < 3)) throw err(400, 'REASON_REQUIRED', 'Say what needs correcting');
      await trx.updateTable('petty_claim').set({ status: i.approve ? 'APPROVED' : 'RETURNED', decided_by: userId, decided_at: sql`now()`, decision_note: i.note ?? null } as never).where('id', '=', id).execute();
      if (!i.approve) await trx.updateTable('book_entry').set({ petty_claim_id: null } as never).where('petty_claim_id', '=', id).execute();
      await this.audit.record(trx, { action: i.approve ? 'petty.claim.approve' : 'petty.claim.return', resourceType: 'petty_claim', resourceId: id, propertyId: c.property_id, after: { number: claimNo(c.seq), note: i.note ?? null } });
      return { status: i.approve ? 'APPROVED' : 'RETURNED' };
    });
  }

  /** After the summary is approved, the branch applies for the next issue: the fund's fixed sum. */
  async apply(userId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('petty_claim').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(); if (!c) throw err(404, 'NOT_FOUND', 'No such summary');
      await this.scope.assert('pettycash.keep', [c.property_id]);
      if (c.status !== 'APPROVED') throw err(409, 'NOT_APPROVED', 'The next petty cash can be applied for once this summary is approved');
      if (await trx.selectFrom('petty_issue').select('id').where('claim_id', '=', id).executeTakeFirst()) throw err(409, 'ALREADY_APPLIED', 'The next petty cash has already been applied for');
      const f = await trx.selectFrom('petty_fund').selectAll().where('id', '=', c.fund_id).executeTakeFirstOrThrow();
      const r = await trx.insertInto('petty_issue').values({ tenant_id: currentTenant().tenantId, fund_id: f.id, property_id: c.property_id, claim_id: id, status: 'REQUESTED', amount_minor: f.issue_minor, requested_by: userId, requested_at: sql`now()` } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'petty.issue.apply', resourceType: 'petty_issue', resourceId: r.id, propertyId: c.property_id, after: { after: claimNo(c.seq), amount: fmt(f.issue_minor, f.currency).amount } });
      return { id: r.id, amount: fmt(f.issue_minor, f.currency) };
    });
  }

  // ───────────── finance ─────────────
  /** Finance pays an issue: the first one for a new fund, or one the branch applied for after an approved summary. It is a receipt in petty cash and a payment out of the book it came from: a Bank Book, the branch's Cash Book, head office's or a cash account's. */
  async issue(userId: string, i: z.infer<typeof IssueIn>) {
    await this.scope.assert('books.record', [i.branchId]);
    if (i.source === 'HEAD_OFFICE_CASH') await this.scope.requireAll('books.record', 'Cash from head office');
    if (i.source === 'BANK' && !i.accountId) throw err(400, 'VALIDATION_FAILED', 'Choose the bank account it was paid from');
    if (i.source === 'CASH_ACCOUNT' && !i.cashAccountId) throw err(400, 'VALIDATION_FAILED', 'Choose the cash account it was paid from');
    return this.tdb.tx(async (trx) => {
      if (i.source === 'CASH_ACCOUNT') await this.books.assertCashAccount(trx, 'books.record', i.cashAccountId!);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`petty:${currentTenant().tenantId}:${i.branchId}`}))`.execute(trx);
      const f = await this.fund(trx, i.branchId); const cur = f.currency;
      let req: { id: string; amount_minor: string; claim_id: string | null; requested_by: string | null } | undefined;
      if (i.issueId) {
        req = await trx.selectFrom('petty_issue').select(['id', 'amount_minor', 'claim_id', 'requested_by']).where('id', '=', i.issueId).where('fund_id', '=', f.id).where('status', '=', 'REQUESTED').executeTakeFirst();
        if (!req) throw err(404, 'NOT_FOUND', 'No such request for petty cash');
        if (req.requested_by === userId) throw err(403, 'SELF_ISSUE', 'Whoever applied for the petty cash cannot also record it as paid');
      } else if (await trx.selectFrom('petty_issue').select('id').where('fund_id', '=', f.id).executeTakeFirst()) {
        throw err(409, 'NEEDS_APPROVED_SUMMARY', 'The next petty cash is issued after the branch’s summary is approved and the branch applies for it');
      }
      const minor = i.amount ? Money.parse(i.amount, cur).minor : req ? BigInt(req.amount_minor) : BigInt(f.issue_minor);
      if (minor <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      await this.books.checkDate(trx, i.date, f.opening_date);
      // where the money came from: a bank account, the branch's cash, head office's cash or a cash account's (each with its own Cash Book)
      const src = i.source === 'BANK' ? await this.books.side(trx, { book: 'BANK', accountId: i.accountId, branchId: i.branchId })
        : i.source === 'CASH_ACCOUNT' ? await this.books.side(trx, { book: 'CASH', cashAccountId: i.cashAccountId, branchId: i.branchId })
        : await this.books.side(trx, i.source === 'BRANCH_CASH' ? { book: 'CASH', branchId: i.branchId } : { book: 'CASH', headOffice: true });
      if (src.currency !== cur) throw err(400, 'CURRENCY_MISMATCH', 'Both books must be in the same currency');
      await this.books.checkDate(trx, i.date, src.startsOn);
      const tid = (await sql<{ id: string }>`SELECT gen_random_uuid()::text AS id`.execute(trx)).rows[0]!.id;
      const after = req?.claim_id ? await trx.selectFrom('petty_claim').select('seq').where('id', '=', req.claim_id).executeTakeFirst() : undefined;
      const purpose = after ? `Petty cash issue after summary ${claimNo(after.seq)}` : 'First petty cash issue';
      const t = currentTenant().tenantId;
      const pseq = await this.books.nextSeq(trx, 'PETTY');
      const pe = await trx.insertInto('book_entry').values({ tenant_id: t, seq: pseq, book: 'PETTY', payment_account_id: null, property_id: i.branchId, direction: 'IN', kind: 'TRANSFER', entry_date: i.date, amount_minor: minor.toString(), currency: cur,
        party: src.label.slice(0, 120), category: null, purpose, reference: i.reference ?? null, transfer_id: tid, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      {
        const sseq = await this.books.nextSeq(trx, src.book);
        const ho = src.book === 'CASH' && src.branchId === null;                       // head office's cash: its own book, no branch
        await trx.insertInto('book_entry').values({ tenant_id: t, seq: sseq, book: src.book, payment_account_id: src.accountId, property_id: ho ? null : i.branchId, cash_account_id: src.cashAccountId, direction: 'OUT', kind: 'TRANSFER', entry_date: i.date, amount_minor: minor.toString(), currency: cur,
          party: `Petty cash · ${f.branch}`.slice(0, 120), category: null, purpose, reference: i.reference ?? null, transfer_id: tid, created_by: userId } as never).execute();
      }
      const set = { status: 'ISSUED', amount_minor: minor.toString(), source: i.source, payment_account_id: i.source === 'BANK' ? i.accountId! : null, cash_account_id: src.cashAccountId, entry_id: pe.id, issued_by: userId, issued_at: sql`now()` };
      const id = req ? (await trx.updateTable('petty_issue').set(set as never).where('id', '=', req.id).returning('id').executeTakeFirstOrThrow()).id
        : (await trx.insertInto('petty_issue').values({ tenant_id: t, fund_id: f.id, property_id: i.branchId, claim_id: null, ...set } as never).returning('id').executeTakeFirstOrThrow()).id;
      await this.posting.onTransfer(trx, tid);
      await this.audit.record(trx, { action: 'petty.issue', resourceType: 'petty_issue', resourceId: id, propertyId: i.branchId, after: { amount: fmt(minor, cur).amount, source: i.source, account: i.accountId ?? src.cashAccountId, date: i.date, entry: number('PETTY', pseq) } });
      return { id, entry: number('PETTY', pseq), amount: fmt(minor, cur) };
    });
  }

  /** An issue recorded by mistake is undone: both sides are voided and the request is open again, to be issued correctly. */
  async undoIssue(userId: string, id: string, i: z.infer<typeof VoidIn>) {
    return this.tdb.tx(async (trx) => {
      const x = await trx.selectFrom('petty_issue').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(); if (!x || x.status !== 'ISSUED') throw err(404, 'NOT_FOUND', 'No such issue');
      await this.scope.assert('books.record', [x.property_id]);
      await this.books.openCashAccounts(trx, [x.cash_account_id]);                     // the money would go back into a cash account: never a closed one
      const e = await trx.selectFrom('book_entry').select(['transfer_id']).where('id', '=', x.entry_id!).executeTakeFirstOrThrow();
      const p = await this.position(trx, await this.fund(trx, x.property_id));
      if (p.balance < BigInt(x.amount_minor)) throw err(409, 'ISSUE_SPENT', 'Part of this issue has already been spent, so it cannot be undone');
      await trx.updateTable('book_entry').set({ voided_by: userId, voided_at: sql`now()`, void_reason: i.reason } as never).where('transfer_id', '=', e.transfer_id!).where('voided_at', 'is', null).execute();
      await this.posting.onVoid(trx, { id: x.entry_id!, transfer_id: e.transfer_id, property_id: x.property_id }, i.reason);
      await trx.updateTable('petty_issue').set({ status: 'REQUESTED', source: null, payment_account_id: null, cash_account_id: null, entry_id: null, issued_by: null, issued_at: null, ...(x.requested_at ? {} : { requested_by: userId, requested_at: sql`now()` }) } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'petty.issue.undo', resourceType: 'petty_issue', resourceId: id, propertyId: x.property_id, after: { reason: i.reason } });
      return { undone: true };
    });
  }
}

const id = () => new ParseUUIDPipe();
@Controller('v1/petty')
export class PettyController {
  constructor(@Inject(PettyService) private readonly svc: PettyService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('books.view', ANY) overview() { return this.svc.overview(this.me()); }
  @Get('funds/:branchId') @RequirePermission('books.view', ANY) book(@Param('branchId', id()) b: string, @Query() q: unknown) { return this.svc.book(this.me(), b, parse(BookQ, q)); }
  @Put('funds/:branchId') @RequirePermission('books.record', ANY) setFund(@Param('branchId', id()) b: string, @Body() body: unknown) { return this.svc.setFund(this.me(), b, parse(FundIn, body)); }
  @Post('entries') @RequirePermission('pettycash.keep', ANY) record(@Body() b: unknown) { return this.svc.record(this.me(), parse(EntryIn, b)); }
  @Post('entries/:id/void') @HttpCode(200) @RequirePermission('pettycash.keep', ANY) void(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.void(this.me(), x, parse(VoidIn, b)); }
  @Post('claims') @RequirePermission('pettycash.keep', ANY) submit(@Body() b: unknown) { return this.svc.submit(this.me(), parse(ClaimIn, b)); }
  @Get('claims/:id') @RequirePermission('books.view', ANY) claim(@Param('id', id()) x: string) { return this.svc.claim(this.me(), x); }
  @Post('claims/:id/decide') @HttpCode(200) @RequirePermission('pettycash.approve', ANY) decide(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.decide(this.me(), x, parse(DecideIn, b)); }
  @Post('claims/:id/apply') @RequirePermission('pettycash.keep', ANY) apply(@Param('id', id()) x: string) { return this.svc.apply(this.me(), x); }
  @Post('issues') @RequirePermission('books.record', ANY) issue(@Body() b: unknown) { return this.svc.issue(this.me(), parse(IssueIn, b)); }
  @Post('issues/:id/undo') @HttpCode(200) @RequirePermission('books.record', ANY) undo(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.undoIssue(this.me(), x, parse(VoidIn, b)); }
}
