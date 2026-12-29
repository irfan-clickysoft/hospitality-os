import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { BookPostingService } from '../finance/book-posting.js';
import { BooksService } from '../finance/books.js';
import { FinanceService } from '../finance/finance.js';
import { FinanceScope, type Scope } from '../finance/scope.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01').refine((v) => { const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; }, 'That date does not exist');
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount like 5000');
const From = z.discriminatedUnion('book', [z.object({ book: z.literal('BANK'), accountId: uuid }).strict(), z.object({ book: z.literal('CASH'), cashAccountId: uuid.optional() }).strict()]);
const common = { employeeId: uuid, amount, date, note: z.string().trim().max(200).optional(), reference: z.string().trim().max(80).optional() };
/** `from` left out of an advance: it was given before this register was started, so no money moves now. */
const GiveIn = z.object({ ...common, from: From.optional(), monthly: amount.nullish() }).strict();
const RepayIn = z.object({ ...common, into: From }).strict();
const PlanIn = z.object({ monthly: amount.nullable() }).strict();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const number = (seq: number) => `ADV-${String(seq).padStart(4, '0')}`;

/** Pay runs and advances change what someone owes, so they take turns. */
export const payrollLock = (trx: Trx) => sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll_run:${currentTenant().tenantId}`}))`.execute(trx);
/** What each person still owes: given, less paid back, less what live pay runs take off (approved or not yet). One run can be left out, to see what it may take. */
export async function owing(trx: Trx, exceptRun: string | null, employeeId?: string): Promise<Map<string, bigint>> {
  const one = (col: string) => (employeeId ? sql`AND ${sql.raw(col)} = ${employeeId}` : sql``);
  const rows = await sql<{ e: string; n: string }>`SELECT e, sum(n)::text AS n FROM (
      SELECT a.employee_id AS e, CASE WHEN a.kind = 'REPAID' THEN -a.amount_minor ELSE a.amount_minor END AS n FROM payroll_advance a WHERE a.undone_at IS NULL ${one('a.employee_id')}
      UNION ALL SELECT l.employee_id, -l.advance_minor FROM payroll_line l WHERE l.live AND l.advance_minor > 0 AND l.run_id IS DISTINCT FROM ${exceptRun}::uuid ${one('l.employee_id')}) x GROUP BY e`.execute(trx);
  return new Map(rows.rows.map((r) => [r.e, BigInt(r.n)]));
}

/**
 * Money given to staff ahead of their pay. It is not a cost: it is owed back, so in the ledger it sits in Staff Advances until a pay run takes it off or the
 * person hands it back. Like salaries, it is in the Bank Book or Cash Book without the person's name.
 */
