import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BookPostingService } from './book-posting.js';
import { CardSettlementPosting } from './card-settlements.js';
import { FinanceService } from './finance.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-11-20');

/** Where each kind of PMS money lands by default, as account codes of the standard hotel chart. */
export const DEFAULT_MAP: Record<string, { code: string; label: string }> = {
  GUEST_LEDGER: { code: '1250', label: 'What in-house guests owe (guest ledger)' }, ADVANCE: { code: '2100', label: 'Money guests paid before it was earned (advances)' },
  CASH: { code: '1010', label: 'Cash received' }, PETTY: { code: '1040', label: 'Petty cash' }, SHORTOVER: { code: '5210', label: 'Cash shortages and excesses' }, CARD: { code: '2130', label: 'Card payments (until the bank settles)' }, WALLET: { code: '2130', label: 'Wallet payments (until settled)' }, BANK_TRANSFER: { code: '1800', label: 'Bank transfers to an account not yet mapped' },
  COMMISSION_EXPENSE: { code: '5120', label: 'Commission to online travel agents and agents (expense)' }, COMMISSION_PAYABLE: { code: '2020', label: 'Commission owed to online travel agents and agents' },
  DUE_FROM: { code: '1700', label: 'Owed to this branch by another branch (a booking moved here with its deposit)' }, DUE_TO: { code: '2200', label: 'Owed by this branch to another branch (a booking moved away with its deposit)' },
  SECURITY_DEPOSIT: { code: '2110', label: 'Security deposits held for guests (to be handed back)' }, LOYALTY: { code: '5230', label: 'Loyalty points used to pay guest bills (what the programme costs)' }, CARD_FEE: { code: '5130', label: 'Fees the bank or gateway keeps when it pays out card and wallet money' },
  AR: { code: '1200', label: 'Billed to a company (receivable)' }, BAD_DEBT: { code: '5220', label: 'Company bills written off (bad debts)' }, CREDIT_NOTE: { code: '4110', label: 'Credit notes given to companies (less revenue)' }, OTA: { code: '1210', label: 'Billed to an online travel agent (receivable)' }, TAX: { code: '2140', label: 'Tax charged to guests' }, WHT: { code: '1310', label: 'Tax withheld by a company paying us' },
  'REV:ROOM': { code: '4010', label: 'Room charges' }, 'REV:ROOM_EXTRAS': { code: '4030', label: 'Extra person, bed, meals' }, 'REV:FNB': { code: '4060', label: 'Food and beverage' }, 'REV:FNB_DIGITAL': { code: '4060', label: 'Food and beverage (paid digitally)' },
  'REV:LAUNDRY': { code: '4040', label: 'Laundry' }, 'REV:TRANSPORT_OWNED': { code: '4070', label: 'Transport (our vehicle)' }, 'REV:TRANSPORT_THIRDPARTY': { code: '4070', label: 'Transport (hired)' }, 'REV:MINIBAR': { code: '4080', label: 'Minibar' },
  'REV:MISC': { code: '4080', label: 'Miscellaneous' }, 'REV:HALL': { code: '4080', label: 'Conference room hire' }, 'REV:CANCEL_FEE': { code: '4090', label: 'Late cancellation fees' }, 'REV:NOSHOW_FEE': { code: '4090', label: 'No-show fees' }, 'REV:DEFAULT': { code: '4080', label: 'Any other charge' },
};
/** Accounts the standard chart does not have, made the first time a posting needs them (a credit note account counts against revenue). */
export const MADE_ON_USE: Record<string, { name: string; type: 'EXPENSE' | 'REVENUE'; parent: string }> = {
  BAD_DEBT: { name: 'Bad Debts Written Off', type: 'EXPENSE', parent: '5000' }, LOYALTY: { name: 'Loyalty Points Redeemed', type: 'EXPENSE', parent: '5000' }, CREDIT_NOTE: { name: 'Credit Notes and Allowances', type: 'REVENUE', parent: '4000' },
};
const KEY = /^(GUEST_LEDGER|ADVANCE|DUE_FROM|DUE_TO|SECURITY_DEPOSIT|LOYALTY|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CARD_FEE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|BAD_DEBT|CREDIT_NOTE|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$/;
const Enable = z.object({ from: date }).strict();
const MapIn = z.object({ account: z.string().regex(/^[0-9]{4,8}$/).nullable() }).strict();
const RangeQ = z.object({ from: date, to: date });

interface PRow { id: string; property_id: string; folio_id: string; posting_type: string; txn_code: string; description: string | null; amount_minor: string; business_date: string; reverses_posting_id: string | null; parent_posting_id: string | null; payment_id: string | null; source_type?: string | null; source_ref?: string | null }

/** Turns what the PMS already records into balanced ledger entries, in the same transaction, once per source event. A failure never blocks the hotel: it goes to the exceptions list. */
@Injectable()
export class PmsPostingService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(BookPostingService) private readonly books: BookPostingService,
    @Inject(CardSettlementPosting) private readonly cards: CardSettlementPosting) {}

  async enabledFrom(trx: Trx): Promise<string | null> { return this.from(trx); }
  private async from(trx: Trx): Promise<string | null> { return (await trx.selectFrom('gl_settings').select('pms_posting_from').executeTakeFirst())?.pms_posting_from ?? null; }
  private async exception(trx: Trx, module: string, eventId: string, propertyId: string | null, reason: string) {
    await sql`INSERT INTO finance_exception (tenant_id, property_id, source_module, source_event_id, reason) VALUES (${currentTenant().tenantId}, ${propertyId}, ${module}, ${eventId}, ${reason.slice(0, 400)})
      ON CONFLICT (tenant_id, source_module, source_event_id) DO UPDATE SET reason = EXCLUDED.reason, attempts = finance_exception.attempts + 1, status = 'OPEN', resolved_at = NULL`.execute(trx);
  }
  private async guarded(trx: Trx, module: string, eventId: string, propertyId: string | null, fn: () => Promise<void>) {
    await sql`SAVEPOINT pms_post`.execute(trx);
    try { await fn(); await sql`RELEASE SAVEPOINT pms_post`.execute(trx); }
    catch (e) {
      await sql`ROLLBACK TO SAVEPOINT pms_post`.execute(trx);
      await this.exception(trx, module, eventId, propertyId, e instanceof HttpException ? String((e.getResponse() as { message?: string }).message ?? e.message) : (e as Error).message);
    }
  }
  private async account(trx: Trx, key: string): Promise<string> {
    let r = await trx.selectFrom('gl_posting_map').select('account_id').where('key', '=', key).executeTakeFirst();
    if (!r && (key === 'SECURITY_DEPOSIT' || key === 'COMMISSION_EXPENSE' || key === 'COMMISSION_PAYABLE' || key === 'DUE_FROM' || key === 'DUE_TO')) {              // added after some businesses switched posting on: fill its standard account the first time it is needed
      const a = await trx.selectFrom('gl_account').select('id').where('code', '=', DEFAULT_MAP[key]!.code).where('is_group', '=', false).where('active', '=', true).executeTakeFirst();
      if (a) { await sql`INSERT INTO gl_posting_map (tenant_id, key, account_id) VALUES (${currentTenant().tenantId}, ${key}, ${a.id}) ON CONFLICT DO NOTHING`.execute(trx); r = { account_id: a.id }; }
    }
    if (!r && MADE_ON_USE[key]) {                                    // not in the standard chart: made under its group the first time it is needed, then mapped
      const m = MADE_ON_USE[key]!;
      let a = await trx.selectFrom('gl_account').select('id').where('code', '=', DEFAULT_MAP[key]!.code).where('is_group', '=', false).where('active', '=', true).executeTakeFirst();
      if (!a && (await trx.selectFrom('gl_account').select('id').limit(1).executeTakeFirst())) {
        const parent = await trx.selectFrom('gl_account').select('id').where('code', '=', m.parent).executeTakeFirst();
        a = await trx.insertInto('gl_account').values({ tenant_id: currentTenant().tenantId, code: DEFAULT_MAP[key]!.code, name: m.name, parent_id: parent?.id ?? null, account_type: m.type, normal_balance: m.type === 'EXPENSE' ? 'DEBIT' : 'CREDIT', is_group: false, created_by: currentTenant().actorId ?? null } as never).returning('id').executeTakeFirstOrThrow();
      }
      if (a) { await sql`INSERT INTO gl_posting_map (tenant_id, key, account_id) VALUES (${currentTenant().tenantId}, ${key}, ${a.id}) ON CONFLICT DO NOTHING`.execute(trx); r = { account_id: a.id }; }
    }
    if (!r) throw err(409, 'NOT_MAPPED', `No ledger account is set for “${DEFAULT_MAP[key]?.label ?? key}”. Set it under Finance → PMS posting.`);
    return r.account_id;
  }

  /** Called right after any guest-folio entry is written. */
  async onFolioPosting(trx: Trx, postingId: string): Promise<void> {
    const from = await this.from(trx); if (!from) return;
    const p = await trx.selectFrom('folio_posting').select(['id', 'property_id', 'folio_id', 'posting_type', 'txn_code', 'description', 'amount_minor', 'business_date', 'reverses_posting_id', 'parent_posting_id', 'payment_id', 'source_type', 'source_ref']).where('id', '=', postingId).executeTakeFirst() as PRow | undefined;
    if (!p || p.business_date < from) return;
    await this.guarded(trx, 'PMS_FOLIO', p.id, p.property_id, () => this.postFolio(trx, p));
  }

  private async revenueKey(trx: Trx, txn: string, parentId: string | null): Promise<string> {
    let t = txn;
    if (t === 'ROOM_DISCOUNT') t = 'ROOM';
    else if (t === 'DISCOUNT' && parentId) t = (await trx.selectFrom('folio_posting').select('txn_code').where('id', '=', parentId).executeTakeFirst())?.txn_code ?? 'DEFAULT';
    const k = `REV:${t}`;
    return (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', k).executeTakeFirst()) ? k : 'REV:DEFAULT';
  }
  private async moneyKey(trx: Trx, paymentId: string | null): Promise<string> {
    const pay = paymentId ? await trx.selectFrom('payment').select(['method', 'payment_account_id']).where('id', '=', paymentId).executeTakeFirst() : null;
    if (!pay) return 'CASH';
    if (pay.payment_account_id && (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', `PAYACC:${pay.payment_account_id}`).executeTakeFirst())) return `PAYACC:${pay.payment_account_id}`;
    return pay.method === 'CASH' ? 'CASH' : pay.method === 'CARD_SLIP' ? 'CARD' : pay.method === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER';
  }

  private async postFolio(trx: Trx, p: PRow) {
    let type = p.posting_type, txn = p.txn_code, paymentId = p.payment_id, parentId = p.parent_posting_id;
    if (type === 'REVERSAL' && p.reverses_posting_id) {                     // a reversal lands where the original did, the other way round
      const o = await trx.selectFrom('folio_posting').select(['posting_type', 'txn_code', 'payment_id', 'parent_posting_id']).where('id', '=', p.reverses_posting_id).executeTakeFirst();
      if (o) { type = o.posting_type; txn = o.txn_code; paymentId = o.payment_id ?? paymentId; parentId = o.parent_posting_id; }
    }
    const a = BigInt(p.amount_minor); if (a === 0n) return;
    const f = await trx.selectFrom('folio').select(['folio_no']).where('id', '=', p.folio_id).executeTakeFirstOrThrow();
    const total = BigInt((await sql<{ s: string }>`SELECT coalesce(sum(amount_minor),0)::text AS s FROM folio_posting WHERE folio_id = ${p.folio_id}`.execute(trx)).rows[0]!.s);
    const before = total - a;                                                    // the folio balance just before this entry (it is the newest)
    const pos = (x: bigint) => (x > 0n ? x : 0n);
    const d1250 = pos(before + a) - pos(before);                                // growth in what guests owe
    const d2100 = pos(-(before + a)) - pos(-before);                            // growth in what we hold for guests in advance
    let counter: string;
    if (type === 'TAX') counter = 'TAX';
    else if (txn === 'BRANCH_TRANSFER_OUT' || txn === 'BRANCH_TRANSFER_IN') counter = txn === 'BRANCH_TRANSFER_OUT' ? 'DUE_TO' : 'DUE_FROM';   // a booking moved between branches with its deposit: one branch now owes the other
    else if (txn.startsWith('GROUP_TRANSFER')) counter = 'GUEST_LEDGER';            // a guest's bill moved onto the group bill (or back): it stays inside the guest ledger
    else if (txn === 'PAID_OUT') counter = 'CASH';                                   // cash handed out of the drawer for the guest (a taxi): the guest owes it, and the drawer holds that much less; it is not revenue
    else if (type === 'PAYMENT' || type === 'DEPOSIT_RECEIVED' || type === 'REFUND') counter = txn === 'AR_TRANSFER' ? 'AR' : txn === 'OTA_TRANSFER' ? 'OTA' : txn === 'DEPOSIT_APPLIED' ? 'SECURITY_DEPOSIT' : txn === 'PAY_POINTS' ? 'LOYALTY' : await this.moneyKey(trx, paymentId);   // points a member used on the bill (D9) are the programme's cost, not money in
    else counter = await this.revenueKey(trx, txn, parentId);
    const want: Array<[string, bigint]> = [['GUEST_LEDGER', d1250], ['ADVANCE', -d2100], [counter, -a]];   // debit-positive
    const lines: Array<{ accountId: string; propertyId: string | null; debit: bigint; credit: bigint; description: string | null; reference: string | null }> = [];
    const merged = new Map<string, bigint>(); for (const [key, v] of want) merged.set(key, (merged.get(key) ?? 0n) + v);          // the same account twice becomes one line
    if ([...merged.values()].every((v) => v === 0n)) return;
    const other = counter === 'DUE_TO' || counter === 'DUE_FROM' ? await this.otherBranch(trx, p) : null;
    for (const [key, v] of merged) { if (v === 0n) continue; lines.push({ accountId: await this.account(trx, key), propertyId: p.property_id, debit: v > 0n ? v : 0n, credit: v < 0n ? -v : 0n, description: p.description, reference: f.folio_no, ...(key === counter && other ? { counterpartyPropertyId: other } : {}) }); }
    await this.fin.postSystem(trx, { type: 'PMS', date: p.business_date, narration: `${f.folio_no}: ${p.description ?? txn}`, module: 'PMS_FOLIO', eventId: p.id, lines });
  }

  /** The branch on the other side of a deposit moved with a booking: kept on the posting (or on the one it reverses). */
  private async otherBranch(trx: Trx, p: PRow): Promise<string | null> {
    const src = p.reverses_posting_id ? await trx.selectFrom('folio_posting').select(['source_type', 'source_ref']).where('id', '=', p.reverses_posting_id).executeTakeFirst() : p;
    return src?.source_type === 'BRANCH_MOVE' ? src.source_ref ?? null : null;
  }

  /** A security deposit taken from, or handed back to, a guest: money in or out against the deposits-held liability. */
  async onSecurityDeposit(trx: Trx, e: { propertyId: string; eventId: string; direction: 'IN' | 'OUT'; amount: bigint; date: string; method: string; paymentAccountId: string | null; reference: string | null; description: string }): Promise<void> {
    const from = await this.from(trx); if (!from || e.date < from) return;
    await this.guarded(trx, 'PMS_SEC_DEPOSIT', e.eventId, e.propertyId, async () => {
      const key = e.paymentAccountId && (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', `PAYACC:${e.paymentAccountId}`).executeTakeFirst()) ? `PAYACC:${e.paymentAccountId}` : e.method === 'CASH' ? 'CASH' : e.method === 'CARD_SLIP' ? 'CARD' : e.method === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER';
      const money = await this.account(trx, key), held = await this.account(trx, 'SECURITY_DEPOSIT'); const inn = e.direction === 'IN';
      await this.fin.postSystem(trx, { type: 'PMS', date: e.date, narration: e.description, module: 'PMS_SEC_DEPOSIT', eventId: e.eventId, lines: [
        { accountId: money, propertyId: e.propertyId, debit: inn ? e.amount : 0n, credit: inn ? 0n : e.amount, description: e.description, reference: e.reference },
        { accountId: held, propertyId: e.propertyId, debit: inn ? 0n : e.amount, credit: inn ? e.amount : 0n, description: e.description, reference: e.reference }] });
    });
  }

  /** Commission earned by an OTA or agent on a completed stay: an expense, and something we owe (or they will keep). */
  async onCommissionAccrual(trx: Trx, e: { propertyId: string; eventId: string; amount: bigint; date: string; description: string; reference: string | null }): Promise<void> {
    await this.guarded(trx, 'PMS_COMMISSION', e.eventId, e.propertyId, async () => {
      await this.fin.postSystem(trx, { type: 'PMS', date: e.date, narration: e.description, module: 'PMS_COMMISSION', eventId: e.eventId, lines: [
        { accountId: await this.account(trx, 'COMMISSION_EXPENSE'), propertyId: e.propertyId, debit: e.amount > 0n ? e.amount : 0n, credit: e.amount < 0n ? -e.amount : 0n, description: e.description, reference: e.reference },     // a negative amount corrects an earlier one
        { accountId: await this.account(trx, 'COMMISSION_PAYABLE'), propertyId: e.propertyId, debit: e.amount < 0n ? -e.amount : 0n, credit: e.amount > 0n ? e.amount : 0n, description: e.description, reference: e.reference }] });
    });
  }
  /** The commission is cleared: we paid it (the invoice may differ from what we accrued — the difference is expense or saving), or the OTA kept it out of what it paid us (clearing the receivable). */
  async onCommissionSettlement(trx: Trx, e: { propertyId: string; eventId: string; how: 'PAID' | 'DEDUCTED'; accrued: bigint; actual: bigint; date: string; method: string | null; paymentAccountId: string | null; reference: string | null; description: string }): Promise<void> {
    await this.guarded(trx, 'PMS_COMMISSION_SETTLE', e.eventId, e.propertyId, async () => {
      const l = (accountId: string, debit: bigint, credit: bigint) => ({ accountId, propertyId: e.propertyId, debit, credit, description: e.description, reference: e.reference });
      const lines = [l(await this.account(trx, 'COMMISSION_PAYABLE'), e.accrued, 0n)];
      if (e.how === 'DEDUCTED') lines.push(l(await this.account(trx, 'OTA'), 0n, e.accrued));
      else {
        const m = e.method ?? 'BANK_TRANSFER';
        const key = e.paymentAccountId && (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', `PAYACC:${e.paymentAccountId}`).executeTakeFirst()) ? `PAYACC:${e.paymentAccountId}` : m === 'CASH' ? 'CASH' : m === 'CARD_SLIP' ? 'CARD' : m === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER';
        if (e.actual > 0n) lines.push(l(await this.account(trx, key), 0n, e.actual));
        const diff = e.actual - e.accrued;                                  // the invoice was more (expense) or less (saving) than we accrued
        if (diff > 0n) lines.push(l(await this.account(trx, 'COMMISSION_EXPENSE'), diff, 0n)); else if (diff < 0n) lines.push(l(await this.account(trx, 'COMMISSION_EXPENSE'), 0n, -diff));
      }
      await this.fin.postSystem(trx, { type: 'PMS', date: e.date, narration: e.description, module: 'PMS_COMMISSION_SETTLE', eventId: e.eventId, lines });
    });
  }

  /** A company's payment of what it was billed (verified): money in, receivable cleared, any tax it withheld shown separately. */
  async onCompanyReceipt(trx: Trx, receiptId: string): Promise<void> {
    const from = await this.from(trx); if (!from) return;
    const r = await trx.selectFrom('ar_receipt').select(['id', 'method', 'amount_minor', 'withheld_minor', 'reference', 'payment_account_id', 'received_on', 'cleared_on']).where('id', '=', receiptId).executeTakeFirst();
    if (!r) return;
    const date = String(r.cleared_on ?? r.received_on).slice(0, 10);                  // a cheque is money from the day it cleared
    if (date < from) return;
    await this.guarded(trx, 'PMS_AR_RECEIPT', r.id, null, async () => {
      const amt = BigInt(r.amount_minor), wht = BigInt(r.withheld_minor);
      const key = r.payment_account_id && (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', `PAYACC:${r.payment_account_id}`).executeTakeFirst()) ? `PAYACC:${r.payment_account_id}` : r.method === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER';
      const lines = [{ accountId: await this.account(trx, key), propertyId: null, debit: amt, credit: 0n, description: `Company payment ${r.reference}`, reference: r.reference }] as Array<{ accountId: string; propertyId: string | null; debit: bigint; credit: bigint; description: string | null; reference: string | null }>;
      if (wht > 0n) lines.push({ accountId: await this.account(trx, 'WHT'), propertyId: null, debit: wht, credit: 0n, description: 'Tax withheld by the company', reference: r.reference });
      lines.push({ accountId: await this.account(trx, 'AR'), propertyId: null, debit: 0n, credit: amt + wht, description: `Company payment ${r.reference}`, reference: r.reference });
      await this.fin.postSystem(trx, { type: 'PMS', date, narration: `Company receipt ${r.reference}`, module: 'PMS_AR_RECEIPT', eventId: r.id, lines });
    });
  }

  /** A company's bill reduced (Phase 2 D2): a write-off is a bad-debt expense; a credit note takes back revenue and its share of the tax. Either clears the receivable. */
  async onArAdjustment(trx: Trx, adjustmentId: string): Promise<void> {
    const from = await this.from(trx); if (!from) return;
    const a = await trx.selectFrom('ar_adjustment').select(['id', 'property_id', 'kind', 'amount_minor', 'tax_minor', 'doc_no', 'applied_on', 'reason']).where('id', '=', adjustmentId).where('status', '=', 'APPLIED').executeTakeFirst();
    if (!a || String(a.applied_on).slice(0, 10) < from) return;
    await this.guarded(trx, 'PMS_AR_ADJUSTMENT', a.id, a.property_id, async () => {
      const amt = BigInt(a.amount_minor), tax = BigInt(a.tax_minor);
      const what = a.kind === 'WRITE_OFF' ? 'Written off' : `Credit note ${a.doc_no ?? ''}`.trim();
      const lines: Array<{ accountId: string; propertyId: string | null; debit: bigint; credit: bigint; description: string | null; reference: string | null }> = [];
      if (a.kind === 'WRITE_OFF') lines.push({ accountId: await this.account(trx, 'BAD_DEBT'), propertyId: a.property_id, debit: amt, credit: 0n, description: a.reason.slice(0, 200), reference: null });
      else {
        lines.push({ accountId: await this.account(trx, 'CREDIT_NOTE'), propertyId: a.property_id, debit: amt - tax, credit: 0n, description: a.reason.slice(0, 200), reference: a.doc_no });
        if (tax > 0n) lines.push({ accountId: await this.account(trx, 'TAX'), propertyId: a.property_id, debit: tax, credit: 0n, description: 'Tax taken back', reference: a.doc_no });
      }
      lines.push({ accountId: await this.account(trx, 'AR'), propertyId: a.property_id, debit: 0n, credit: amt, description: what, reference: a.doc_no });
      await this.fin.postSystem(trx, { type: 'PMS', date: String(a.applied_on).slice(0, 10), narration: what, module: 'PMS_AR_ADJUSTMENT', eventId: a.id, lines: lines.filter((l) => l.debit > 0n || l.credit > 0n) });
    });
  }

  /** Money received from an online travel agent against a claim: money in, receivable cleared. */
  async onOtaReceipt(trx: Trx, e: { propertyId: string; eventId: string; amount: bigint; date: string; paymentAccountId: string | null; reference: string | null }): Promise<void> {
    const from = await this.from(trx); if (!from || e.date < from) return;
    await this.guarded(trx, 'PMS_OTA_RECEIPT', e.eventId, e.propertyId, async () => {
      const key = e.paymentAccountId && (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', `PAYACC:${e.paymentAccountId}`).executeTakeFirst()) ? `PAYACC:${e.paymentAccountId}` : 'BANK_TRANSFER';
      await this.fin.postSystem(trx, { type: 'PMS', date: e.date, narration: `OTA receipt ${e.reference ?? ''}`.trim(), module: 'PMS_OTA_RECEIPT', eventId: e.eventId, lines: [
        { accountId: await this.account(trx, key), propertyId: e.propertyId, debit: e.amount, credit: 0n, reference: e.reference ?? null }, { accountId: await this.account(trx, 'OTA'), propertyId: e.propertyId, debit: 0n, credit: e.amount, reference: e.reference ?? null }] });
    });
  }

  // ---- setup and status
  async status() {
    return this.tdb.tx(async (trx) => {
      const s = await this.fin.settings(trx);
      const maps = await trx.selectFrom('gl_posting_map as m').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'm.account_id').onRef('a.tenant_id', '=', 'm.tenant_id')).select(['m.key', 'a.code', 'a.name']).execute();
      const by = new Map(maps.map((m) => [m.key, m]));
      const pa = await trx.selectFrom('payment_account').select(['id', 'name', 'bank_name', 'status']).where('status', '=', 'ACTIVE').orderBy('name').execute();
      const open = await trx.selectFrom('finance_exception').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'OPEN').executeTakeFirstOrThrow();
      return {
        enabledFrom: s.pms_posting_from ?? null, openExceptions: open.n, booksWaiting: await this.books.waiting(trx), settlementsWaiting: await this.cards.waiting(trx),
        mappings: Object.entries(DEFAULT_MAP).map(([key, d]) => ({ key, label: d.label, account: by.get(key)?.code ?? null, accountName: by.get(key)?.name ?? null })),
        paymentAccounts: pa.map((x) => ({ key: `PAYACC:${x.id}`, label: `${x.name}${x.bank_name ? ` (${x.bank_name})` : ''}`, account: by.get(`PAYACC:${x.id}`)?.code ?? null, accountName: by.get(`PAYACC:${x.id}`)?.name ?? null })),
      };
    });
  }
  async enable(userId: string, from: string) {
    return this.tdb.tx(async (trx) => {
      const s = await this.fin.settings(trx);
      if (!(await trx.selectFrom('gl_account').select('id').limit(1).executeTakeFirst())) throw err(409, 'NO_CHART', 'Load the chart of accounts first.');
      const base = await trx.selectFrom('gl_account').select('id').where('code', '=', '1000').executeTakeFirst();
      if (!(await trx.selectFrom('gl_account').select('id').where('code', '=', '1250').executeTakeFirst())) {
        await trx.insertInto('gl_account').values({ tenant_id: currentTenant().tenantId, code: '1250', name: 'Guest Ledger (in-house guests)', parent_id: base?.id ?? null, account_type: 'ASSET', normal_balance: 'DEBIT', is_group: false, control_type: 'RECEIVABLE', created_by: userId } as never).execute();
      }
      if (!(await trx.selectFrom('gl_account').select('id').where('code', '=', '5210').executeTakeFirst())) {
        const exp = await trx.selectFrom('gl_account').select('id').where('code', '=', '5000').executeTakeFirst();
        await trx.insertInto('gl_account').values({ tenant_id: currentTenant().tenantId, code: '5210', name: 'Cash Short and Over', parent_id: exp?.id ?? null, account_type: 'EXPENSE', normal_balance: 'DEBIT', is_group: false, created_by: userId } as never).execute();
      }
      let filled = 0;
      for (const [key, d] of Object.entries(DEFAULT_MAP)) {
        if (await trx.selectFrom('gl_posting_map').select('key').where('key', '=', key).executeTakeFirst()) continue;
        const a = await trx.selectFrom('gl_account').select('id').where('code', '=', d.code).where('active', '=', true).where('is_group', '=', false).executeTakeFirst();
        if (a) { await trx.insertInto('gl_posting_map').values({ tenant_id: currentTenant().tenantId, key, account_id: a.id, updated_by: userId } as never).execute(); filled++; }
      }
      await trx.updateTable('gl_settings').set({ pms_posting_from: from, updated_by: userId, updated_at: new Date() } as never).where('tenant_id', '=', s.tenant_id).execute();
      await this.audit.record(trx, { action: 'finance.pms.enable', resourceType: 'gl_settings', resourceId: currentTenant().tenantId, after: { from, mappingsFilled: filled } });
      return { enabledFrom: from, mappingsFilled: filled };
    });
  }
  async disable(userId: string) {
    return this.tdb.tx(async (trx) => {
      await this.fin.settings(trx);
      await trx.updateTable('gl_settings').set({ pms_posting_from: null, updated_by: userId, updated_at: new Date() } as never).execute();
      await this.audit.record(trx, { action: 'finance.pms.disable', resourceType: 'gl_settings', resourceId: currentTenant().tenantId, after: {} });
      return { enabledFrom: null };
    });
  }
  async setMap(userId: string, key: string, code: string | null) {
    if (!KEY.test(key)) throw err(400, 'VALIDATION_FAILED', 'That is not a kind of PMS money');
    return this.tdb.tx(async (trx) => {
      if (code === null) { await trx.deleteFrom('gl_posting_map').where('key', '=', key).execute(); }
      else {
        const a = await trx.selectFrom('gl_account').select(['id', 'is_group', 'active']).where('code', '=', code).executeTakeFirst();
        if (!a) throw err(400, 'ACCOUNT_UNKNOWN', `Account ${code} does not exist`); if (a.is_group) throw err(400, 'ACCOUNT_IS_HEADING', `Account ${code} is a heading`); if (!a.active) throw err(400, 'ACCOUNT_INACTIVE', `Account ${code} is switched off`);
        await trx.insertInto('gl_posting_map').values({ tenant_id: currentTenant().tenantId, key, account_id: a.id, updated_by: userId } as never).onConflict((oc) => oc.columns(['tenant_id', 'key']).doUpdateSet({ account_id: a.id, updated_by: userId, updated_at: new Date() } as never)).execute();
      }
      await this.audit.record(trx, { action: 'finance.pms.map', resourceType: 'gl_posting_map', resourceId: key, after: { account: code } });
      return { key, account: code };
    });
  }
  async exceptions() {
    return this.tdb.tx(async (trx) => ({ items: (await trx.selectFrom('finance_exception').selectAll().where('status', '=', 'OPEN').orderBy('created_at').limit(200).execute()).map((x) => ({ id: x.id, module: x.source_module, eventId: x.source_event_id, reason: x.reason, attempts: x.attempts, at: x.created_at })) }));
  }
  /** Tries every open exception again (after the missing account was set up). */
  async retry(userId: string) {
    return this.tdb.tx(async (trx) => {
      const open = await trx.selectFrom('finance_exception').selectAll().where('status', '=', 'OPEN').orderBy('created_at').limit(500).execute();
      let fixed = 0;
      for (const x of open) {
        await sql`SAVEPOINT pms_retry`.execute(trx);
        try {
          if (x.source_module === 'PMS_FOLIO') { const p = await trx.selectFrom('folio_posting').select(['id', 'property_id', 'folio_id', 'posting_type', 'txn_code', 'description', 'amount_minor', 'business_date', 'reverses_posting_id', 'parent_posting_id', 'payment_id']).where('id', '=', x.source_event_id).executeTakeFirst() as PRow | undefined; if (p) await this.postFolio(trx, p); }
          else if (x.source_module.startsWith('BOOK_')) await this.books.retryOne(trx, x.source_module, x.source_event_id);
          else if (x.source_module.startsWith('CARD_SETTLEMENT')) await this.cards.retryOne(trx, x.source_module, x.source_event_id);
          else if (x.source_module === 'PMS_AR_ADJUSTMENT') { await trx.updateTable('finance_exception').set({ status: 'RESOLVED', resolved_at: new Date() } as never).where('id', '=', x.id).execute(); await this.onArAdjustment(trx, x.source_event_id); continue; }
          else if (x.source_module === 'PMS_AR_RECEIPT') { await trx.updateTable('finance_exception').set({ status: 'RESOLVED', resolved_at: new Date() } as never).where('id', '=', x.id).execute(); await this.onCompanyReceipt(trx, x.source_event_id); continue; }
          await trx.updateTable('finance_exception').set({ status: 'RESOLVED', resolved_at: new Date() } as never).where('id', '=', x.id).execute();
          await sql`RELEASE SAVEPOINT pms_retry`.execute(trx); fixed++;
        } catch (e) {
          await sql`ROLLBACK TO SAVEPOINT pms_retry`.execute(trx);
          await trx.updateTable('finance_exception').set({ reason: ((e instanceof HttpException ? String((e.getResponse() as { message?: string }).message) : (e as Error).message)).slice(0, 400), attempts: x.attempts + 1 } as never).where('id', '=', x.id).execute();
        }
      }
      const booksPosted = await this.books.catchUp(trx);          // book entries made before posting was switched on, or that never reached the list
      const settlementsPosted = await this.cards.catchUp(trx);    // card settlements likewise
      await this.audit.record(trx, { action: 'finance.pms.retry', resourceType: 'finance_exception', resourceId: 'batch', after: { tried: open.length, fixed, booksPosted, settlementsPosted } });
      return { tried: open.length, fixed, booksPosted, settlementsPosted };
    });
  }
  /** Guest-folio money in the PMS against the same money in the ledger, for a period. They should agree. */
  async reconciliation(from: string, to: string) {
    return this.tdb.tx(async (trx) => {
      const s = await this.fin.settings(trx); const cur = s.base_currency; const start = s.pms_posting_from && s.pms_posting_from > from ? s.pms_posting_from : from;
      const pms = await sql<{ n: number; s: string }>`SELECT count(*)::int AS n, coalesce(sum(amount_minor),0)::text AS s FROM folio_posting WHERE business_date BETWEEN ${start}::date AND ${to}::date`.execute(trx);
      const posted = await sql<{ n: number; s: string }>`SELECT count(DISTINCT v.source_event_id)::int AS n, coalesce(sum(e.debit_minor - e.credit_minor) FILTER (WHERE a.code IN ('1250')) - sum(e.credit_minor - e.debit_minor) FILTER (WHERE a.code IN ('2100')), 0)::text AS s
        FROM voucher v JOIN gl_entry e ON e.tenant_id = v.tenant_id AND e.voucher_id = v.id JOIN gl_account a ON a.tenant_id = e.tenant_id AND a.id = e.account_id
        WHERE v.source_module = 'PMS_FOLIO' AND v.voucher_date BETWEEN ${start}::date AND ${to}::date`.execute(trx);
      const open = await trx.selectFrom('finance_exception').select(sql<number>`count(*)::int`.as('n')).where('status', '=', 'OPEN').executeTakeFirstOrThrow();
      const a = BigInt(pms.rows[0]!.s), b = BigInt(posted.rows[0]!.s);
      return { currency: cur, from: start, to, enabledFrom: s.pms_posting_from, pmsEntries: pms.rows[0]!.n, postedEntries: posted.rows[0]!.n, pmsNet: Money.ofMinor(a, cur).toDecimalString(), ledgerNet: Money.ofMinor(b, cur).toDecimalString(), difference: Money.ofMinor(a - b, cur).toDecimalString(), openExceptions: open.n, agrees: a === b && pms.rows[0]!.n === posted.rows[0]!.n };
    });
  }
}

@Controller('v1/finance/pms')
export class PmsFinanceController {
  constructor(@Inject(PmsPostingService) private readonly svc: PmsPostingService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('finance.view') status() { return this.svc.status(); }
  @Post('enable') @HttpCode(200) @RequirePermission('finance.setup') enable(@Body() b: unknown) { return this.svc.enable(this.me(), parse(Enable, b).from); }
  @Post('disable') @HttpCode(200) @RequirePermission('finance.setup') disable() { return this.svc.disable(this.me()); }
  @Put('map/:key') @RequirePermission('finance.setup') map(@Param('key') key: string, @Body() b: unknown) { return this.svc.setMap(this.me(), key, parse(MapIn, b).account); }
  @Get('exceptions') @RequirePermission('finance.view') exceptions() { return this.svc.exceptions(); }
  @Post('retry') @HttpCode(200) @RequirePermission('finance.setup') retry() { return this.svc.retry(this.me()); }
  @Get('reconciliation') @RequirePermission('finance.view') rec(@Query() q: unknown) { const r = parse(RangeQ, q); return this.svc.reconciliation(r.from, r.to); }
}
