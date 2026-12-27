import { Body, Controller, Get, HttpCode, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { PmsPostingService } from '../finance/pms-posting.js';
import { FolioService } from '../folio/folio.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CompaniesService, fail, fmt, type Trx } from './companies.service.js';

/**
 * Phase 2, work package D2, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): account adjustments (16.12). A receivable is reduced by a write-off
 * (a bad debt) or by a credit note (part of the bill given back), always with a reason. Up to the business's set amount, the person asking applies it
 * with a fresh second factor; above it, a second person approves. Applying lowers what the receivable has open, posts to the ledger (a write-off to
 * bad debts; a credit note to credit notes, with its share of the bill's tax taken back) and, for a credit note, gives it a number per branch.
 */
const ANY = { anyScope: true } as const;
const uuid = () => new ParseUUIDPipe();
const money = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 2500 or 2500.50');
const Request = z.object({ kind: z.enum(['WRITE_OFF', 'CREDIT_NOTE']), amount: money, reason: z.string().trim().min(3).max(300) }).strict();
const Decide = z.object({ approve: z.boolean(), note: z.string().trim().max(300).optional() }).strict();
const Policy = z.object({ adjustAloneUpTo: money }).strict();
const ListQ = z.object({ companyId: z.string().uuid().optional(), status: z.enum(['PENDING', 'APPLIED', 'REJECTED']).optional() });

type Row = { id: string; property_id: string; company_id: string; item_id: string; kind: 'WRITE_OFF' | 'CREDIT_NOTE'; amount_minor: string; tax_minor: string; currency: string; reason: string; doc_no: string | null;
  status: 'PENDING' | 'APPLIED' | 'REJECTED'; requested_by: string; requested_at: Date; decided_by: string | null; decided_at: Date | null; decision_note: string | null; applied_on: string | null };

@Injectable()
export class ArAdjustmentsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PmsPostingService) private readonly pms: PmsPostingService,
  ) {}

  private async limit(trx: Trx): Promise<bigint> {
    const p = await trx.selectFrom('ar_policy').select('adjust_alone_up_to_minor').executeTakeFirst();
    return BigInt(p?.adjust_alone_up_to_minor ?? 500000);
  }
  async policy() {
    return this.tdb.tx(async (trx) => ({ adjustAloneUpTo: fmt(await this.limit(trx), 'PKR') }));
  }
  async setPolicy(body: unknown) {
    const i = parse(Policy, body);
    return this.tdb.tx(async (trx) => {
      const before = await this.limit(trx);
      const v = Money.parse(i.adjustAloneUpTo, 'PKR').minor;
      await sql`INSERT INTO ar_policy (tenant_id, adjust_alone_up_to_minor, updated_by, updated_at) VALUES (${currentTenant().tenantId}, ${v.toString()}, ${currentTenant().actorId ?? null}, now())
        ON CONFLICT (tenant_id) DO UPDATE SET adjust_alone_up_to_minor = EXCLUDED.adjust_alone_up_to_minor, updated_by = EXCLUDED.updated_by, updated_at = now()`.execute(trx);
      await this.audit.record(trx, { action: 'ar.policy_update', resourceType: 'ar_policy', resourceId: currentTenant().tenantId, before: { adjustAloneUpTo: before.toString() }, after: { adjustAloneUpTo: v.toString() } });
      return { adjustAloneUpTo: fmt(v, 'PKR') };
    });
  }

  /** What is still open on a receivable: billed, less money applied, less adjustments applied and asked for (other than `except`). The caller holds the company's lock. */
  private async openOf(trx: Trx, itemId: string, except?: string) {
    const it = await trx.selectFrom('ar_item').selectAll().where('id', '=', itemId).executeTakeFirst();
    if (!it) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Receivable not found' });
    if (await trx.selectFrom('ar_item_void').select('item_id').where('item_id', '=', itemId).executeTakeFirst()) throw fail(409, 'ALREADY_VOID', 'This billing was cancelled');
    const paid = await trx.selectFrom('ar_allocation').select(sql<string>`coalesce(sum(applied_minor),0)::text`.as('s')).where('item_id', '=', itemId).executeTakeFirstOrThrow();
    const done = await trx.selectFrom('ar_item_adjust').select(sql<string>`coalesce(sum(amount_minor),0)::text`.as('s')).where('item_id', '=', itemId).executeTakeFirstOrThrow();
    const pending = await trx.selectFrom('ar_adjustment').select(sql<string>`coalesce(sum(amount_minor),0)::text`.as('s')).where('item_id', '=', itemId).where('status', '=', 'PENDING')
      .$if(!!except, (q) => q.where('id', '<>', except!)).executeTakeFirstOrThrow();
    return { it, open: BigInt(it.amount_minor) - BigInt(paid.s) - BigInt(done.s) - BigInt(pending.s) };
  }

  private async view(trx: Trx, ids: string[]) {
    if (!ids.length) return [];
    const rows = await trx.selectFrom('ar_adjustment as a').innerJoin('ar_item as i', 'i.id', 'a.item_id').innerJoin('company as c', 'c.id', 'a.company_id')
      .leftJoin('staff_user as rq', 'rq.id', 'a.requested_by').leftJoin('staff_user as dc', 'dc.id', 'a.decided_by')
      .select(['a.id', 'a.property_id', 'a.company_id', 'a.item_id', 'a.kind', 'a.amount_minor', 'a.tax_minor', 'a.currency', 'a.reason', 'a.doc_no', 'a.status', 'a.requested_by', 'a.requested_at', 'a.decided_by', 'a.decided_at', 'a.decision_note', 'a.applied_on',
        'c.name as company', 'i.confirmation_no', 'i.guest_name', 'rq.full_name as requested_name', 'dc.full_name as decided_name'])
      .where('a.id', 'in', ids).orderBy('a.requested_at', 'desc').execute();
    return rows.map((r) => ({
      id: r.id, companyId: r.company_id, company: r.company, itemId: r.item_id, confirmationNo: r.confirmation_no, guest: r.guest_name, kind: r.kind, amount: fmt(r.amount_minor, r.currency), tax: fmt(r.tax_minor, r.currency),
      reason: r.reason, docNo: r.doc_no, status: r.status, requestedBy: { id: r.requested_by, name: r.requested_name }, requestedAt: r.requested_at, decidedBy: r.decided_by ? { id: r.decided_by, name: r.decided_name } : null,
      decidedAt: r.decided_at, decisionNote: r.decision_note, appliedOn: r.applied_on ? String(r.applied_on).slice(0, 10) : null,
    }));
  }
  async list(q: unknown) {
    const i = parse(ListQ, q);
    return this.tdb.tx(async (trx) => {
      const ids = await trx.selectFrom('ar_adjustment').select('id').$if(!!i.companyId, (x) => x.where('company_id', '=', i.companyId!)).$if(!!i.status, (x) => x.where('status', '=', i.status!))
        .orderBy('requested_at', 'desc').limit(200).execute();
      return { items: await this.view(trx, ids.map((x) => x.id)), adjustAloneUpTo: fmt(await this.limit(trx), 'PKR') };
    });
  }

  /** Asks for a write-off or a credit note on a receivable. Within the set amount it is applied at once; above it, it waits for a second person. */
  async request(itemId: string, body: unknown) {
    const i = parse(Request, body);
    return this.tdb.tx(async (trx) => {
      const found = await trx.selectFrom('ar_item').select(['company_id']).where('id', '=', itemId).executeTakeFirst();
      if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Receivable not found' });
      await this.companies.row(trx, found.company_id, true);                                  // one change at a time on the company's account
      const { it, open } = await this.openOf(trx, itemId);
      const amount = Money.parse(i.amount, it.currency).minor;
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (amount > open) throw fail(422, 'ADJUST_TOO_LARGE', 'That is more than is open on this billing', { open: fmt(open > 0n ? open : 0n, it.currency) });
      const alone = amount <= await this.limit(trx);
      if (alone) this.companies.requireFreshMfa();
      const a = await trx.insertInto('ar_adjustment').values({ tenant_id: currentTenant().tenantId, property_id: it.property_id, company_id: it.company_id, item_id: it.id, kind: i.kind, amount_minor: amount.toString(),
        currency: it.currency, reason: i.reason, requested_by: currentTenant().actorId! }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'ar.adjust_request', resourceType: 'ar_item', resourceId: it.id, propertyId: it.property_id, after: { adjustmentId: a.id, kind: i.kind, amount: amount.toString(), needsApproval: !alone }, note: i.reason });
      if (alone) await this.applyIn(trx, a.id, currentTenant().actorId!, null);
      return (await this.view(trx, [a.id]))[0]!;
    });
  }

  /** A second person approves (and so applies) or turns down an adjustment above the set amount. */
  async decide(id: string, body: unknown) {
    const i = parse(Decide, body);
    return this.tdb.tx(async (trx) => {
      const head = await trx.selectFrom('ar_adjustment').select(['company_id']).where('id', '=', id).executeTakeFirst();
      if (!head) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Adjustment not found' });
      await this.companies.row(trx, head.company_id, true);
      const a = await trx.selectFrom('ar_adjustment').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
      if (a.status !== 'PENDING') throw fail(409, 'ADJUST_DECIDED', 'This adjustment was already decided');
      if (a.requested_by === currentTenant().actorId) throw fail(403, 'ADJUST_SELF', 'A different person must decide this adjustment');
      if (!i.approve && !i.note) throw fail(400, 'VALIDATION_FAILED', 'Say why it is turned down');
      this.companies.requireFreshMfa();
      if (i.approve) {
        const { open } = await this.openOf(trx, a.item_id, a.id);
        if (BigInt(a.amount_minor) > open) throw fail(409, 'ADJUST_TOO_LARGE', 'Less is open on this billing now than this adjustment asks for', { open: fmt(open > 0n ? open : 0n, a.currency) });
        await this.applyIn(trx, a.id, currentTenant().actorId!, i.note ?? null);
      } else {
        await trx.updateTable('ar_adjustment').set({ status: 'REJECTED', decided_by: currentTenant().actorId!, decided_at: new Date(), decision_note: i.note! }).where('id', '=', id).execute();
        await this.audit.record(trx, { action: 'ar.adjust_reject', resourceType: 'ar_item', resourceId: a.item_id, propertyId: a.property_id, after: { adjustmentId: id }, note: i.note });
      }
      return (await this.view(trx, [id]))[0]!;
    });
  }

  /** The bill's own share of tax: what a credit note of `amount` takes back. Charges, their tax and discounts on the billed folio, less anything reversed. */
  private async taxShare(trx: Trx, folioId: string, amount: bigint) {
    const r = await sql<{ gross: string; tax: string }>`
      SELECT coalesce(sum(p.amount_minor),0)::text AS gross, coalesce(sum(p.amount_minor) FILTER (WHERE p.posting_type = 'TAX'),0)::text AS tax
      FROM folio_posting p WHERE p.tenant_id = ${currentTenant().tenantId} AND p.folio_id = ${folioId} AND p.posting_type IN ('CHARGE','TAX','DISCOUNT')
        AND NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = p.tenant_id AND x.reverses_posting_id = p.id)`.execute(trx);
    const gross = BigInt(r.rows[0]!.gross), tax = BigInt(r.rows[0]!.tax);
    if (gross <= 0n || tax <= 0n) return 0n;
    const share = (amount * tax * 2n + gross) / (gross * 2n);                                   // rounded half up
    return share > amount ? amount : share;
  }

  private async applyIn(trx: Trx, id: string, deciderId: string, note: string | null) {
    const a = await trx.selectFrom('ar_adjustment').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    const it = await trx.selectFrom('ar_item').select(['id', 'folio_id', 'property_id']).where('id', '=', a.item_id).executeTakeFirstOrThrow();
    const p = await this.folios.property(trx, a.property_id);
    const amount = BigInt(a.amount_minor);
    const tax = a.kind === 'CREDIT_NOTE' ? await this.taxShare(trx, it.folio_id, amount) : 0n;
    const docNo = a.kind === 'CREDIT_NOTE' ? `${p.code}-CN${(await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${a.property_id}, 'credit_note', 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v.padStart(6, '0')}` : null;
    await trx.updateTable('ar_adjustment').set({ status: 'APPLIED', decided_by: deciderId, decided_at: new Date(), decision_note: note, applied_on: p.business_date, tax_minor: tax.toString(), doc_no: docNo }).where('id', '=', id).execute();
    await trx.insertInto('ar_item_adjust').values({ tenant_id: currentTenant().tenantId, adjustment_id: id, item_id: a.item_id, amount_minor: amount.toString() }).execute();
    await this.pms.onArAdjustment(trx, id);
    await this.audit.record(trx, { action: 'ar.adjust_apply', resourceType: 'ar_item', resourceId: a.item_id, propertyId: a.property_id, after: { adjustmentId: id, kind: a.kind, amount: a.amount_minor, tax: tax.toString(), docNo, by: deciderId }, note: a.reason });
    await this.outbox.publish(trx, { aggregateType: 'ar_item', aggregateId: a.item_id, eventType: 'CompanyAccountAdjusted', propertyId: a.property_id, businessDate: p.business_date,
      payload: { adjustmentId: id, itemId: a.item_id, companyId: a.company_id, kind: a.kind, amountMinor: a.amount_minor, taxMinor: tax.toString(), docNo } });
  }

  /** The printable note: a credit note with its number, or a write-off note for the file. */
  async printable(id: string) {
    return this.tdb.tx(async (trx) => {
      const v = (await this.view(trx, [id]))[0];
      if (!v) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Adjustment not found' });
      if (v.status !== 'APPLIED') throw fail(409, 'NOT_APPLIED', 'Only an applied adjustment can be printed');
      const co = await trx.selectFrom('company').select(['name', 'ntn', 'strn', 'address']).where('id', '=', v.companyId).executeTakeFirstOrThrow();
      const item = await trx.selectFrom('ar_item').select(['folio_id', 'item_date']).where('id', '=', v.itemId).executeTakeFirstOrThrow();
      const invoices = (await trx.selectFrom('invoice').select('number').where('folio_id', '=', item.folio_id).where('doc_type', '=', 'TAX_INVOICE').orderBy('number').execute()).map((x) => x.number);
      const issuer = (await trx.selectFrom('legal_entity').select(['name', 'ntn', 'strn']).orderBy('name').limit(1).executeTakeFirst()) ?? { name: '', ntn: null, strn: null };
      return renderAdjustmentHtml({ ...v, billedOn: String(item.item_date).slice(0, 10), invoices }, co, issuer);
    });
  }
}

