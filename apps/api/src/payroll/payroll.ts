import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { SecretBox } from '../common/secret-box.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FinanceService } from '../finance/finance.js';
import { FinanceScope } from '../finance/scope.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const realDate = (v: string) => { const d = new Date(`${v}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v; };
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-11-20').refine(realDate, 'That date does not exist');
const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11');
const amount = z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 45000');
const opt = (n: number) => z.string().trim().max(n).nullish().transform((v) => v || null);
/** An account number or IBAN, without the spaces and dashes people type. */
const account = z.string().transform((v) => v.replace(/[\s-]/g, '').toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{6,34}$/, 'Use the account number or IBAN'));
const Fields = {
  fullName: z.string().trim().min(2).max(120), jobTitle: z.string().trim().min(2).max(80), branchId: z.string().uuid(), joinedOn: date, phone: opt(30),
  payMethod: z.enum(['CASH', 'BANK']), bankName: opt(80), accountTitle: opt(120), accountNumber: account.optional(), note: opt(300), userId: z.string().uuid().nullish(),
};
const EmployeeIn = z.object({ ...Fields, salary: amount }).strict();
/** The whole form is sent. An account number left out keeps the one on file; it is never sent back to the screen. A login left out stays too; null takes it off. */
const EmployeeEdit = z.object({ ...Fields, leftOn: date.nullish() }).strict();
const SalaryIn = z.object({ fromMonth: month, amount, reason: z.string().trim().min(3).max(200) }).strict();

/** The accounts payroll is posted to. The first and the salaries-owed account come with the standard list; the others are added by one button. */
export const PAYROLL_ACCOUNTS = [
  { code: '5010', name: 'Salaries & Wages', type: 'EXPENSE', parent: '5000' }, { code: '5011', name: 'Staff Bonus', type: 'EXPENSE', parent: '5000' },
  { code: '5012', name: 'Sales Bonus', type: 'EXPENSE', parent: '5000' }, { code: '5013', name: 'Eid Bonus', type: 'EXPENSE', parent: '5000' },
  { code: '1320', name: 'Staff Advances', type: 'ASSET', parent: '1000' }, { code: '2030', name: 'Salaries Payable', type: 'LIABILITY', parent: '2000' },
] as const;

