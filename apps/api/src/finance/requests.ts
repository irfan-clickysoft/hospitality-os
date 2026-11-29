import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FinanceService } from './finance.js';
import { FinanceScope } from './scope.js';
import { SuppliersService } from './suppliers.js';

const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const amount = z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 150000');
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const RequestIn = z.object({ branchId: uuid, title: z.string().trim().min(3).max(160), reason: z.string().trim().min(3).max(1000), account: z.string().regex(/^[0-9]{4,8}$/), supplierId: uuid.optional(), amount }).strict();
const Decide = z.object({ approve: z.boolean(), note: z.string().trim().max(500).optional() }).strict();
const BillIn = z.object({ supplierId: uuid.optional(), billNo: z.string().trim().min(1).max(60), billDate: date, amount }).strict();
const ListQ = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'BILLED']).optional() });
type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];

/** Ask before you buy. A request is approved or rejected by someone other than the requester; the real supplier bill is then recorded against it, and any overspend against the approved amount is shown. */
@Injectable()
export class RequestsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(SuppliersService) private readonly suppliers: SuppliersService, @Inject(FinanceScope) private readonly scope: FinanceScope) {}

  private async rows(trx: Trx, id?: string) {
    let q = trx.selectFrom('expense_request as r').innerJoin('property as p', (j) => j.onRef('p.id', '=', 'r.property_id').onRef('p.tenant_id', '=', 'r.tenant_id')).leftJoin('supplier as s', (j) => j.onRef('s.id', '=', 'r.supplier_id').onRef('s.tenant_id', '=', 'r.tenant_id'))
      .leftJoin('supplier_bill as b', (j) => j.onRef('b.id', '=', 'r.bill_id').onRef('b.tenant_id', '=', 'r.tenant_id'))
      .select(['r.id', 'r.seq', 'r.property_id', 'p.name as branch', 'r.title', 'r.reason', 'r.account_code', 'r.supplier_id', 's.name as supplier', 'r.amount_minor', 'r.status', 'r.requested_by', 'r.requested_at', 'r.decided_by', 'r.decided_at', 'r.decision_note', 'r.bill_id', 'b.bill_no', 'b.total_minor as billed_minor']);
    if (id) q = q.where('r.id', '=', id);
    return q.orderBy('r.seq', 'desc').execute();
  }
  private view(r: Awaited<ReturnType<RequestsService['rows']>>[number], cur: string) {
    const approved = BigInt(r.amount_minor); const billed = r.billed_minor == null ? null : BigInt(r.billed_minor);
    return { id: r.id, number: `ER-${String(r.seq).padStart(4, '0')}`, branchId: r.property_id, branch: r.branch, title: r.title, reason: r.reason, account: r.account_code, supplierId: r.supplier_id, supplier: r.supplier, amount: Money.ofMinor(approved, cur).toDecimalString(), status: r.status, requestedBy: r.requested_by, requestedAt: r.requested_at, decidedBy: r.decided_by, decidedAt: r.decided_at, note: r.decision_note, billId: r.bill_id, billNo: r.bill_no, billed: billed == null ? null : Money.ofMinor(billed, cur).toDecimalString(), overBy: billed != null && billed > approved ? Money.ofMinor(billed - approved, cur).toDecimalString() : null };
  }
  async list(status?: string) {
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency; const sc = await this.scope.of('finance.view');
      return { items: (await this.rows(trx)).filter((r) => this.scope.allows(sc, r.property_id) && (!status || r.status === status)).map((r) => this.view(r, cur)) };
    });
  }
  async create(userId: string, i: z.infer<typeof RequestIn>) {
    await this.scope.assert('finance.prepare', [i.branchId]);
    return this.tdb.tx(async (trx) => {
      const cur = (await this.fin.settings(trx)).base_currency; const minor = Money.parse(i.amount, cur).minor; if (minor <= 0n) throw err(400, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (!(await trx.selectFrom('property').select('id').where('id', '=', i.branchId).executeTakeFirst())) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      const a = await trx.selectFrom('gl_account').select(['account_type', 'is_group', 'active']).where('code', '=', i.account).executeTakeFirst();
      if (!a || a.is_group || !a.active) throw err(400, 'ACCOUNT_UNKNOWN', `Account ${i.account} cannot be used`); if (a.account_type !== 'EXPENSE' && a.account_type !== 'ASSET') throw err(400, 'ACCOUNT_KIND', `Account ${i.account} is not an expense or asset account`);
      if (i.supplierId && !(await trx.selectFrom('supplier').select('id').where('id', '=', i.supplierId).where('status', '=', 'ACTIVE').executeTakeFirst())) throw err(404, 'NOT_FOUND', 'No such active supplier');
      const seq = Number((await trx.selectFrom('expense_request').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const r = await trx.insertInto('expense_request').values({ tenant_id: currentTenant().tenantId, seq, property_id: i.branchId, title: i.title, reason: i.reason, account_code: i.account, supplier_id: i.supplierId ?? null, amount_minor: minor.toString(), requested_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'finance.request.add', resourceType: 'expense_request', resourceId: r.id, propertyId: i.branchId, after: { seq, amount: i.amount, account: i.account } });
      return { id: r.id, number: `ER-${String(seq).padStart(4, '0')}` };
    });
  }
  private async one(trx: Trx, id: string) { const r = (await this.rows(trx, id))[0]; if (!r) throw err(404, 'NOT_FOUND', 'No such request'); return r; }
  async decide(userId: string, id: string, i: z.infer<typeof Decide>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.one(trx, id); await this.scope.assert('finance.approve', [r.property_id]);
      if (r.status !== 'PENDING') throw err(409, 'REQUEST_NOT_PENDING', `This request is already ${r.status.toLowerCase()}`);
      if (r.requested_by === userId) throw err(403, 'REQUEST_SELF_APPROVAL', 'Someone else has to decide on a request you made');
      if (!i.approve && !i.note) throw err(400, 'NOTE_REQUIRED', 'Say why the request is rejected');
      await trx.updateTable('expense_request').set({ status: i.approve ? 'APPROVED' : 'REJECTED', decided_by: userId, decided_at: new Date().toISOString(), decision_note: i.note ?? null } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: i.approve ? 'finance.request.approve' : 'finance.request.reject', resourceType: 'expense_request', resourceId: id, propertyId: r.property_id, after: { note: i.note ?? null } });
      return { status: i.approve ? 'APPROVED' : 'REJECTED' };
    });
  }
  async cancel(userId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.one(trx, id); await this.scope.assert('finance.prepare', [r.property_id]);
      if (r.status !== 'PENDING' && r.status !== 'APPROVED') throw err(409, 'REQUEST_NOT_PENDING', `This request is already ${r.status.toLowerCase()}`);
      await trx.updateTable('expense_request').set({ status: 'CANCELLED' } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'finance.request.cancel', resourceType: 'expense_request', resourceId: id, propertyId: r.property_id, after: { by: userId } });
      return { status: 'CANCELLED' };
    });
  }
  /** Record the real bill against an approved request. The bill is an ordinary draft supplier bill. */
  async bill(userId: string, id: string, i: z.infer<typeof BillIn>) {
    const r = await this.tdb.tx(async (trx) => {
      const x = await this.one(trx, id); if (x.status !== 'APPROVED') throw err(409, 'REQUEST_NOT_APPROVED', x.status === 'BILLED' ? 'A bill is already recorded for this request' : 'This request is not approved');
      return x;
    });
    await this.scope.assert('finance.prepare', [r.property_id]);
    const supplierId = i.supplierId ?? r.supplier_id; if (!supplierId) throw err(400, 'REQUEST_SUPPLIER_REQUIRED', 'Choose the supplier who sent the bill');
    const bill = await this.suppliers.addBill(userId, { supplierId, branchId: r.property_id, billNo: i.billNo, billDate: i.billDate, narration: `${r.title} (ER-${String(r.seq).padStart(4, '0')})`, lines: [{ account: r.account_code, amount: i.amount }] });
    await this.tdb.tx(async (trx) => {
      const u = await trx.updateTable('expense_request').set({ status: 'BILLED', bill_id: bill.id, supplier_id: supplierId } as never).where('id', '=', id).where('status', '=', 'APPROVED').executeTakeFirst();
      if (!u.numUpdatedRows) throw err(409, 'REQUEST_NOT_APPROVED', 'A bill is already recorded for this request');
      await this.audit.record(trx, { action: 'finance.request.bill', resourceType: 'expense_request', resourceId: id, propertyId: r.property_id, after: { billId: bill.id, amount: i.amount } });
    });
    return { billId: bill.id, voucherId: bill.voucherId };
  }
}

@Controller('v1/finance/requests')
export class RequestsController {
  constructor(@Inject(RequestsService) private readonly svc: RequestsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('finance.view', ANY) list(@Query() q: unknown) { return this.svc.list(parse(ListQ, q).status); }
  @Post() @RequirePermission('finance.prepare', ANY) create(@Body() b: unknown) { return this.svc.create(this.me(), parse(RequestIn, b)); }
  @Post(':id/decide') @RequirePermission('finance.approve', ANY) decide(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.decide(this.me(), id, parse(Decide, b)); }
  @Post(':id/cancel') @RequirePermission('finance.prepare', ANY) cancel(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.cancel(this.me(), id); }
  @Post(':id/bill') @RequirePermission('finance.prepare', ANY) bill(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.bill(this.me(), id, parse(BillIn, b)); }
}