const esc = (v: unknown): string => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const num = (a: { amount: string }) => { const [w = '0', f = '00'] = a.amount.split('.'); return `${w.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f.padEnd(2, '0')}`; };
function renderAdjustmentHtml(v: { kind: string; docNo: string | null; appliedOn: string | null; confirmationNo: string | null; guest: string | null; amount: { amount: string; currency: string }; tax: { amount: string; currency: string }; reason: string; billedOn: string; invoices: string[]; requestedBy: { name: string | null }; decidedBy: { name: string | null } | null },
  co: { name: string; ntn: string | null; strn: string | null; address: string | null }, issuer: { name: string; ntn: string | null; strn: string | null }) {
  const credit = v.kind === 'CREDIT_NOTE';
  const title = credit ? 'Credit note' : 'Write-off';
  const net = { amount: Money.ofMinor(Money.parse(v.amount.amount, v.amount.currency).minor - Money.parse(v.tax.amount, v.tax.currency).minor, v.amount.currency).toDecimalString() };
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)} ${esc(v.docNo ?? '')}</title><style>
body{font:14px/1.45 system-ui,sans-serif;color:#111;max-width:760px;margin:24px auto;padding:0 16px}h1{font-size:22px;margin:0 0 4px}table{width:100%;border-collapse:collapse;margin:12px 0}td,th{padding:6px 8px;border-bottom:1px solid #ddd;text-align:left}.r{text-align:right}.muted{color:#555}.box{display:flex;justify-content:space-between;gap:24px;flex-wrap:wrap}
@media print{body{margin:0}}</style></head><body>
<div class="box"><div><h1>${esc(title)}${v.docNo ? ` ${esc(v.docNo)}` : ''}</h1><div class="muted">${esc(issuer.name)}${issuer.ntn ? ` · NTN ${esc(issuer.ntn)}` : ''}${issuer.strn ? ` · STRN ${esc(issuer.strn)}` : ''}</div></div>
<div class="r"><div>Date: ${esc(v.appliedOn ?? '')}</div></div></div>
<p><strong>To:</strong> ${esc(co.name)}${co.ntn ? ` · NTN ${esc(co.ntn)}` : ''}${co.strn ? ` · STRN ${esc(co.strn)}` : ''}${co.address ? `<br>${esc(co.address)}` : ''}</p>
<table><tr><th>Against</th><td>Booking ${esc(v.confirmationNo ?? '')}${v.guest ? ` · ${esc(v.guest)}` : ''} · billed ${esc(v.billedOn)}${v.invoices.length ? ` · tax invoice ${esc(v.invoices.join(', '))}` : ''}</td></tr>
<tr><th>Reason</th><td>${esc(v.reason)}</td></tr></table>
<table><tr><th>${credit ? 'Amount before tax' : 'Amount written off'}</th><td class="r">${credit ? num(net) : num(v.amount)} ${esc(v.amount.currency)}</td></tr>
${credit ? `<tr><th>Tax taken back</th><td class="r">${num(v.tax)} ${esc(v.amount.currency)}</td></tr><tr><th>Total credited</th><td class="r"><strong>${num(v.amount)} ${esc(v.amount.currency)}</strong></td></tr>` : ''}</table>
<p class="muted">Asked by ${esc(v.requestedBy.name ?? '')}${v.decidedBy && v.decidedBy.name !== v.requestedBy.name ? ` · approved by ${esc(v.decidedBy.name ?? '')}` : ''}.</p>
</body></html>`;
}

@Controller('v1')
export class ArAdjustmentsController {
  constructor(@Inject(ArAdjustmentsService) private readonly svc: ArAdjustmentsService) {}
  @Get('ar/policy') @RequirePermission('company.view', ANY) policy() { return this.svc.policy(); }
  @Put('ar/policy') @RequirePermission('finance.setup', ANY) setPolicy(@Body() b: unknown) { return this.svc.setPolicy(b); }
  @Get('ar/adjustments') @RequirePermission('company.view', ANY) list(@Query() q: unknown) { return this.svc.list(q); }
  @Post('ar/items/:id/adjustments') @RequirePermission('ar.receipt', ANY) request(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.request(id, b); }
  @Post('ar/adjustments/:id/decide') @HttpCode(200) @RequirePermission('ar.verify', ANY) decide(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.decide(id, b); }
  @Get('ar/adjustments/:id/print') @RequirePermission('company.view', ANY)
  async print(@Param('id', uuid()) id: string, @Res() reply: FastifyReply) {
    reply.header('content-type', 'text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'").header('x-content-type-options', 'nosniff').send(await this.svc.printable(id));
  }
}