@Injectable()
export class PayrollAdvancesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(FinanceScope) private readonly scope: FinanceScope, @Inject(BooksService) private readonly books: BooksService, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  /** Everyone who ever had an advance, those who still owe first. */
  async list() {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency; const f = (v: string | bigint) => this.dec(v, cur);
      const rows = (await sql<{ id: string; seq: number; name: string; job: string; property_id: string; branch: string; left: boolean; monthly: string | null; given: string; repaid: string; taken: string; planned: string }>`
        SELECT e.id, e.seq, e.full_name AS name, e.job_title AS job, e.property_id, p.name AS branch, coalesce(e.left_on < p.business_date, false) AS left, e.advance_monthly_minor::text AS monthly, a.given::text, a.repaid::text, coalesce(l.taken, 0)::text AS taken, coalesce(l.planned, 0)::text AS planned
        FROM payroll_employee e JOIN property p ON p.tenant_id = e.tenant_id AND p.id = e.property_id
        JOIN (SELECT tenant_id, employee_id, coalesce(sum(amount_minor) FILTER (WHERE kind <> 'REPAID' AND undone_at IS NULL), 0) AS given, coalesce(sum(amount_minor) FILTER (WHERE kind = 'REPAID' AND undone_at IS NULL), 0) AS repaid FROM payroll_advance GROUP BY 1, 2) a ON a.tenant_id = e.tenant_id AND a.employee_id = e.id
        LEFT JOIN (SELECT x.tenant_id, x.employee_id, sum(x.advance_minor) FILTER (WHERE r.status = 'APPROVED') AS taken, sum(x.advance_minor) FILTER (WHERE r.status <> 'APPROVED') AS planned FROM payroll_line x JOIN payroll_run r ON r.tenant_id = x.tenant_id AND r.id = x.run_id WHERE x.live GROUP BY 1, 2) l ON l.tenant_id = e.tenant_id AND l.employee_id = e.id
        WHERE true ${this.scope.filter(sc, 'e.property_id')} ORDER BY e.full_name, e.seq`.execute(trx)).rows;
      const items = rows.map((r) => ({ r, owed: BigInt(r.given) - BigInt(r.repaid) - BigInt(r.taken) }));
      return {
        currency: cur, total: f(items.reduce((t, x) => t + x.owed, 0n)),
        items: items.sort((a, b) => Number(b.owed > 0n) - Number(a.owed > 0n)).map(({ r, owed }) => ({ employeeId: r.id, number: `EMP-${String(r.seq).padStart(4, '0')}`, name: r.name, jobTitle: r.job, branchId: r.property_id, branch: r.branch, left: r.left, monthly: r.monthly ? f(r.monthly) : null, given: f(r.given), back: f(BigInt(r.repaid) + BigInt(r.taken)), planned: f(r.planned), owed: f(owed) })),
      };
    });
  }

  /** One person's advances: every sum given or paid back, and every pay run that took something off. */
  async history(employeeId: string) {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      await this.person(trx, employeeId, sc);
      const rows = (await sql<{ id: string | null; kind: string; no: string; d: string; amount: string; currency: string; entry: string | null; note: string | null; by: string | null; undone: boolean; reason: string | null; waiting: boolean }>`
        SELECT a.id, a.kind, 'ADV-' || lpad(a.seq::text, 4, '0') AS no, a.on_date::text AS d, a.amount_minor::text AS amount, a.currency, CASE WHEN b.id IS NOT NULL THEN (CASE b.book WHEN 'BANK' THEN 'BB-' ELSE 'CB-' END) || lpad(b.seq::text, 4, '0') END AS entry, a.note, u.full_name AS by, a.undone_at IS NOT NULL AS undone, a.undo_reason AS reason,
          EXISTS (SELECT 1 FROM finance_exception x WHERE x.tenant_id = a.tenant_id AND x.status = 'OPEN' AND x.source_module IN ('BOOK_ENTRY','BOOK_VOID') AND x.source_event_id = b.id::text) AS waiting, a.created_at AS at
        FROM payroll_advance a LEFT JOIN book_entry b ON b.tenant_id = a.tenant_id AND b.id = a.book_entry_id LEFT JOIN staff_user u ON u.tenant_id = a.tenant_id AND u.id = a.created_by WHERE a.employee_id = ${employeeId}
        UNION ALL SELECT NULL, CASE r.status WHEN 'APPROVED' THEN 'TAKEN' ELSE 'PLANNED' END, 'PR-' || lpad(r.seq::text, 4, '0'), coalesce(r.cost_date, r.month)::text, l.advance_minor::text, r.currency, NULL, NULL, NULL, false, NULL, false, r.created_at
        FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id WHERE l.employee_id = ${employeeId} AND l.live AND l.advance_minor > 0
        ORDER BY d DESC, at DESC`.execute(trx)).rows;
      return { items: rows.map((r) => ({ id: r.id, kind: r.kind, number: r.no, date: r.d, amount: this.dec(r.amount, r.currency), entry: r.entry, note: r.note, by: r.by, undone: r.undone, reason: r.reason, waiting: r.waiting })) };
    });
  }

  async give(userId: string, i: z.infer<typeof GiveIn>) {
    const { monthly, from, ...rest } = i;
    return this.add(userId, from ? 'GIVEN' : 'OPENING', { ...rest, where: from }, async (trx, e, cur) => { if (monthly !== undefined) await this.setPlan(trx, e.id, monthly, cur); });
  }
  /** Money the person hands back themselves, not through their pay. */
  repay(userId: string, i: z.infer<typeof RepayIn>) { const { into, ...rest } = i; return this.add(userId, 'REPAID', { ...rest, where: into }); }

  private async add(userId: string, kind: 'GIVEN' | 'OPENING' | 'REPAID', i: { employeeId: string; amount: string; date: string; note?: string; reference?: string; where?: z.infer<typeof From> }, then?: (trx: Trx, e: { id: string }, cur: string) => Promise<void>) {
    const sc = await this.scope.of('payroll.prepare');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const e = await this.person(trx, i.employeeId, sc); const cur = (await this.fin.settings(trx)).base_currency;
      const v = Money.parse(i.amount, cur).minor; if (v <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (kind === 'REPAID' && v > ((await owing(trx, null, e.id)).get(e.id) ?? 0n)) throw err(409, 'ADVANCE_TOO_MUCH', 'That is more than this person still owes, counting what a pay run already takes off');
      if (kind !== 'REPAID' && e.left_on && i.date > e.left_on) throw err(409, 'EMPLOYEE_LEFT', `This person's last working day was ${e.left_on}.`);
      await this.books.checkDate(trx, i.date, null);
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM payroll_advance`.execute(trx)).rows[0]!.n; let entry: { id: string; number: string } | null = null;
      if (i.where) {
        await this.scope.assert('books.record', [e.property_id]);
        const from = (await this.posting.ledger(trx))?.from; const gl = from && i.date >= from ? await this.account(trx) : null;
        entry = await this.books.enter(trx, userId, { ...i.where, branchId: e.property_id, kind: kind === 'REPAID' ? 'RECEIPT' : 'EXPENSE', date: i.date, minor: v, currency: cur, party: 'Staff', category: 'Staff Advances', purpose: `${kind === 'REPAID' ? 'Staff advance paid back' : 'Staff advance'}, ${number(seq)}`, reference: i.reference || null, gl });
      }
      const a = await trx.insertInto('payroll_advance').values({ tenant_id: currentTenant().tenantId, seq, employee_id: e.id, property_id: e.property_id, kind, amount_minor: v.toString(), currency: cur, on_date: i.date, book_entry_id: entry?.id ?? null, note: i.note || null, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      await then?.(trx, e, cur);
      await this.log(trx, kind === 'REPAID' ? 'repay' : 'give', a.id, e.property_id, { number: number(seq), employeeId: e.id, kind, date: i.date, ...(entry ? { entry: entry.number } : {}) });
      return { id: a.id, number: number(seq), entry: entry?.number ?? null };
    });
  }

  /** How much each monthly pay run takes off by itself, from the next one prepared or updated. */
  async plan(employeeId: string, i: z.infer<typeof PlanIn>) {
    const sc = await this.scope.of('payroll.prepare');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const e = await this.person(trx, employeeId, sc); await this.setPlan(trx, e.id, i.monthly, (await this.fin.settings(trx)).base_currency);
      await this.log(trx, 'plan', e.id, e.property_id, { employeeId: e.id }); return { saved: true };
    });
  }
  private async setPlan(trx: Trx, id: string, monthly: string | null, cur: string) {
    const v = monthly === null ? 0n : Money.parse(monthly, cur).minor;
    await trx.updateTable('payroll_employee').set({ advance_monthly_minor: v > 0n ? v.toString() : null }).where('id', '=', id).execute();
  }

  /** Entered by mistake: the entry in the book is voided with it. Not when a pay run has already taken it off, as more would then be taken than was given. */
  async undo(userId: string, id: string, reason: string) {
    const sc = await this.scope.of('payroll.prepare');
    return this.tdb.tx(async (trx) => {
      await payrollLock(trx); const a = await trx.selectFrom('payroll_advance').selectAll().where('id', '=', id).executeTakeFirst(); if (!a) throw err(404, 'NOT_FOUND', 'No such advance');
      const e = await this.person(trx, a.employee_id, sc); if (a.undone_at) throw err(409, 'ALREADY_VOIDED', 'This is already undone');
      if (a.kind !== 'REPAID' && ((await owing(trx, null, e.id)).get(e.id) ?? 0n) < BigInt(a.amount_minor)) throw err(409, 'ADVANCE_ALREADY_TAKEN', 'Some of this advance is already paid back or taken off in a pay run. Undo that first.');
      if (a.book_entry_id) { await this.scope.assert('books.record', [a.property_id]); await this.books.voidEntry(trx, userId, { id: a.book_entry_id, property_id: a.property_id }, reason); }
      await trx.updateTable('payroll_advance').set({ undone_by: userId, undone_at: new Date(), undo_reason: reason }).where('id', '=', id).execute();
      await this.log(trx, 'undo', id, a.property_id, { number: number(a.seq), employeeId: e.id, reason }); return { undone: true };
    });
  }

  private dec(v: string | bigint, cur: string) { return Money.ofMinor(BigInt(v), cur.trim()).toDecimalString(); }
  private log(trx: Trx, what: string, id: string, propertyId: string, after: Record<string, unknown>) { return this.audit.record(trx, { action: `payroll.advance.${what}`, resourceType: 'payroll_advance', resourceId: id, propertyId, after }); }   // no amounts
  private async account(trx: Trx) {
    const a = await trx.selectFrom('gl_account').select(['id', 'account_type', 'is_group', 'active']).where('code', '=', '1320').executeTakeFirst();
    if (!a || a.is_group || !a.active || a.account_type !== 'ASSET') throw err(409, 'PAYROLL_ACCOUNTS_NOT_READY', 'The ledger account 1320 is missing or cannot be used. See Payroll, Accounts for payroll.'); return a.id;
  }
  private async person(trx: Trx, id: string, sc: Scope) {
    const e = await trx.selectFrom('payroll_employee').select(['id', 'property_id', sql<string | null>`left_on::text`.as('left_on')]).where('id', '=', id).executeTakeFirst();
    if (!e || !this.scope.allows(sc, e.property_id)) throw err(404, 'NOT_FOUND', 'No such employee'); return e;
  }
}

@Controller('v1/payroll/advances')
export class PayrollAdvancesController {
  constructor(@Inject(PayrollAdvancesService) private readonly svc: PayrollAdvancesService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('payroll.view', ANY) list() { return this.svc.list(); }
  @Post() @RequirePermission('payroll.prepare', ANY) give(@Body() b: unknown) { return this.svc.give(this.me(), parse(GiveIn, b)); }
  @Post('repayments') @RequirePermission('payroll.prepare', ANY) repay(@Body() b: unknown) { return this.svc.repay(this.me(), parse(RepayIn, b)); }
  @Get(':employee') @RequirePermission('payroll.view', ANY) history(@Param('employee', new ParseUUIDPipe()) id: string) { return this.svc.history(id); }
  @Put(':employee/plan') @RequirePermission('payroll.prepare', ANY) plan(@Param('employee', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.plan(id, parse(PlanIn, b)); }
  @Post(':id/undo') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) undo(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.undo(this.me(), id, parse(Reason, b).reason); }
}
