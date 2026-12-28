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
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount like 5000').default('0');
const RunIn = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11'), branchId: uuid.nullish() }).strict();
const LineIn = z.object({ unpaidDays: z.number().min(0).max(30).multipleOf(0.5), overtime: amount, bonus: amount, salesBonus: amount, advance: amount, tax: amount, note: z.string().trim().max(200).nullish() }).strict();
const Decide = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }).strict();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const PayIn = z.object({ lineIds: z.array(uuid).min(1).max(1000), date, from: z.discriminatedUnion('book', [z.object({ book: z.literal('BANK'), accountId: uuid }).strict(), z.object({ book: z.literal('CASH') }).strict()]), reference: z.string().trim().max(80).optional() }).strict();

const number = (seq: number) => `PR-${String(seq).padStart(4, '0')}`;
const lastDay = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);

/** Every month counts as 30 days. The days that do not count because the person had not joined yet, or had already left. */
export function outsideDays(month: string, joinedOn: string, leftOn: string | null): number {
  const end = lastDay(month);
  const upTo = leftOn && leftOn < end ? Math.min(Number(leftOn.slice(8, 10)), 30) : 30;
  const before = joinedOn > `${month}-01` ? Math.min(Number(joinedOn.slice(8, 10)) - 1, 29) : 0;
  return 30 - Math.max(upTo - before, 1);
}
/** The salary for the days that count, to the nearest whole unit of the currency (`unit` minor units), so nobody is owed paisas. */
export function earned(salary: bigint, daysNotPaid: number, unit: bigint): bigint {
  if (daysNotPaid <= 0) return salary;
  const halves = BigInt(60 - Math.round(daysNotPaid * 2)); const by = 60n * unit;
  return ((salary * halves + by / 2n) / by) * unit;
}

interface Person { employee_id: string; property_id: string; joined_on: string; left_on: string | null; salary: string }
interface Run { id: string; seq: number; month: string; property_id: string | null; status: string; currency: string; created_by: string; submitted_by: string | null; cost_date: string | null; voucher_id: string | null }
type Sums = { salaries: bigint; bonus: bigint; sales: bigint; advance: bigint; tax: bigint; net: bigint };

/**
 * The monthly pay run. It takes everyone who worked in the month and what they are paid; someone adds the month's changes; someone else approves it.
 * Approval puts the cost of each branch in the ledger and what is owed in Salaries Payable; a payment takes it out again and is entered in the Bank Book or
 * the branch's Cash Book as one sum per branch, without names, because more people read those books than payroll. An approved run is never edited: it is reversed.
 */
