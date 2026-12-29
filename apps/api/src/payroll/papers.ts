import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { SecretBox } from '../common/secret-box.js';
import { parse } from '../common/validate.js';
import { toXlsx, type XlsxCell } from '../common/xlsx.js';
import { TenantDb } from '../db/tenant-db.js';
import { FinanceService } from '../finance/finance.js';
import { FinanceScope, type Scope } from '../finance/scope.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { owing } from './advances.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11');
const months = (m: string) => Number(m.slice(0, 4)) * 12 + Number(m.slice(5, 7));
const ReportQ = z.object({ from: month, to: month, branchId: z.string().uuid().optional() }).strict().refine((q) => q.from <= q.to, 'The first month is after the last one').refine((q) => months(q.to) - months(q.from) < 60, 'Choose up to five years');
const BankIn = z.object({ lineIds: z.array(z.string().uuid()).min(1).max(1000).optional() }).strict();
const COLS = ['salaries', 'bonus', 'eid', 'sales', 'cost', 'advance', 'tax', 'net', 'due'] as const;
type Sums = Record<(typeof COLS)[number], string>;
const NAMES: Record<(typeof COLS)[number], string> = { salaries: 'Salaries and overtime', bonus: 'Bonus', eid: 'Eid bonus', sales: 'Sales bonus', cost: 'Total cost', advance: 'Advances taken back', tax: 'Tax held back', net: 'Pay after deductions', due: 'Not paid yet' };