/** The people the hotels pay. An employee is not a login. What someone is paid is kept month by month and never overwritten, and it is not written to the audit trail, which more people can read than payroll. */
@Injectable()
export class PayrollService {
  private readonly box = SecretBox.fromEnv();
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}

  private aad(id: string) { return `payroll:${currentTenant().tenantId}:${id}`; }

  async list() {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency; const f = (v: string | null) => (v === null ? null : Money.ofMinor(BigInt(v), cur).toDecimalString());
      // the salary in force this month at the person's branch, and the next change if one is already entered
      const rows = await sql<{ id: string; seq: number; full_name: string; job_title: string; property_id: string; branch: string; joined_on: string; left_on: string | null; left: boolean; phone: string | null; pay_method: 'CASH' | 'BANK'; bank_name: string | null; account_title: string | null; account_last4: string | null; note: string | null; salary: string | null; next_month: string | null; next_amount: string | null; user_id: string | null; login: string | null }>`
        SELECT e.id, e.seq, e.full_name, e.job_title, e.property_id, p.name AS branch, e.joined_on::text, e.left_on::text, coalesce(e.left_on < p.business_date, false) AS left, e.phone, e.pay_method, e.bank_name, e.account_title, e.account_last4, e.note, e.user_id, u.full_name AS login,
          now_.amount_minor::text AS salary, to_char(next_.from_month, 'YYYY-MM') AS next_month, next_.amount_minor::text AS next_amount
        FROM payroll_employee e JOIN property p ON p.tenant_id = e.tenant_id AND p.id = e.property_id LEFT JOIN staff_user u ON u.tenant_id = e.tenant_id AND u.id = e.user_id
        LEFT JOIN LATERAL (SELECT s.amount_minor FROM payroll_salary s WHERE s.tenant_id = e.tenant_id AND s.employee_id = e.id AND s.from_month <= p.business_date ORDER BY s.from_month DESC, s.id DESC LIMIT 1) now_ ON true
        LEFT JOIN LATERAL (SELECT s.from_month, s.amount_minor FROM payroll_salary s WHERE s.tenant_id = e.tenant_id AND s.employee_id = e.id AND s.from_month > p.business_date ORDER BY s.from_month, s.id DESC LIMIT 1) next_ ON true
        WHERE true ${this.scope.filter(sc, 'e.property_id')} ORDER BY e.full_name, e.seq`.execute(trx);
      const items = rows.rows.map((r) => ({
        id: r.id, number: `EMP-${String(r.seq).padStart(4, '0')}`, fullName: r.full_name, jobTitle: r.job_title, branchId: r.property_id, branch: r.branch, joinedOn: r.joined_on, leftOn: r.left_on, left: r.left, phone: r.phone,
        payMethod: r.pay_method, bankName: r.bank_name, accountTitle: r.account_title, accountLast4: r.account_last4, note: r.note, userId: r.user_id, login: r.login, salary: f(r.salary), next: r.next_month ? { fromMonth: r.next_month, amount: f(r.next_amount)! } : null,
      }));
      const active = rows.rows.filter((r) => !r.left);
      return { currency: cur, items, active: active.length, monthly: f(active.reduce((t, r) => t + BigInt(r.salary ?? 0), 0n).toString())! };
    });
  }

  async create(userId: string, i: z.infer<typeof EmployeeIn>) {
    await this.scope.assert('payroll.prepare', [i.branchId]);
    return this.tdb.tx(async (trx) => {
      const { cur, value } = await this.money(trx, i.salary); await this.branch(trx, i.branchId); await this.login(trx, i.userId, null);
      if (i.payMethod === 'BANK' && (!i.bankName || !i.accountNumber)) throw this.bankNeeded();
      // one person at a time takes the next number
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll_employee:${currentTenant().tenantId}`}))`.execute(trx);
      const seq = (await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM payroll_employee`.execute(trx)).rows[0]!.n;
      const id = (await sql<{ id: string }>`SELECT gen_random_uuid() AS id`.execute(trx)).rows[0]!.id;
      await trx.insertInto('payroll_employee').values({ tenant_id: currentTenant().tenantId, id, seq, ...this.columns(i), user_id: i.userId ?? null, ...(i.accountNumber ? this.sealed(id, i.accountNumber) : {}), created_by: userId }).execute();
      await trx.insertInto('payroll_salary').values({ tenant_id: currentTenant().tenantId, employee_id: id, from_month: `${i.joinedOn.slice(0, 7)}-01`, amount_minor: value.toString(), currency: cur, reason: 'Starting salary', created_by: userId }).execute();
      const number = `EMP-${String(seq).padStart(4, '0')}`;
      await this.audit.record(trx, { action: 'payroll.employee.add', resourceType: 'payroll_employee', resourceId: id, propertyId: i.branchId, after: { number, name: i.fullName, jobTitle: i.jobTitle, joinedOn: i.joinedOn } });
      return { id, number };
    });
  }

  async edit(userId: string, id: string, i: z.infer<typeof EmployeeEdit>) {
    const sc = await this.scope.of('payroll.prepare');
    return this.tdb.tx(async (trx) => {
      const e = await this.one(trx, id, sc); if (!this.scope.allows(sc, i.branchId)) throw err(403, 'BRANCH_NOT_ALLOWED', 'You do not have this permission for that branch.');
      await this.branch(trx, i.branchId); await this.login(trx, i.userId, id);
      if (i.leftOn && i.leftOn < i.joinedOn) throw err(400, 'LEFT_BEFORE_JOINED', 'The last working day cannot be before the joining date');
      if (i.payMethod === 'BANK' && (!i.bankName || (!i.accountNumber && !e.account_sealed))) throw this.bankNeeded();
      const first = (await sql<{ m: string }>`SELECT min(from_month)::text AS m FROM payroll_salary WHERE employee_id = ${id}`.execute(trx)).rows[0]!.m;
      if (i.joinedOn.slice(0, 7) < first.slice(0, 7)) throw err(409, 'SALARY_STARTS_LATER', `The salary on file starts in ${first.slice(0, 7)}. Enter a salary from ${i.joinedOn.slice(0, 7)} first.`);
      const c = this.columns(i);
      await trx.updateTable('payroll_employee').set({ ...c, ...(i.userId === undefined ? {} : { user_id: i.userId }), left_on: i.leftOn ?? null, ...(i.accountNumber ? this.sealed(id, i.accountNumber) : {}), updated_by: userId, updated_at: new Date() }).where('id', '=', id).execute();
      const view = (x: { full_name: string; job_title: string; property_id: string; joined_on: string; pay_method: string; bank_name: string | null }, leftOn: string | null) => ({ name: x.full_name, jobTitle: x.job_title, branchId: x.property_id, joinedOn: x.joined_on, leftOn, payMethod: x.pay_method, bankName: x.bank_name });
      await this.audit.record(trx, { action: 'payroll.employee.edit', resourceType: 'payroll_employee', resourceId: id, propertyId: i.branchId, before: { ...view(e, e.left_on), loginId: e.user_id }, after: { ...view(c, i.leftOn ?? null), loginId: i.userId === undefined ? e.user_id : i.userId, bankAccountChanged: !!i.accountNumber } });
      return { saved: true };
    });
  }

  /** Every salary this person has had, newest first. A line entered later for the same month replaces the earlier one, which stays on the list. */
  async salaries(id: string) {
    const sc = await this.scope.of('payroll.view');
    return this.tdb.tx(async (trx) => {
      await this.one(trx, id, sc); const seen = new Set<string>();
      const rows = await sql<{ id: string; m: string; amount_minor: string; currency: string; reason: string; by: string | null; at: Date }>`
        SELECT s.id::text, to_char(s.from_month, 'YYYY-MM') AS m, s.amount_minor::text, s.currency, s.reason, u.full_name AS by, s.created_at AS at
        FROM payroll_salary s LEFT JOIN staff_user u ON u.tenant_id = s.tenant_id AND u.id = s.created_by WHERE s.employee_id = ${id} ORDER BY s.from_month DESC, s.id DESC`.execute(trx);
      return { items: rows.rows.map((r) => { const replaced = seen.has(r.m); seen.add(r.m); return { id: r.id, fromMonth: r.m, amount: Money.ofMinor(BigInt(r.amount_minor), r.currency).toDecimalString(), reason: r.reason, by: r.by, at: new Date(r.at).toISOString(), replaced }; }) };
    });
  }
  async setSalary(userId: string, id: string, i: z.infer<typeof SalaryIn>) {
    const sc = await this.scope.of('payroll.prepare');
    return this.tdb.tx(async (trx) => {
      const e = await this.one(trx, id, sc); const { cur, value } = await this.money(trx, i.amount);
      // before the joining month only when the joining date itself is about to be corrected to an earlier one, and never after the person left
      if (e.left_on && i.fromMonth > e.left_on.slice(0, 7)) throw err(409, 'EMPLOYEE_LEFT', `This person's last working day was ${e.left_on}.`);
      // a month that is already approved was paid at the old salary, so a new one there would never be paid
      const done = (await sql<{ m: string }>`SELECT to_char(max(l.month), 'YYYY-MM') AS m FROM payroll_line l JOIN payroll_run r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
        WHERE l.employee_id = ${id} AND l.live AND l.kind = 'MONTHLY' AND r.status = 'APPROVED' AND l.month >= ${`${i.fromMonth}-01`}::date
          AND l.month < coalesce((SELECT min(s.from_month) FROM payroll_salary s WHERE s.tenant_id = l.tenant_id AND s.employee_id = l.employee_id AND s.from_month > ${`${i.fromMonth}-01`}::date), 'infinity'::date)`.execute(trx)).rows[0]!.m;
      if (done) throw err(409, 'SALARY_MONTH_APPROVED', `Payroll for ${done} is already approved with the old salary. Enter the new salary from a later month; add what is owed for earlier months as a bonus or overtime in the next pay run.`);
      await trx.insertInto('payroll_salary').values({ tenant_id: currentTenant().tenantId, employee_id: id, from_month: `${i.fromMonth}-01`, amount_minor: value.toString(), currency: cur, reason: i.reason, created_by: userId }).execute();
      await this.audit.record(trx, { action: 'payroll.salary.set', resourceType: 'payroll_employee', resourceId: id, propertyId: e.property_id, after: { fromMonth: i.fromMonth } });      // that it changed, not to what
      return { saved: true };
    });
  }

  /** Whether each account payroll needs is there and can be used. */
  async accounts() {
    return this.tdb.tx(async (trx) => {
      const have = new Map((await trx.selectFrom('gl_account').select(['code', 'name', 'account_type', 'is_group', 'active']).where('code', 'in', PAYROLL_ACCOUNTS.map((a) => a.code)).execute()).map((a) => [a.code, a]));
      const items = PAYROLL_ACCOUNTS.map((a) => { const h = have.get(a.code); return { code: a.code, name: h?.name ?? a.name, status: !h ? 'MISSING' as const : h.account_type === a.type && !h.is_group && h.active ? 'READY' as const : 'UNUSABLE' as const }; });
      return { items, ready: items.every((a) => a.status === 'READY') };
    });
  }
  async addAccounts(userId: string) {
    await this.scope.requireAll('finance.setup', 'Adding accounts');
    return this.tdb.tx(async (trx) => {
      const have = new Map((await trx.selectFrom('gl_account').select(['id', 'code', 'is_group']).execute()).map((a) => [a.code, a])); const added: string[] = [];
      for (const a of PAYROLL_ACCOUNTS) {
        if (have.has(a.code)) continue;
        const p = have.get(a.parent); if (!p?.is_group) throw err(409, 'NO_CHART', `The heading ${a.parent} does not exist. Load the chart of accounts first.`);
        await trx.insertInto('gl_account').values({ tenant_id: currentTenant().tenantId, code: a.code, name: a.name, parent_id: p.id, account_type: a.type, normal_balance: a.type === 'LIABILITY' ? 'CREDIT' : 'DEBIT', is_group: false, control_type: null, created_by: userId } as never).execute();
        added.push(a.code);
      }
      if (added.length) await this.audit.record(trx, { action: 'payroll.accounts.add', resourceType: 'gl_account', resourceId: 'payroll', after: { added } });
      return { added };
    });
  }

  private bankNeeded() { return err(400, 'BANK_DETAILS_NEEDED', 'To pay by bank, enter the bank and the account number'); }
  private sealed(id: string, number: string) { return { account_sealed: this.box.seal(number, this.aad(id)), account_last4: number.slice(-4) }; }
  private columns(i: Omit<z.infer<typeof EmployeeEdit>, 'leftOn'>) {
    return { full_name: i.fullName, job_title: i.jobTitle, property_id: i.branchId, joined_on: i.joinedOn, phone: i.phone, pay_method: i.payMethod, bank_name: i.bankName, account_title: i.accountTitle, note: i.note };
  }
  private async money(trx: Trx, v: string) {
    const cur = (await this.fin.settings(trx)).base_currency; const value = Money.parse(v, cur).minor; if (value <= 0n) throw err(400, 'AMOUNT_INVALID', 'The salary must be more than zero');
    return { cur, value };
  }
  /** The logins an employee can be tied to, and who has each one already. What a person sells or cleans is kept under their login. */
  async logins() {
    return this.tdb.tx(async (trx) => ({ items: (await sql<{ id: string; name: string; employee: string | null }>`SELECT u.id, u.full_name AS name, e.id AS employee FROM staff_user u LEFT JOIN payroll_employee e ON e.tenant_id = u.tenant_id AND e.user_id = u.id WHERE u.status = 'ACTIVE' OR e.id IS NOT NULL ORDER BY u.full_name, u.id`.execute(trx)).rows.map((u) => ({ id: u.id, name: u.name, employeeId: u.employee })) }));
  }
  private async login(trx: Trx, userId: string | null | undefined, employeeId: string | null) {
    if (!userId) return;
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`payroll_login:${currentTenant().tenantId}`}))`.execute(trx);
    if (!(await trx.selectFrom('staff_user').select('id').where('id', '=', userId).executeTakeFirst())) throw err(400, 'LOGIN_UNKNOWN', 'That login does not exist');
    const o = await trx.selectFrom('payroll_employee').select('full_name').where('user_id', '=', userId).where('id', 'is distinct from', employeeId).executeTakeFirst(); if (o) throw err(409, 'LOGIN_TAKEN', `That login already belongs to ${o.full_name}. Take it off their record first.`);
  }
  private async branch(trx: Trx, id: string) { if (!(await trx.selectFrom('property').select('id').where('id', '=', id).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist'); }
  /** One employee, locked for the change. Someone at a branch this person may not see looks the same as nobody. */
  private async one(trx: Trx, id: string, sc: Awaited<ReturnType<FinanceScope['of']>>) {
    const e = await trx.selectFrom('payroll_employee').select(['id', 'full_name', 'job_title', 'property_id', sql<string>`joined_on::text`.as('joined_on'), sql<string | null>`left_on::text`.as('left_on'), 'pay_method', 'bank_name', 'account_sealed', 'user_id']).where('id', '=', id).forUpdate().executeTakeFirst();
    if (!e || !this.scope.allows(sc, e.property_id)) throw err(404, 'NOT_FOUND', 'No such employee');
    return e;
  }
}

@Controller('v1/payroll')
export class PayrollController {
  constructor(@Inject(PayrollService) private readonly svc: PayrollService) {}
  private me() { return currentTenant().actorId!; }
  @Get('employees') @RequirePermission('payroll.view', ANY) list() { return this.svc.list(); }
  @Post('employees') @RequirePermission('payroll.prepare', ANY) create(@Body() b: unknown) { return this.svc.create(this.me(), parse(EmployeeIn, b)); }
  @Put('employees/:id') @RequirePermission('payroll.prepare', ANY) edit(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.edit(this.me(), id, parse(EmployeeEdit, b)); }
  @Get('logins') @RequirePermission('payroll.prepare', ANY) logins() { return this.svc.logins(); }
  @Get('employees/:id/salaries') @RequirePermission('payroll.view', ANY) salaries(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.salaries(id); }
  @Post('employees/:id/salaries') @RequirePermission('payroll.prepare', ANY) setSalary(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.setSalary(this.me(), id, parse(SalaryIn, b)); }
  @Get('accounts') @RequirePermission('payroll.view', ANY) accounts() { return this.svc.accounts(); }
  @Post('accounts') @HttpCode(200) @RequirePermission('finance.setup') addAccounts() { return this.svc.addAccounts(this.me()); }
}