@Injectable()
export class PayrollRunsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(FinanceScope) private readonly scope: FinanceScope, @Inject(BooksService) private readonly books: BooksService, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  // ───────────── reading ─────────────
  async list() {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      const rows = (await sql<{ id: string; seq: number; month: string; property_id: string | null; branch: string | null; status: string; currency: string; people: number; net: string; due: string; unpaid: number; note: string | null }>`
        SELECT r.id, r.seq, to_char(r.month, 'YYYY-MM') AS month, r.property_id, p.name AS branch, r.status, r.currency, r.decision_note AS note, count(l.id)::int AS people, coalesce(sum(l.net_minor), 0)::text AS net,
          coalesce(sum(l.net_minor) FILTER (WHERE l.payment_id IS NULL), 0)::text AS due, count(l.id) FILTER (WHERE l.payment_id IS NULL AND l.net_minor > 0)::int AS unpaid
        FROM payroll_run r LEFT JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id LEFT JOIN payroll_line l ON l.tenant_id = r.tenant_id AND l.run_id = r.id
        GROUP BY r.tenant_id, r.id, p.name ORDER BY r.month DESC, r.seq DESC`.execute(trx)).rows;
      return { items: rows.filter((r) => this.scope.allows(sc, r.property_id)).map((r) => ({ id: r.id, number: number(r.seq), month: r.month, branchId: r.property_id, branch: r.branch, status: r.status, currency: r.currency, people: r.people, net: this.dec(r.net, r.currency), due: r.status === 'APPROVED' ? this.dec(r.due, r.currency) : null, unpaid: r.status === 'APPROVED' ? r.unpaid : 0, note: r.status === 'DRAFT' ? r.note : null })) };
    });
  }

  async get(id: string) {
    const sc = await this.scope.of('payroll.view'); const me = currentTenant().actorId!;
    return this.tdb.tx(async (trx) => {
      const r = await this.one(trx, id, sc, false); const f = (v: string | bigint) => this.dec(v, r.currency);
      const h = (await sql<{ branch: string | null; prepared: string | null; submitted: string | null; decided: string | null; decided_at: Date | null; note: string | null; reason: string | null; voucher_no: string | null }>`
        SELECT p.name AS branch, a.full_name AS prepared, b.full_name AS submitted, c.full_name AS decided, r.decided_at, r.decision_note AS note, r.close_reason AS reason, v.voucher_no FROM payroll_run r
        LEFT JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id LEFT JOIN staff_user a ON a.tenant_id = r.tenant_id AND a.id = r.created_by LEFT JOIN staff_user b ON b.tenant_id = r.tenant_id AND b.id = r.submitted_by
        LEFT JOIN staff_user c ON c.tenant_id = r.tenant_id AND c.id = r.decided_by LEFT JOIN voucher v ON v.tenant_id = r.tenant_id AND v.id = r.voucher_id WHERE r.id = ${id}`.execute(trx)).rows[0]!;
      const lines = (await sql<{ id: string; seq: number; name: string; job: string; method: 'CASH' | 'BANK'; bank: string | null; last4: string | null; property_id: string; branch: string; salary: string; outside: number; unpaid: string; earned: string; overtime: string; bonus: string; sales: string; advance: string; tax: string; net: string; note: string | null; payment_id: string | null }>`
        SELECT l.id, e.seq, e.full_name AS name, e.job_title AS job, e.pay_method AS method, e.bank_name AS bank, e.account_last4 AS last4, l.property_id, p.name AS branch, l.salary_minor::text AS salary, l.outside_days AS outside, l.unpaid_days::text AS unpaid, l.earned_minor::text AS earned,
          l.overtime_minor::text AS overtime, l.bonus_minor::text AS bonus, l.sales_bonus_minor::text AS sales, l.advance_minor::text AS advance, l.tax_minor::text AS tax, l.net_minor::text AS net, l.note, l.payment_id
        FROM payroll_line l JOIN payroll_employee e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id WHERE l.run_id = ${id} ORDER BY p.name, e.full_name, e.seq`.execute(trx)).rows;
      const pays = (await sql<{ id: string; branch: string; book: string; seq: number; d: string; amount: string; account: string | null; reference: string | null; by: string | null; undone: boolean; reason: string | null; people: number; waiting: boolean }>`
        SELECT m.id, EXISTS (SELECT 1 FROM finance_exception x WHERE x.tenant_id = m.tenant_id AND x.status = 'OPEN' AND x.source_module IN ('BOOK_ENTRY','BOOK_VOID') AND x.source_event_id = b.id::text) AS waiting, p.name AS branch, b.book, b.seq, b.entry_date::text AS d, b.amount_minor::text AS amount, a.name AS account, b.reference, u.full_name AS by, m.undone_at IS NOT NULL AS undone, b.void_reason AS reason, (SELECT count(*)::int FROM payroll_line l WHERE l.tenant_id = m.tenant_id AND l.payment_id = m.id) AS people
        FROM payroll_payment m JOIN book_entry b ON b.tenant_id = m.tenant_id AND b.id = m.book_entry_id JOIN property p ON p.tenant_id = m.tenant_id AND p.id = m.property_id LEFT JOIN payment_account a ON a.tenant_id = b.tenant_id AND a.id = b.payment_account_id
        LEFT JOIN staff_user u ON u.tenant_id = m.tenant_id AND u.id = m.created_by WHERE m.run_id = ${id} ORDER BY m.created_at, p.name`.execute(trx)).rows;
      const sum = (k: 'net' | 'earned' | 'overtime' | 'bonus' | 'sales' | 'advance' | 'tax', only = lines) => only.reduce((t, l) => t + BigInt(l[k]), 0n);
      const open = r.status === 'DRAFT' || r.status === 'SUBMITTED'; const mine = await this.hands(trx, r); const branches = [...new Map(lines.map((l) => [l.property_id, l.branch])).entries()];
      return {
        id: r.id, number: number(r.seq), month: r.month, branchId: r.property_id, branch: h.branch, status: r.status, currency: r.currency, preparedBy: h.prepared, submittedBy: h.submitted, decidedBy: h.decided, decidedAt: h.decided_at ? new Date(h.decided_at).toISOString() : null,
        note: h.note, closeReason: h.reason, costDate: r.cost_date, voucher: h.voucher_no, touchedByMe: mine.has(me), outOfDate: open ? (await this.stale(trx, r)).length : 0, notIncluded: open ? (await this.people(trx, r.month, r.property_id, r.id)).filter((p) => !p.in_run).length : 0,
        totals: { salaries: f(sum('earned') + sum('overtime')), bonus: f(sum('bonus') + sum('sales')), deductions: f(sum('advance') + sum('tax')), net: f(sum('net')), due: f(lines.filter((l) => !l.payment_id).reduce((t, l) => t + BigInt(l.net), 0n)) },
        byBranch: branches.map(([bid, name]) => { const of = lines.filter((l) => l.property_id === bid); return { branchId: bid, branch: name, people: of.length, net: f(sum('net', of)) }; }),
        lines: lines.map((l) => ({ id: l.id, number: `EMP-${String(l.seq).padStart(4, '0')}`, name: l.name, jobTitle: l.job, branchId: l.property_id, branch: l.branch, payMethod: l.method, bank: l.bank, accountLast4: l.last4, salary: f(l.salary), outsideDays: l.outside, unpaidDays: Number(l.unpaid), earned: f(l.earned), overtime: f(l.overtime), bonus: f(l.bonus), salesBonus: f(l.sales), advance: f(l.advance), tax: f(l.tax), net: f(l.net), note: l.note, paid: !!l.payment_id })),
        payments: pays.map((p) => ({ id: p.id, branch: p.branch, entry: `${p.book === 'BANK' ? 'BB' : 'CB'}-${String(p.seq).padStart(4, '0')}`, book: p.book, account: p.account, date: p.d, amount: f(p.amount), people: p.people, reference: p.reference, by: p.by, undone: p.undone, reason: p.reason, waiting: p.waiting })),
      };
    });
  }

  // ───────────── preparing ─────────────
  async create(userId: string, i: z.infer<typeof RunIn>) {
    const branch = i.branchId ?? null;
    if (branch) await this.scope.assert('payroll.prepare', [branch]); else await this.scope.requireAll('payroll.prepare', 'A pay run for every branch');
    return this.tdb.tx(async (trx) => {
      if (branch && !(await trx.selectFrom('property').select('id').where('id', '=', branch).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      if (i.month > (await this.today(trx, branch)).slice(0, 7)) throw err(409, 'FUTURE_MONTH', 'That month has not started yet.');
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll_run:${currentTenant().tenantId}`}))`.execute(trx);        // one at a time: the number, and nobody taken twice
      const cur = (await this.fin.settings(trx)).base_currency;
      if (!(await this.people(trx, i.month, branch, null)).length) throw err(409, 'NOBODY_TO_PAY', `Everyone who worked in ${i.month} is already in a pay run, or nobody did.`);
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM payroll_run`.execute(trx)).rows[0]!.n;
      const r = await trx.insertInto('payroll_run').values({ tenant_id: currentTenant().tenantId, seq, month: `${i.month}-01`, property_id: branch, currency: cur, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      const n = await this.fill(trx, { id: r.id, month: i.month, property_id: branch, currency: cur });
      await this.audit.record(trx, { action: 'payroll.run.prepare', resourceType: 'payroll_run', resourceId: r.id, ...(branch ? { propertyId: branch } : {}), after: { number: number(seq), month: i.month, people: n } });
      return { id: r.id, number: number(seq), people: n };
    });
  }

  /** Brings a draft up to date with the employees: new people come in, people who no longer belong go out, changed salaries count. What was typed by hand stays. */
  async refresh(userId: string, id: string) {
    return this.change(id, 'payroll.prepare', ['DRAFT'], async (trx, r) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll_run:${currentTenant().tenantId}`}))`.execute(trx);
      const people = await this.fill(trx, r); await this.log(trx, r, 'refresh', { people, by: userId }); return { people };
    });
  }
  private async fill(trx: Trx, r: { id: string; month: string; property_id: string | null; currency: string }) {
    const now = await this.people(trx, r.month, r.property_id, r.id); const have = new Map((await trx.selectFrom('payroll_line').selectAll().where('run_id', '=', r.id).execute()).map((l) => [l.employee_id, l])); const unit = this.unit(r.currency);
    const gone = [...have.values()].filter((l) => !now.some((p) => p.employee_id === l.employee_id)).map((l) => l.id);
    if (gone.length) await trx.deleteFrom('payroll_line').where('id', 'in', gone).execute();
    for (const p of now) {
      const l = have.get(p.employee_id); const outside = outsideDays(r.month, p.joined_on, p.left_on); const salary = BigInt(p.salary);
      if (!l) { const e = earned(salary, outside, unit); await trx.insertInto('payroll_line').values({ tenant_id: currentTenant().tenantId, run_id: r.id, employee_id: p.employee_id, month: `${r.month}-01`, property_id: p.property_id, salary_minor: salary.toString(), outside_days: outside, earned_minor: e.toString(), net_minor: e.toString() }).execute(); continue; }
      const unpaid = Math.min(Number(l.unpaid_days), 30 - outside); const e = earned(salary, outside + unpaid, unit);
      const net = e + BigInt(l.overtime_minor) + BigInt(l.bonus_minor) + BigInt(l.sales_bonus_minor) - BigInt(l.advance_minor) - BigInt(l.tax_minor);
      if (net < 0n) throw err(409, 'NET_BELOW_ZERO', 'For someone in this pay run the deductions are now more than they earn. Lower the deductions first.');
      await trx.updateTable('payroll_line').set({ property_id: p.property_id, salary_minor: salary.toString(), outside_days: outside, unpaid_days: String(unpaid), earned_minor: e.toString(), net_minor: net.toString() }).where('id', '=', l.id).execute();
    }
    return now.length;
  }

  async setLine(userId: string, id: string, lineId: string, i: z.infer<typeof LineIn>) {
    return this.change(id, 'payroll.prepare', ['DRAFT'], async (trx, r) => {
      const l = await trx.selectFrom('payroll_line').selectAll().where('id', '=', lineId).where('run_id', '=', id).executeTakeFirst(); if (!l) throw err(404, 'NOT_FOUND', 'That person is not in this pay run');
      if (l.outside_days + i.unpaidDays > 30) throw err(400, 'TOO_MANY_DAYS', `Only ${30 - l.outside_days} days of this month count for this person`);
      const m = (v: string) => Money.parse(v, r.currency).minor; const e = earned(BigInt(l.salary_minor), l.outside_days + i.unpaidDays, this.unit(r.currency));
      const v = { overtime: m(i.overtime), bonus: m(i.bonus), sales: m(i.salesBonus), advance: m(i.advance), tax: m(i.tax) }; const net = e + v.overtime + v.bonus + v.sales - v.advance - v.tax;
      if (net < 0n) throw err(400, 'NET_BELOW_ZERO', 'The deductions are more than this person earns this month');
      await trx.updateTable('payroll_line').set({ unpaid_days: String(i.unpaidDays), earned_minor: e.toString(), overtime_minor: v.overtime.toString(), bonus_minor: v.bonus.toString(), sales_bonus_minor: v.sales.toString(), advance_minor: v.advance.toString(), tax_minor: v.tax.toString(), net_minor: net.toString(), note: i.note || null, updated_by: userId }).where('id', '=', lineId).execute();
      await this.log(trx, r, 'line', { employeeId: l.employee_id });
      return { net: this.dec(net, r.currency) };
    });
  }

  async submit(userId: string, id: string) {
    return this.change(id, 'payroll.prepare', ['DRAFT'], async (trx, r) => {
      await this.assertFresh(trx, r); const all = [...(await this.sums(trx, r.id)).values()];
      if (!all.some((s) => s.salaries + s.bonus + s.sales > 0n)) throw err(409, 'NOBODY_TO_PAY', 'There is nothing to pay in this pay run');
      await trx.updateTable('payroll_run').set({ status: 'SUBMITTED', submitted_by: userId, submitted_at: new Date(), decided_by: null, decided_at: null, decision_note: null }).where('id', '=', id).execute();
      await this.log(trx, r, 'submit'); return { status: 'SUBMITTED' };
    });
  }
  async cancel(userId: string, id: string) {
    return this.change(id, 'payroll.prepare', ['DRAFT'], async (trx, r) => { await this.close(trx, r, userId, 'CANCELLED', null); await this.log(trx, r, 'cancel'); return { status: 'CANCELLED' }; });
  }

  // ───────────── deciding ─────────────
  /** Someone who had no hand in the run approves it, which posts the cost, or sends it back with the reason. */
  async decide(userId: string, id: string, i: z.infer<typeof Decide>) {
    return this.change(id, 'payroll.approve', ['SUBMITTED'], async (trx, r) => {
      if ((await this.hands(trx, r)).has(userId)) throw err(403, 'PAYROLL_SELF_APPROVAL', 'You prepared or changed this pay run, so someone else has to decide on it');
      if (!i.approve) {
        if (!i.note) throw err(400, 'NOTE_REQUIRED', 'Say what needs correcting');
        await trx.updateTable('payroll_run').set({ status: 'DRAFT', decided_by: userId, decided_at: new Date(), decision_note: i.note }).where('id', '=', id).execute();
        await this.log(trx, r, 'return', { note: i.note }); return { status: 'DRAFT' };
      }
      await this.assertFresh(trx, r);
      const today = await this.today(trx, r.property_id); const end = lastDay(r.month); const on = today < end ? today : end;     // a month is a cost of that month, but nothing is dated ahead
      const from = (await this.posting.ledger(trx))?.from; const voucher = from && on >= from ? await this.post(trx, r, on, userId) : null;
      await trx.updateTable('payroll_run').set({ status: 'APPROVED', decided_by: userId, decided_at: new Date(), decision_note: i.note ?? null, cost_date: on, voucher_id: voucher }).where('id', '=', id).execute();
      await this.log(trx, r, 'approve', { posted: !!voucher }); return { status: 'APPROVED', posted: !!voucher };
    });
  }
  /** An approved run found to be wrong: taken out of the ledger whole, and the month can be prepared again. Payments are undone first. */
  async reverse(userId: string, id: string, reason: string) {
    return this.change(id, 'payroll.approve', ['APPROVED'], async (trx, r) => {
      if (await trx.selectFrom('payroll_payment').select('id').where('run_id', '=', id).where('undone_at', 'is', null).executeTakeFirst()) throw err(409, 'PAYROLL_HAS_PAYMENTS', 'Some of this pay run is already paid. Undo those payments first.');
      if (r.voucher_id) {
        const lines = await trx.selectFrom('voucher_line').select(['account_id', 'property_id', 'debit_minor', 'credit_minor', 'description']).where('voucher_id', '=', r.voucher_id).orderBy('line_no').execute();
        await this.fin.postSystem(trx, { type: 'JV', date: r.cost_date!, userId, narration: `Reversal of payroll ${number(r.seq)}: ${reason}`, module: 'PAYROLL_REVERSAL', eventId: r.id, lines: lines.map((l) => ({ accountId: l.account_id, propertyId: l.property_id, debit: BigInt(l.credit_minor), credit: BigInt(l.debit_minor), description: l.description, reference: number(r.seq) })) });
      }
      await this.close(trx, r, userId, 'REVERSED', reason); await this.log(trx, r, 'reverse', { reason }); return { status: 'REVERSED' };
    });
  }

  // ───────────── paying ─────────────
  /** Marks people as paid: one entry per branch in the Bank Book, or in each branch's own Cash Book. */
  async pay(userId: string, id: string, i: z.infer<typeof PayIn>) {
    return this.change(id, 'payroll.prepare', ['APPROVED'], async (trx, r) => {
      const ids = [...new Set(i.lineIds)]; const lines = await trx.selectFrom('payroll_line').select(['id', 'property_id', 'net_minor', 'payment_id']).where('run_id', '=', id).where('id', 'in', ids).execute();
      if (lines.length !== ids.length) throw err(404, 'NOT_FOUND', 'Someone chosen is not in this pay run');
      if (lines.some((l) => l.payment_id)) throw err(409, 'ALREADY_PAID', 'Someone chosen is already paid. Reload the page.');
      const due = lines.filter((l) => BigInt(l.net_minor) > 0n); if (!due.length) throw err(409, 'NOBODY_TO_PAY', 'Nothing is owed to the people chosen');
      if (i.date < r.cost_date!) throw err(400, 'PAID_BEFORE_COST', `The payment cannot be dated before ${r.cost_date}, the day this pay run counts from`);
      const groups = new Map<string, typeof due>(); for (const l of due) groups.set(l.property_id, [...(groups.get(l.property_id) ?? []), l]);
      await this.scope.assert('books.record', [...groups.keys()]);
      const owed = r.voucher_id ? await this.account(trx, '2030', 'LIABILITY') : null; const entries: string[] = [];
      for (const [branchId, of] of [...groups].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const s = await this.books.side(trx, i.from.book === 'BANK' ? { book: 'BANK', accountId: i.from.accountId, branchId } : { book: 'CASH', branchId });
        if (s.currency.trim() !== r.currency.trim()) throw err(400, 'CURRENCY_MISMATCH', 'Pay from an account in the currency of the salaries'); await this.books.checkDate(trx, i.date, s.startsOn);
        const seq = await this.books.nextSeq(trx, s.book); const total = of.reduce((t, l) => t + BigInt(l.net_minor), 0n);
        // while the ledger is off there is no debt to clear: the category lets the entry find the salaries account if posting is switched on later
        const e = await trx.insertInto('book_entry').values({ tenant_id: currentTenant().tenantId, seq, book: s.book, payment_account_id: s.accountId, property_id: branchId, direction: 'OUT', kind: 'EXPENSE', entry_date: i.date, amount_minor: total.toString(), currency: s.currency, party: 'Staff', category: owed ? 'Salaries Payable' : 'Salaries & Wages', purpose: `Salaries for ${r.month}, ${number(r.seq)} (${of.length})`, reference: i.reference || null, gl_account_id: owed, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
        const p = await trx.insertInto('payroll_payment').values({ tenant_id: currentTenant().tenantId, run_id: id, property_id: branchId, book_entry_id: e.id, created_by: userId }).returning('id').executeTakeFirstOrThrow();
        await trx.updateTable('payroll_line').set({ payment_id: p.id }).where('id', 'in', of.map((l) => l.id)).execute();
        await this.posting.onEntry(trx, e.id); entries.push(`${s.book === 'BANK' ? 'BB' : 'CB'}-${String(seq).padStart(4, '0')}`);
      }
      await this.log(trx, r, 'pay', { entries, people: due.length, date: i.date }); return { entries, people: due.length };
    });
  }
  /** A payment recorded by mistake: its entry is voided in the book and the ledger, and the people are owed again. */
  async undo(userId: string, id: string, paymentId: string, reason: string) {
    return this.change(id, 'payroll.prepare', ['APPROVED'], async (trx, r) => {
      const p = await trx.selectFrom('payroll_payment').selectAll().where('id', '=', paymentId).where('run_id', '=', id).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such payment');
      if (p.undone_at) throw err(409, 'ALREADY_VOIDED', 'This payment is already undone'); await this.scope.assert('books.record', [p.property_id]);
      await trx.updateTable('payroll_line').set({ payment_id: null }).where('payment_id', '=', p.id).execute();
      await trx.updateTable('payroll_payment').set({ undone_by: userId, undone_at: new Date() }).where('id', '=', p.id).execute();
      await trx.updateTable('book_entry').set({ voided_by: userId, voided_at: sql`now()`, void_reason: reason } as never).where('id', '=', p.book_entry_id).execute();
      await this.posting.onVoid(trx, { id: p.book_entry_id, transfer_id: null, property_id: p.property_id }, reason);
      await this.log(trx, r, 'unpay', { reason }); return { undone: true };
    });
  }

  // ───────────── the parts ─────────────
  private dec(v: string | bigint, cur: string) { return Money.ofMinor(BigInt(v), cur.trim()).toDecimalString(); }
  private unit(cur: string) { return Money.parse('1', cur.trim()).minor; }
  private log(trx: Trx, r: Run, what: string, after: Record<string, unknown> = {}) {             // no amounts: more people read the audit trail than payroll
    return this.audit.record(trx, { action: `payroll.run.${what}`, resourceType: 'payroll_run', resourceId: r.id, ...(r.property_id ? { propertyId: r.property_id } : {}), after: { number: number(r.seq), month: r.month, ...after } });
  }
  private async one(trx: Trx, id: string, sc: Scope, lock = true): Promise<Run> {
    const r = (await sql<Run>`SELECT id, seq, to_char(month, 'YYYY-MM') AS month, property_id, status, currency, created_by, submitted_by, cost_date::text, voucher_id FROM payroll_run WHERE id = ${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(trx)).rows[0];
    if (!r || !this.scope.allows(sc, r.property_id)) throw err(404, 'NOT_FOUND', 'No such pay run'); return r;
  }
  /** One change to a run at a time, only by someone who may, and only in the right state. */
  private async change<T>(id: string, permission: string, states: string[], fn: (trx: Trx, r: Run) => Promise<T>): Promise<T> {
    const sc = await this.scope.of(permission);
    return this.tdb.tx(async (trx) => {
      const r = await this.one(trx, id, sc); if (!states.includes(r.status)) throw err(409, 'PAYROLL_STATE', `This pay run is ${r.status.toLowerCase()}, so this cannot be done now. Reload the page.`);
      return fn(trx, r);
    });
  }
  private async today(trx: Trx, branch: string | null) { let q = trx.selectFrom('property').select(sql<string>`max(business_date)::text`.as('d')); if (branch) q = q.where('id', '=', branch); return (await q.executeTakeFirstOrThrow()).d; }
  /** Everyone who had a hand in it. */
  private async hands(trx: Trx, r: Run) { const by = await trx.selectFrom('payroll_line').select('updated_by').distinct().where('run_id', '=', r.id).execute(); return new Set([r.created_by, r.submitted_by, ...by.map((x) => x.updated_by)].filter((x): x is string => !!x)); }
  /** Who worked in the month at these branches with the salary for it, leaving out anyone in another live run for the month. */
  private async people(trx: Trx, m: string, branch: string | null, runId: string | null): Promise<Array<Person & { in_run: boolean }>> {
    return (await sql<Person & { in_run: boolean }>`
      SELECT e.id AS employee_id, e.property_id, e.joined_on::text, e.left_on::text, s.amount_minor::text AS salary, coalesce(l.run_id = ${runId}::uuid, false) AS in_run
      FROM payroll_employee e JOIN LATERAL (SELECT x.amount_minor FROM payroll_salary x WHERE x.tenant_id = e.tenant_id AND x.employee_id = e.id AND x.from_month <= ${`${m}-01`}::date ORDER BY x.from_month DESC, x.id DESC LIMIT 1) s ON true
      LEFT JOIN payroll_line l ON l.tenant_id = e.tenant_id AND l.employee_id = e.id AND l.month = ${`${m}-01`}::date AND l.live
      WHERE e.joined_on <= ${lastDay(m)}::date AND (e.left_on IS NULL OR e.left_on >= ${`${m}-01`}::date) ${branch ? sql`AND e.property_id = ${branch}` : sql``} AND (l.id IS NULL OR l.run_id = ${runId}::uuid)
      ORDER BY e.seq`.execute(trx)).rows;
  }
  /** The people in the run whose salary, branch or dates have changed since it was prepared. */
  private async stale(trx: Trx, r: Run) {
    const now = new Map((await this.people(trx, r.month, r.property_id, r.id)).map((p) => [p.employee_id, p]));
    const lines = await trx.selectFrom('payroll_line').select(['employee_id', 'property_id', 'salary_minor', 'outside_days']).where('run_id', '=', r.id).execute();
    return lines.filter((l) => { const p = now.get(l.employee_id); return !p || p.salary !== l.salary_minor || p.property_id !== l.property_id || outsideDays(r.month, p.joined_on, p.left_on) !== l.outside_days; });
  }
  private async assertFresh(trx: Trx, r: Run) { if ((await this.stale(trx, r)).length) throw err(409, 'PAYROLL_CHANGED', 'An employee’s salary, branch or dates changed after this pay run was prepared. Update the pay run first.'); }
  private async close(trx: Trx, r: Run, userId: string, status: 'CANCELLED' | 'REVERSED', reason: string | null) {
    await trx.updateTable('payroll_line').set({ live: false }).where('run_id', '=', r.id).execute();
    await trx.updateTable('payroll_run').set({ status, closed_by: userId, closed_at: new Date(), close_reason: reason }).where('id', '=', r.id).execute();
  }
  private async sums(trx: Trx, runId: string): Promise<Map<string, Sums>> {
    const rows = await sql<{ b: string } & Record<keyof Sums, string>>`SELECT property_id AS b, sum(earned_minor + overtime_minor)::text AS salaries, sum(bonus_minor)::text AS bonus, sum(sales_bonus_minor)::text AS sales, sum(advance_minor)::text AS advance, sum(tax_minor)::text AS tax, sum(net_minor)::text AS net FROM payroll_line WHERE run_id = ${runId} GROUP BY property_id ORDER BY property_id`.execute(trx);
    return new Map(rows.rows.map((x) => [x.b, { salaries: BigInt(x.salaries), bonus: BigInt(x.bonus), sales: BigInt(x.sales), advance: BigInt(x.advance), tax: BigInt(x.tax), net: BigInt(x.net) }]));
  }
  private async account(trx: Trx, code: string, type: string) {
    const a = await trx.selectFrom('gl_account').select(['id', 'account_type', 'is_group', 'active']).where('code', '=', code).executeTakeFirst();
    if (!a || a.is_group || !a.active || a.account_type !== type) throw err(409, 'PAYROLL_ACCOUNTS_NOT_READY', `The ledger account ${code} is missing or cannot be used. See Payroll, Accounts for payroll.`); return a.id;
  }
  private async post(trx: Trx, r: Run, on: string, userId: string) {
    const lines: Array<{ accountId: string; propertyId: string; debit: bigint; credit: bigint; description: string; reference: string }> = [];
    for (const [propertyId, s] of await this.sums(trx, r.id)) for (const [code, type, v, dr, what] of [['5010', 'EXPENSE', s.salaries, true, 'Salaries'], ['5011', 'EXPENSE', s.bonus, true, 'Bonus'], ['5012', 'EXPENSE', s.sales, true, 'Sales bonus'], ['1320', 'ASSET', s.advance, false, 'Advances taken back'], ['2140', 'LIABILITY', s.tax, false, 'Tax held back'], ['2030', 'LIABILITY', s.net, false, 'Owed to staff']] as const)
      if (v > 0n) lines.push({ accountId: await this.account(trx, code, type), propertyId, debit: dr ? v : 0n, credit: dr ? 0n : v, description: `${what} for ${r.month}`, reference: number(r.seq) });
    return this.fin.postSystem(trx, { type: 'JV', date: on, userId, narration: `Payroll ${number(r.seq)} for ${r.month}`, module: 'PAYROLL', eventId: r.id, lines });
  }
}

