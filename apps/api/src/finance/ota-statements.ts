import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import { SourceCode, isOta } from '../reservations/sources.js';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CommissionAccrualService } from './commissions.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const cell = z.union([z.string(), z.number()]).nullish().transform((v) => (v === null || v === undefined ? '' : String(v).trim()));
const Row = z.object({ ref: cell, guest: cell, gross: cell, commission: cell, net: cell });
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const In = z.object({ source: SourceCode.refine((s) => isOta(s) || s === 'TRAVEL_AGENT', 'an online travel agency or travel agents'), reference: z.string().trim().min(2).max(80), date: date.optional(), rows: z.array(Row).min(1).max(500),
  method: z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']).optional(), paymentAccountId: z.string().uuid().nullish(), adjust: z.boolean().default(false) }).strict();
type Status = 'MATCHED' | 'DIFFERS' | 'NOT_FOUND' | 'AMBIGUOUS' | 'NOT_ACCRUED' | 'ALREADY_SETTLED' | 'WRONG_KIND' | 'OTHER_AGENT' | 'DUPLICATE_IN_FILE' | 'INVALID';
interface Line { row: number; ref: string; guest: string; status: Status; errors: string[]; gross: bigint | null; commission: bigint | null; net: bigint | null; reservationId?: string; confirmationNo?: string; accrued?: bigint; difference?: bigint; accrualIds?: string[]; how?: 'PAID' | 'DEDUCTED' }

/** Match an OTA's statement (what it paid us net of commission, or its commission invoice) to our bookings and to the commission already worked out; the rows that agree are settled, the rest are shown with their difference. */
@Injectable()
export class OtaStatementsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CommissionAccrualService) private readonly comm: CommissionAccrualService, @Inject(AuditService) private readonly audit: AuditService) {}

  private money(raw: string, cur: string): bigint | null | 'BAD' {
    const t = raw.replace(/[,\s]/g, '').replace(/^(PKR|Rs\.?)/i, ''); if (!t) return null; if (!/^\d+(\.\d{1,2})?$/.test(t)) return 'BAD'; return Money.parse(t, cur).minor;
  }
  private async classify(trx: Trx, propertyId: string, i: z.infer<typeof In>): Promise<{ lines: Line[]; cur: string; how: 'PAID' | 'DEDUCTED' | null }> {
    const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
    const parsed = i.rows.map((r, k) => {
      const errors: string[] = []; const g = this.money(r.gross, cur), c = this.money(r.commission, cur), n = this.money(r.net, cur);
      if (!r.ref) errors.push('REF_REQUIRED'); if (g === 'BAD' || c === 'BAD' || n === 'BAD') errors.push('AMOUNT_INVALID');
      let commission = c === 'BAD' ? null : c; const gross = g === 'BAD' ? null : g, net = n === 'BAD' ? null : n;
      if (commission === null && gross !== null && net !== null) { if (gross >= net) commission = gross - net; else errors.push('AMOUNT_INVALID'); }
      if (commission === null && !errors.length) errors.push('COMMISSION_REQUIRED');
      return { k, r, errors, gross, net, commission };
    });
    const refs = [...new Set(parsed.filter((p) => p.r.ref).map((p) => p.r.ref.toLowerCase()))];
    const res = refs.length ? await trx.selectFrom('reservation').select(['id', 'external_ref', 'confirmation_no']).where('property_id', '=', propertyId).where('source', '=', i.source)
      .where((eb) => eb.or([eb(sql<string>`lower(external_ref)`, 'in', refs), eb(sql<string>`lower(confirmation_no)`, 'in', refs)])).execute() : [];
    const accs = res.length ? await trx.selectFrom('commission_accrual').select(['id', 'reservation_id', 'amount_minor', 'status', 'settlement', 'agent_id']).where('reservation_id', 'in', res.map((x) => x.id)).where("status", "<>", "CANCELLED").execute() : [];
    const seen = new Set<string>(); const lines: Line[] = []; let how: 'PAID' | 'DEDUCTED' | null = null;
    // a statement is one agent's (or one OTA's): its first stay names the agent, as it names the kind; another agent's stays are left (D-103)
    let agentOf: string | null | undefined;
    for (const p of parsed) {
      const base: Line = { row: p.k + 1, ref: p.r.ref, guest: p.r.guest, status: 'INVALID', errors: p.errors, gross: p.gross, commission: p.commission, net: p.net };
      if (p.errors.length) { lines.push(base); continue; }
      const key = p.r.ref.toLowerCase(); if (seen.has(key)) { lines.push({ ...base, status: 'DUPLICATE_IN_FILE', errors: ['DUPLICATE_IN_FILE'] }); continue; } seen.add(key);
      const hit = res.filter((x) => x.external_ref?.toLowerCase() === key || x.confirmation_no.toLowerCase() === key);
      if (hit.length === 0) { lines.push({ ...base, status: 'NOT_FOUND', errors: ['NOT_FOUND'] }); continue; } if (hit.length > 1) { lines.push({ ...base, status: 'AMBIGUOUS', errors: ['AMBIGUOUS'] }); continue; }
      const rv = hit[0]!; const mine = accs.filter((a) => a.reservation_id === rv.id); const open = mine.filter((a) => a.status === 'ACCRUED');
      const withRes = { ...base, reservationId: rv.id, confirmationNo: rv.confirmation_no };
      if (!mine.length) { lines.push({ ...withRes, status: 'NOT_ACCRUED', errors: ['NOT_ACCRUED'] }); continue; }
      if (!open.length) { lines.push({ ...withRes, status: 'ALREADY_SETTLED', errors: ['ALREADY_SETTLED'] }); continue; }
      const h = open[0]!.settlement === 'WE_PAY' ? 'PAID' as const : 'DEDUCTED' as const; if (!how) how = h;
      if (h !== how || open.some((a) => a.settlement !== open[0]!.settlement)) { lines.push({ ...withRes, status: 'WRONG_KIND', errors: ['WRONG_KIND'] }); continue; }
      const ag = open[0]!.agent_id ?? null; if (agentOf === undefined) agentOf = ag;
      if (ag !== agentOf || open.some((a) => (a.agent_id ?? null) !== ag)) { lines.push({ ...withRes, status: 'OTHER_AGENT', errors: ['OTHER_AGENT'] }); continue; }
      const accrued = open.reduce((s, a) => s + BigInt(a.amount_minor), 0n); const diff = p.commission! - accrued;
      lines.push({ ...withRes, accrued, difference: diff, accrualIds: open.map((a) => a.id), how: h, status: diff === 0n ? 'MATCHED' : 'DIFFERS', errors: [] });
    }
    return { lines, cur, how };
  }
  private view(l: Line, cur: string) {
    const f = (v: bigint | null | undefined) => (v === null || v === undefined ? null : Money.ofMinor(v, cur).toDecimalString());
    return { row: l.row, ref: l.ref, guest: l.guest, status: l.status, errors: l.errors, confirmationNo: l.confirmationNo ?? null, gross: f(l.gross), commission: f(l.commission), net: f(l.net), accrued: f(l.accrued), difference: f(l.difference) };
  }
  private summary(lines: Line[], cur: string, how: string | null, adjust: boolean) {
    const count = (s: Status) => lines.filter((l) => l.status === s).length; const settle = lines.filter((l) => this.willSettle(l, how, adjust));
    return { total: lines.length, matched: count('MATCHED'), differs: count('DIFFERS'), notFound: count('NOT_FOUND') + count('AMBIGUOUS'), notAccrued: count('NOT_ACCRUED'), alreadySettled: count('ALREADY_SETTLED'), invalid: count('INVALID') + count('DUPLICATE_IN_FILE') + count('WRONG_KIND') + count('OTHER_AGENT'),
      how, willSettle: settle.length, statementTotal: Money.ofMinor(settle.reduce((s, l) => s + (l.commission ?? 0n), 0n), cur).toDecimalString(), accruedTotal: Money.ofMinor(settle.reduce((s, l) => s + (l.accrued ?? 0n), 0n), cur).toDecimalString() };
  }
  /** Exact rows settle. A row that differs settles too when we pay against an invoice (the difference is expense or saving), or when asked to follow the OTA's figure for a single stay. */
  private willSettle(l: Line, how: string | null, adjust: boolean) { return l.status === 'MATCHED' || (l.status === 'DIFFERS' && (how === 'PAID' || (adjust && (l.accrualIds?.length ?? 0) === 1))); }

  async preview(propertyId: string, i: z.infer<typeof In>) {
    return this.tdb.tx(async (trx) => { const { lines, cur, how } = await this.classify(trx, propertyId, i); return { summary: this.summary(lines, cur, how, i.adjust), rows: lines.map((l) => this.view(l, cur)) }; });
  }
  async commit(propertyId: string, userId: string, i: z.infer<typeof In>) {
    return this.tdb.tx(async (trx) => {
      if (await trx.selectFrom('ota_statement').select('id').where('property_id', '=', propertyId).where('source', '=', i.source).where('reference', '=', i.reference).executeTakeFirst()) throw err(409, 'STATEMENT_EXISTS', 'A statement with this reference has already been matched');
      const { lines, cur, how } = await this.classify(trx, propertyId, i); const chosen = lines.filter((l) => this.willSettle(l, how, i.adjust));
      if (!chosen.length || !how) throw err(422, 'NOTHING_TO_SETTLE', 'No row on this statement can be settled yet. Check the list and try again.', { summary: this.summary(lines, cur, how, i.adjust) });
      const bd = String((await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow()).business_date).slice(0, 10);
      const adjusted = new Set<number>();
      if (how === 'DEDUCTED') for (const l of chosen) if (l.status === 'DIFFERS') { await this.comm.adjustIn(trx, propertyId, l.accrualIds![0]!, userId, { amount: Money.ofMinor(l.commission!, cur).toDecimalString(), reason: `Per ${i.source} statement ${i.reference}` }); adjusted.add(l.row); }
      const total = chosen.reduce((s, l) => s + l.commission!, 0n); const stmtDate = i.date ?? bd;
      const st = await this.comm.settleIn(trx, propertyId, userId, { ids: chosen.flatMap((l) => l.accrualIds!), how, reference: i.reference, date: stmtDate, ...(how === 'PAID' ? { method: i.method, paymentAccountId: i.paymentAccountId ?? null, actual: Money.ofMinor(total, cur).toDecimalString() } : {}) } as never);
      const sid = (await trx.insertInto('ota_statement').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, source: i.source, reference: i.reference, statement_date: stmtDate, how, settlement_id: st.id, rows_total: lines.length, rows_settled: chosen.length, statement_minor: total.toString(),
        accrued_minor: chosen.reduce((s, l) => s + (l.accrued ?? 0n), 0n).toString(), created_by: userId } as never).returning('id').executeTakeFirstOrThrow()).id;
      await trx.insertInto('ota_statement_line').values(lines.map((l) => ({ tenant_id: currentTenant().tenantId, statement_id: sid, row_no: l.row, booking_ref: l.ref || '—', guest: l.guest || null, gross_minor: l.gross?.toString() ?? null, commission_minor: l.commission?.toString() ?? null, net_minor: l.net?.toString() ?? null,
        reservation_id: l.reservationId ?? null, accrued_minor: l.accrued?.toString() ?? null, status: l.status, outcome: chosen.includes(l) ? (adjusted.has(l.row) ? 'ADJUSTED_AND_SETTLED' : 'SETTLED') : 'LEFT' })) as never).execute();
      await this.audit.record(trx, { action: 'commission.statement', resourceType: 'ota_statement', resourceId: sid, propertyId, after: { source: i.source, reference: i.reference, how, rows: lines.length, settled: chosen.length, total: total.toString() } });
      return { id: sid, settled: chosen.length, left: lines.length - chosen.length, how, statement: Money.ofMinor(total, cur).toDecimalString(), difference: st.difference, summary: this.summary(lines, cur, how, i.adjust), rows: lines.map((l) => ({ ...this.view(l, cur), outcome: chosen.includes(l) ? (adjusted.has(l.row) ? 'ADJUSTED_AND_SETTLED' : 'SETTLED') : 'LEFT' })) };
    });
  }
  async list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await trx.selectFrom('ota_statement').selectAll().where('property_id', '=', propertyId).orderBy('created_at', 'desc').limit(100).execute();
      return { items: rows.map((r) => ({ id: r.id, source: r.source, reference: r.reference, date: String(r.statement_date).slice(0, 10), how: r.how, rows: r.rows_total, settled: r.rows_settled, statement: Money.ofMinor(BigInt(r.statement_minor), cur).toDecimalString(), accrued: Money.ofMinor(BigInt(r.accrued_minor), cur).toDecimalString(), difference: Money.ofMinor(BigInt(r.statement_minor) - BigInt(r.accrued_minor), cur).toDecimalString() })) };
    });
  }
}

@Controller('v1/properties/:propertyId/commission/matching')
export class OtaStatementsController {
  constructor(@Inject(OtaStatementsService) private readonly svc: OtaStatementsService) {}
  @Get() @RequirePermission('finance.view', P) list(@Param('propertyId', uuid()) pid: string) { return this.svc.list(pid); }
  @Post('preview') @HttpCode(200) @RequirePermission('finance.view', P) preview(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.preview(pid, parse(In, b)); }
  @Post() @RequirePermission('finance.approve', P) commit(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.commit(pid, me(), parse(In, b)); }
}