/** What payroll hands out: payslips, the list a bank needs to pay people, and what the salaries came to. All of it only from approved runs. */
@Injectable()
export class PayrollPapersService {
  private readonly box = SecretBox.fromEnv();
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}

  private async run(trx: Trx, id: string, sc: Scope) {
    const r = (await sql<{ seq: number; kind: string; title: string | null; month: string; bonus_date: string | null; property_id: string | null; status: string; currency: string }>`SELECT seq, kind, title, to_char(month, 'YYYY-MM') AS month, bonus_date::text, property_id, status, currency FROM payroll_run WHERE id = ${id}`.execute(trx)).rows[0];
    if (!r || !this.scope.allows(sc, r.property_id)) throw err(404, 'NOT_FOUND', 'No such pay run');
    if (r.status !== 'APPROVED') throw err(409, 'PAYROLL_STATE', 'This pay run is not approved, so nothing is handed out for it yet.');
    return { ...r, number: `PR-${String(r.seq).padStart(4, '0')}`, currency: r.currency.trim() };
  }

  async payslips(id: string) {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      const r = await this.run(trx, id, sc); const f = (v: string | bigint) => Money.ofMinor(BigInt(v), r.currency).toDecimalString(); const owe = await owing(trx, null);
      const rows = (await sql<{ id: string; employee_id: string; seq: number; name: string; job: string; joined: string; method: 'CASH' | 'BANK'; bank: string | null; last4: string | null; company: string; branch: string; address: string | null; salary: string; outside: number; unpaid: string; earned: string; overtime: string; bonus: string; sales: string; advance: string; tax: string; net: string; paid_on: string | null; paid_by: string | null }>`
        SELECT l.id, l.employee_id, e.seq, e.full_name AS name, e.job_title AS job, e.joined_on::text AS joined, e.pay_method AS method, e.bank_name AS bank, e.account_last4 AS last4, le.name AS company, p.name AS branch, p.address, l.salary_minor::text AS salary, l.outside_days AS outside, l.unpaid_days::text AS unpaid,
          l.earned_minor::text AS earned, l.overtime_minor::text AS overtime, l.bonus_minor::text AS bonus, l.sales_bonus_minor::text AS sales, l.advance_minor::text AS advance, l.tax_minor::text AS tax, l.net_minor::text AS net, b.entry_date::text AS paid_on, b.book AS paid_by
        FROM payroll_line l JOIN payroll_employee e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id JOIN legal_entity le ON le.tenant_id = p.tenant_id AND le.id = p.legal_entity_id
        LEFT JOIN payroll_payment m ON m.tenant_id = l.tenant_id AND m.id = l.payment_id LEFT JOIN book_entry b ON b.tenant_id = m.tenant_id AND b.id = m.book_entry_id
        WHERE l.run_id = ${id} AND l.earned_minor + l.overtime_minor + l.bonus_minor + l.sales_bonus_minor > 0 ORDER BY p.name, e.full_name, e.seq`.execute(trx)).rows;
      return {
        number: r.number, kind: r.kind, title: r.title, month: r.month, bonusDate: r.bonus_date, currency: r.currency,
        slips: rows.map((l) => ({ id: l.id, number: `EMP-${String(l.seq).padStart(4, '0')}`, name: l.name, jobTitle: l.job, joinedOn: l.joined, company: l.company, branch: l.branch, address: l.address, salary: f(l.salary), days: 30 - l.outside - Number(l.unpaid), earned: f(l.earned), overtime: f(l.overtime), bonus: f(l.bonus), salesBonus: f(l.sales), advance: f(l.advance), tax: f(l.tax),
          gross: f(BigInt(l.earned) + BigInt(l.overtime) + BigInt(l.bonus) + BigInt(l.sales)), net: f(l.net), paidOn: l.paid_on,
          // once paid, how it was really paid; before that, how this person is normally paid
          paidBy: l.paid_by === 'CASH' ? 'CASH' : l.paid_by ? 'BANK' : l.method, bank: l.paid_by === 'CASH' || l.method === 'CASH' ? null : l.bank, accountLast4: l.paid_by === 'CASH' || l.method === 'CASH' ? null : l.last4, owes: f(owe.get(l.employee_id) ?? 0n) })),
      };
    });
  }

  /** The people still to be paid by bank, with their full account numbers. Asking for it needs a fresh second factor and is written to the audit trail. */
  async bankList(id: string, lineIds?: string[]) {
    const sc = await this.scope.of('payroll.prepare'); const see = await this.scope.of('finance.bank_details');
    return this.tdb.tx(async (trx) => {
      const r = await this.run(trx, id, sc); if (!this.scope.allows(see, r.property_id)) throw err(404, 'NOT_FOUND', 'No such pay run'); const f = (v: string | bigint): XlsxCell => ({ amount: Money.ofMinor(BigInt(v), r.currency).toDecimalString() });
      let rows = (await sql<{ id: string; employee_id: string; seq: number; name: string; title: string | null; bank: string | null; sealed: string; branch: string; net: string }>`
        SELECT l.id, l.employee_id, e.seq, e.full_name AS name, e.account_title AS title, e.bank_name AS bank, e.account_sealed AS sealed, p.name AS branch, l.net_minor::text AS net
        FROM payroll_line l JOIN payroll_employee e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id
        WHERE l.run_id = ${id} AND l.payment_id IS NULL AND l.net_minor > 0 AND e.pay_method = 'BANK' AND e.account_sealed IS NOT NULL ORDER BY p.name, e.full_name, e.seq`.execute(trx)).rows;
      if (lineIds) rows = rows.filter((x) => lineIds.includes(x.id)); if (!rows.length) throw err(409, 'NOBODY_TO_PAY', 'Nobody in this pay run is still to be paid by bank');
      const file = toXlsx([{ name: `${r.number} bank list`, widths: [6, 12, 28, 28, 22, 32, 16, 26, 24], header: ['No.', 'Employee no.', 'Name', 'Account title', 'Bank', 'Account number or IBAN', `Amount (${r.currency})`, 'Reference', 'Branch'],
        rows: rows.map((l, i) => [i + 1, `EMP-${String(l.seq).padStart(4, '0')}`, l.name, l.title || l.name, l.bank, this.box.open(l.sealed, `payroll:${currentTenant().tenantId}:${l.employee_id}`), f(l.net), `${r.title ?? 'Salary'} ${r.month}`, l.branch]),
        total: ['', '', 'Total', '', '', '', f(rows.reduce((t, l) => t + BigInt(l.net), 0n)), '', ''] }]);
      await this.audit.record(trx, { action: 'payroll.run.bank_list', resourceType: 'payroll_run', resourceId: id, ...(r.property_id ? { propertyId: r.property_id } : {}), after: { number: r.number, people: rows.length } });
      return { filename: `bank-list-${r.number}-${r.month}.xlsx`, file: file.toString('base64'), people: rows.length };
    });
  }

  /** What approved runs came to in some months: by month and branch, and by person. Someone with a branch role sees only the people of their branches. */
  async report(q: z.infer<typeof ReportQ>) {
    const sc = await this.scope.of('payroll.view'); if (q.branchId && !this.scope.allows(sc, q.branchId)) throw err(404, 'NOT_FOUND', 'No such branch');
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency.trim();
      const sums = sql`sum(l.earned_minor + l.overtime_minor)::text AS salaries, sum(CASE WHEN l.kind = 'EID' THEN 0 ELSE l.bonus_minor END)::text AS bonus, sum(CASE WHEN l.kind = 'EID' THEN l.bonus_minor ELSE 0 END)::text AS eid, sum(l.sales_bonus_minor)::text AS sales,
        sum(l.earned_minor + l.overtime_minor + l.bonus_minor + l.sales_bonus_minor)::text AS cost, sum(l.advance_minor)::text AS advance, sum(l.tax_minor)::text AS tax, sum(l.net_minor)::text AS net, coalesce(sum(l.net_minor) FILTER (WHERE l.payment_id IS NULL), 0)::text AS due`;
      const from = sql`FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id AND r.status = 'APPROVED' JOIN payroll_employee e ON e.tenant_id = l.tenant_id AND e.id = l.employee_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id
        WHERE l.month >= ${`${q.from}-01`}::date AND l.month <= ${`${q.to}-01`}::date AND r.currency = ${cur} ${q.branchId ? sql`AND l.property_id = ${q.branchId}` : sql``} ${this.scope.filter(sc, 'l.property_id')}`;
      const byMonth = (await sql<Sums & { month: string; branch: string; people: number }>`SELECT to_char(l.month, 'YYYY-MM') AS month, p.name AS branch, count(DISTINCT l.employee_id)::int AS people, ${sums} ${from} GROUP BY l.month, p.id, p.name ORDER BY l.month, p.name`.execute(trx)).rows;
      const byPerson = (await sql<Sums & { id: string; seq: number; name: string; job: string; branch: string }>`SELECT e.id, e.seq, e.full_name AS name, e.job_title AS job, string_agg(DISTINCT p.name, ', ') AS branch, ${sums} ${from} GROUP BY e.tenant_id, e.id ORDER BY e.full_name, e.seq`.execute(trx)).rows;
      const f = (s: Sums) => Object.fromEntries(COLS.map((k) => [k, Money.ofMinor(BigInt(s[k]), cur).toDecimalString()])) as Sums;
      const total = f(Object.fromEntries(COLS.map((k) => [k, byMonth.reduce((t, m) => t + BigInt(m[k]), 0n).toString()])) as Sums);
      return { currency: cur, from: q.from, to: q.to, total, people: byPerson.length, months: byMonth.map((m) => ({ month: m.month, branch: m.branch, people: m.people, ...f(m) })), persons: byPerson.map((p) => ({ id: p.id, number: `EMP-${String(p.seq).padStart(4, '0')}`, name: p.name, jobTitle: p.job, branch: p.branch, ...f(p) })) };
    });
  }
  async reportFile(q: z.infer<typeof ReportQ>) {
    const d = await this.report(q); const nums = (s: Sums): XlsxCell[] => COLS.map((k) => ({ amount: s[k] })); const heads = COLS.map((k) => NAMES[k]); const wide = COLS.map(() => 16);
    const file = toXlsx([
      { name: 'By month', widths: [10, 28, 9, ...wide], header: ['Month', 'Branch', 'People', ...heads], rows: d.months.map((m) => [m.month, m.branch, m.people, ...nums(m)]), total: ['Total', '', d.people, ...nums(d.total)] },
      { name: 'By person', widths: [13, 28, 20, 28, ...wide], header: ['Employee no.', 'Name', 'Job', 'Branch', ...heads], rows: d.persons.map((p) => [p.number, p.name, p.jobTitle, p.branch, ...nums(p)]), total: ['Total', '', '', '', ...nums(d.total)] },
    ]);
    return { filename: `payroll-${q.from}-to-${q.to}.xlsx`, file: file.toString('base64') };
  }
}

@Controller('v1/payroll')
export class PayrollPapersController {
  constructor(@Inject(PayrollPapersService) private readonly svc: PayrollPapersService) {}
  @Get('runs/:id/payslips') @RequirePermission('payroll.view', ANY) payslips(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.payslips(id); }
  @Post('runs/:id/bank-list') @HttpCode(200) @RequirePermission('finance.bank_details', ANY) bankList(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.bankList(id, parse(BankIn, b ?? {}).lineIds); }
  @Get('reports') @RequirePermission('payroll.view', ANY) report(@Query() q: unknown) { return this.svc.report(parse(ReportQ, q)); }
  @Get('reports/file') @RequirePermission('payroll.view', ANY) reportFile(@Query() q: unknown) { return this.svc.reportFile(parse(ReportQ, q)); }
}