@Controller('v1/payroll/runs')
export class PayrollRunsController {
  constructor(@Inject(PayrollRunsService) private readonly svc: PayrollRunsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('payroll.view', ANY) list() { return this.svc.list(); }
  @Post() @RequirePermission('payroll.prepare', ANY) create(@Body() b: unknown) { return this.svc.create(this.me(), parse(RunIn, b)); }
  @Get(':id') @RequirePermission('payroll.view', ANY) get(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.get(id); }
  @Post(':id/refresh') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) refresh(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.refresh(this.me(), id); }
  @Put(':id/lines/:line') @RequirePermission('payroll.prepare', ANY) line(@Param('id', new ParseUUIDPipe()) id: string, @Param('line', new ParseUUIDPipe()) line: string, @Body() b: unknown) { return this.svc.setLine(this.me(), id, line, parse(LineIn, b)); }
  @Post(':id/submit') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) submit(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.submit(this.me(), id); }
  @Post(':id/cancel') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) cancel(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.cancel(this.me(), id); }
  @Post(':id/decide') @HttpCode(200) @RequirePermission('payroll.approve', ANY) decide(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.decide(this.me(), id, parse(Decide, b)); }
  @Post(':id/reverse') @HttpCode(200) @RequirePermission('payroll.approve', ANY) reverse(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.reverse(this.me(), id, parse(Reason, b).reason); }
  @Post(':id/pay') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) pay(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.pay(this.me(), id, parse(PayIn, b)); }
  @Post(':id/payments/:payment/undo') @HttpCode(200) @RequirePermission('payroll.prepare', ANY) undo(@Param('id', new ParseUUIDPipe()) id: string, @Param('payment', new ParseUUIDPipe()) p: string, @Body() b: unknown) { return this.svc.undo(this.me(), id, p, parse(Reason, b).reason); }
}
