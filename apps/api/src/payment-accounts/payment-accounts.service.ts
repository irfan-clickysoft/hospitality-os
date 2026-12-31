import { ForbiddenException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { applyBankSetup, type BankSetupInput } from '../finance/bank-setup.js';
import { businessCurrency, fmt, type Trx } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type * as S from './schemas.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
type Method = 'CASH' | 'BANK_TRANSFER' | 'CARD_SLIP' | 'WALLET' | 'CHEQUE' | 'PAY_ORDER';
/** The kind of account each way of paying lands in. Cash has none: it is the cashier's drawer. */
const KINDS: Record<Method, string[]> = { CASH: [], BANK_TRANSFER: ['BANK'], CHEQUE: ['BANK'], PAY_ORDER: ['BANK'], CARD_SLIP: ['CARD_CLEARING', 'GATEWAY'], WALLET: ['WALLET', 'GATEWAY'] };

/**
 * Whether an account (a row of `payment_account`, unaliased) can take money at a property. Once Finance → Banks has named the branches that use the account,
 * that list decides; until then the account's own property does (none = every property). Used wherever a property's accounts are listed or checked.
 */
export const usableAt = (propertyId: string) => sql<boolean>`(CASE
  WHEN EXISTS (SELECT 1 FROM payment_account_branch pab WHERE pab.tenant_id = payment_account.tenant_id AND pab.payment_account_id = payment_account.id)
    THEN EXISTS (SELECT 1 FROM payment_account_branch pab WHERE pab.tenant_id = payment_account.tenant_id AND pab.payment_account_id = payment_account.id AND pab.property_id = ${propertyId}::uuid)
  ELSE (payment_account.property_id IS NULL OR payment_account.property_id = ${propertyId}::uuid) END)`;

@Injectable()
export class PaymentAccountsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}

  /** Setting branches and purpose is the books' business: the finance set-up right, as in Finance → Banks. */
  private async mayDoBankSetup(userId: string) {
    if ((await this.authz.check(userId, { permission: 'finance.setup' })).effect !== 'ALLOW') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'Choosing branches and purpose for a bank account needs the finance set-up right. Leave them out, and finance sets them under Finance, Banks.' });
  }
  private async setupDone(trx: Trx, userId: string, id: string, i: BankSetupInput) {
    await applyBankSetup(trx, id, i);
    await this.audit.record(trx, { action: 'finance.bank.setup', resourceType: 'payment_account', resourceId: id, after: { accountType: i.accountType, purpose: i.purpose, branches: i.branchIds.length } });
  }
  private setupOf(a: { id: string; kind: string; account_type: string | null; purpose: string | null }, maps: Map<string, string[]>) {
    return a.kind === 'BANK' ? { accountType: a.account_type, purpose: a.purpose, branchIds: maps.get(a.id) ?? [] } : {};
  }
  /** Branches, type and purpose of each bank account, for the list and the edit form. */
  private async setups(trx: Trx, ids: string[]) {
    if (!ids.length) return new Map<string, string[]>();
    const rows = await trx.selectFrom('payment_account_branch').select(['payment_account_id', 'property_id']).where('payment_account_id', 'in', ids).execute();
    const m = new Map<string, string[]>();
    for (const r of rows) m.set(r.payment_account_id, [...(m.get(r.payment_account_id) ?? []), r.property_id]);
    return m;
  }

  private view(a: { branch?: string | null; branch_code?: string | null; branch_address?: string | null; iban?: string | null; account_number?: string | null; swift_code?: string | null; qr_file?: string | null; id: string; property_id: string | null; kind: string; name: string; bank_name: string | null; account_title: string | null; last4: string | null; owner_type: string; owner_name: string | null; currency: string; status: string; note: string | null; version: number }) {
    return { id: a.id, propertyId: a.property_id, kind: a.kind, name: a.name, bankName: a.bank_name, accountTitle: a.account_title, last4: a.last4, ownerType: a.owner_type, ownerName: a.owner_name, flagged: a.owner_type !== 'COMPANY', currency: a.currency, status: a.status, note: a.note, version: a.version,
      branch: a.branch ?? null, branchCode: a.branch_code ?? null, branchAddress: a.branch_address ?? null, iban: a.iban ?? null, accountNumber: a.account_number ?? null, swiftCode: a.swift_code ?? null, hasQr: !!a.qr_file };
  }
  async list(propertyId: string | null, includeClosed = false) {
    return this.tdb.tx(async (trx) => {
      let q = trx.selectFrom('payment_account').selectAll().orderBy('kind').orderBy('name');
      if (!includeClosed) q = q.where('status', '=', 'ACTIVE');
      if (propertyId) q = q.where(usableAt(propertyId));
      const rows = await q.execute(); const maps = await this.setups(trx, rows.map((a) => a.id));
      return { items: rows.map((a) => ({ ...this.view(a as never), ...this.setupOf(a, maps) })) };
    });
  }
  async create(userId: string, i: z.infer<typeof S.CreateAccount>) {
    if (i.setup) await this.mayDoBankSetup(userId);
    return this.tdb.tx(async (trx) => {
      const branch = i.propertyId ? await trx.selectFrom('property').select('currency').where('id', '=', i.propertyId).executeTakeFirst() : null;
      if (i.propertyId && !branch) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
      let a;
      // a branch's account is in the branch's currency; a shared one starts in the business's (the column's default)
      try { a = await trx.insertInto('payment_account').values({ ...(branch ? { currency: branch.currency } : {}), tenant_id: currentTenant().tenantId, property_id: i.propertyId ?? null, kind: i.kind, name: i.name, bank_name: i.bankName ?? null, account_title: i.accountTitle ?? null, last4: i.last4 ?? (i.accountNumber ? i.accountNumber.replace(/[^0-9A-Za-z]/g, '').slice(-4) : null), branch: i.branch ?? null, branch_code: i.branchCode ?? null, branch_address: i.branchAddress ?? null, iban: i.iban ?? null, account_number: i.accountNumber ?? null, swift_code: i.swiftCode ?? null, owner_type: i.ownerType, owner_name: i.ownerName ?? null, note: i.note ?? null, created_by: userId } as never).returningAll().executeTakeFirstOrThrow(); }
      catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DUPLICATE', `An account called "${i.name}" already exists`); throw e; }
      await this.audit.record(trx, { action: 'payment_account.create', resourceType: 'payment_account', resourceId: a.id, after: { name: i.name, kind: i.kind, ownerType: i.ownerType, ownerName: i.ownerName ?? null }, reasonCode: i.ownerType === 'COMPANY' ? undefined : 'NON_COMPANY_ACCOUNT' });
      if (i.setup) await this.setupDone(trx, userId, a.id, i.setup);
      return this.view(a as never);
    });
  }
  async update(userId: string, id: string, i: z.infer<typeof S.UpdateAccount>) {
    if (i.setup) await this.mayDoBankSetup(userId);
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('payment_account').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment account not found' });
      if (cur.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this account. Reload and try again.');
      const m: Record<string, unknown> = {};
      if (i.name !== undefined) m.name = i.name; if (i.kind !== undefined) m.kind = i.kind; if (i.propertyId !== undefined) m.property_id = i.propertyId; if (i.bankName !== undefined) m.bank_name = i.bankName; if (i.accountTitle !== undefined) m.account_title = i.accountTitle;
      if (i.last4 !== undefined) m.last4 = i.last4; else if (i.accountNumber) m.last4 = i.accountNumber.replace(/[^0-9A-Za-z]/g, '').slice(-4);
      if (i.branch !== undefined) m.branch = i.branch; if (i.branchCode !== undefined) m.branch_code = i.branchCode; if (i.branchAddress !== undefined) m.branch_address = i.branchAddress;
      if (i.iban !== undefined) m.iban = i.iban; if (i.accountNumber !== undefined) m.account_number = i.accountNumber; if (i.swiftCode !== undefined) m.swift_code = i.swiftCode; if (i.ownerType !== undefined) m.owner_type = i.ownerType; if (i.ownerName !== undefined) m.owner_name = i.ownerName; if (i.note !== undefined) m.note = i.note;
      let a;
      try { a = await trx.updateTable('payment_account').set({ ...m, version: sql`version + 1` } as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow(); }
      catch (e) { const c = (e as { code?: string }).code; if (c === '23505') throw fail(409, 'DUPLICATE', 'Another account already has that name'); if (c === '23514') throw fail(422, 'OWNER_REQUIRED', 'Say whose account this is'); throw e; }
      await this.audit.record(trx, { action: 'payment_account.update', resourceType: 'payment_account', resourceId: id, before: this.view(cur as never), after: this.view(a as never), reasonCode: a.owner_type !== 'COMPANY' || cur.owner_type !== a.owner_type ? 'NON_COMPANY_ACCOUNT' : undefined });
      if (i.setup) { if (a.kind !== 'BANK') throw fail(422, 'NOT_A_BANK', 'Branches and purpose are for bank accounts'); await this.setupDone(trx, userId, id, i.setup); }
      return this.view(a as never);
    });
  }
  /** The account's QR code (a picture the guest scans to pay): stored privately, shown only to staff who may see payment accounts. */
  async setQr(id: string, file: string | null) {
    const old = await this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('payment_account').select(['id', 'qr_file']).where('id', '=', id).forUpdate().executeTakeFirst();
      if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment account not found' });
      await trx.updateTable('payment_account').set({ qr_file: file, version: sql`version + 1` } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: file ? 'payment_account.qr_set' : 'payment_account.qr_remove', resourceType: 'payment_account', resourceId: id });
      return cur.qr_file;
    });
    return old;
  }
  async qrFile(id: string) {
    const a = await this.tdb.tx((trx) => trx.selectFrom('payment_account').select('qr_file').where('id', '=', id).executeTakeFirst());
    if (!a?.qr_file) throw new NotFoundException({ code: 'NOT_FOUND', message: 'This account has no QR code' });
    return a.qr_file;
  }
  async close(userId: string, id: string, i: z.infer<typeof S.CloseAccount>) {
    return this.tdb.tx(async (trx) => {
      const cur = await trx.selectFrom('payment_account').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment account not found' });
      if (cur.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this account. Reload and try again.');
      const a = await trx.updateTable('payment_account').set({ status: 'CLOSED', version: sql`version + 1` } as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'payment_account.close', resourceType: 'payment_account', resourceId: id, before: { status: cur.status }, note: i.reason });
      return this.view(a as never);
    });
  }

  /** Picks the account a payment lands in. Cash needs none. For any other way of paying, once accounts of that kind are set up the clerk must say which — it is never guessed. */
  async resolve(trx: Trx, propertyId: string | null, method: Method, accountId: string | null | undefined, currency: string): Promise<string | null> {
    const kinds = KINDS[method];
    if (!kinds.length) { if (accountId) throw fail(422, 'PAYMENT_ACCOUNT_INVALID', 'Cash goes into the cashier’s drawer, not a bank account'); return null; }
    let cq = trx.selectFrom('payment_account').select(['id', 'name']).where('status', '=', 'ACTIVE').where('kind', 'in', kinds as never).where('currency', '=', currency);
    if (propertyId) cq = cq.where(usableAt(propertyId));       // company payments are not tied to one property
    const cands = await cq.execute();
    if (accountId) {
      if (!cands.some((c) => c.id === accountId)) throw fail(422, 'PAYMENT_ACCOUNT_INVALID', 'That account cannot take this kind of payment at this property');
      return accountId;
    }
    if (cands.length) throw fail(422, 'PAYMENT_ACCOUNT_REQUIRED', 'Choose the account the money went into', { accounts: cands });
    return null;
  }

  /** Money received into each account over a period (and paid out of it by refunds); accounts owned by anyone but the company are flagged, and receipts with no account are listed so nothing is invisible. */
  async summary(from?: string, to?: string) {
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      const max = (await sql<{ d: string | null }>`SELECT max(business_date)::text AS d FROM property WHERE tenant_id = ${t}`.execute(trx)).rows[0]?.d ?? new Date().toISOString().slice(0, 10);
      const end = to ?? max; const start = from ?? `${end.slice(0, 8)}01`;
      if (end < start) throw fail(400, 'VALIDATION_FAILED', 'The end date is before the start date');
      const rows = await sql<{ account_id: string | null; source: string; method: string; n: number; money_in: string; money_out: string }>`
        SELECT account_id, source, method, count(*)::int AS n, coalesce(sum(inn),0)::text AS money_in, coalesce(sum(out),0)::text AS money_out FROM (
          SELECT p.payment_account_id AS account_id, 'GUEST' AS source, p.method, CASE WHEN p.kind <> 'REFUND' THEN p.amount_minor ELSE 0 END AS inn, CASE WHEN p.kind = 'REFUND' THEN p.amount_minor ELSE 0 END AS out
            FROM payment p WHERE p.tenant_id = ${t} AND p.status = 'CAPTURED' AND p.business_date BETWEEN ${start}::date AND ${end}::date AND p.method <> 'CASH'
          UNION ALL SELECT r.payment_account_id, 'COMPANY', r.method, r.amount_minor, 0 FROM ar_receipt r WHERE r.tenant_id = ${t} AND r.status = 'CAPTURED' AND coalesce(r.cleared_on, r.received_on) BETWEEN ${start}::date AND ${end}::date
          UNION ALL SELECT e.payment_account_id, 'OTA', 'BANK_TRANSFER', e.amount_minor, 0 FROM ota_receivable_event e WHERE e.tenant_id = ${t} AND e.action = 'RECEIVE' AND e.business_date BETWEEN ${start}::date AND ${end}::date
        ) x GROUP BY account_id, source, method`.execute(trx);
      const accounts = await trx.selectFrom('payment_account').selectAll().orderBy('kind').orderBy('name').execute();
      const byAcc = new Map<string | null, { in: bigint; out: bigint; n: number; sources: Record<string, bigint> }>();
      for (const r of rows.rows) {
        const e = byAcc.get(r.account_id) ?? { in: 0n, out: 0n, n: 0, sources: {} };
        e.in += BigInt(r.money_in); e.out += BigInt(r.money_out); e.n += r.n; e.sources[r.source] = (e.sources[r.source] ?? 0n) + BigInt(r.money_in); byAcc.set(r.account_id, e);
      }
      const maps = await this.setups(trx, accounts.map((a) => a.id));
      const items = accounts.filter((a) => a.status === 'ACTIVE' || byAcc.has(a.id)).map((a) => { const e = byAcc.get(a.id); const c = a.currency; return { ...this.view(a as never), ...this.setupOf(a, maps), count: e?.n ?? 0, in: fmt(e?.in ?? 0n, c), out: fmt(e?.out ?? 0n, c), net: fmt((e?.in ?? 0n) - (e?.out ?? 0n), c), bySource: Object.fromEntries(Object.entries(e?.sources ?? {}).map(([k, v]) => [k, fmt(v, c)])) }; });
      const flagged = items.filter((i) => i.flagged);
      const un = byAcc.get(null); const cur = await businessCurrency(trx);
      return { from: start, to: end, items, totalIn: fmt(items.reduce((s, i) => s + BigInt(i.in.amount.replace('.', '')), 0n), cur),
        nonCompany: { accounts: flagged.length, in: fmt(flagged.reduce((s, i) => s + BigInt(i.in.amount.replace('.', '')), 0n), cur), net: fmt(flagged.reduce((s, i) => s + BigInt(i.net.amount.replace('.', '')), 0n), cur) },
        unassigned: { count: un?.n ?? 0, in: fmt(un?.in ?? 0n, cur), out: fmt(un?.out ?? 0n, cur) } };
    });
  }
}
