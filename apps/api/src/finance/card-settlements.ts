import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BooksService, last4 } from './books.js';
import { FinanceService } from './finance.js';
import { FinanceScope, type Scope } from './scope.js';

type Trx = Transaction<DB>;
const ANY = { anyScope: true } as const;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01');
const amount = z.string().trim().regex(/^\d{1,13}(\.\d{1,2})?$/, 'Use an amount like 44100');
const opt = (max: number) => z.string().trim().max(max).optional().transform((v) => (v ? v : undefined));

/** The accounts the bank (or PayFast) pays out later: card machines, the online gateway and wallets. */
export const SETTLED_KINDS = ['CARD_CLEARING', 'GATEWAY', 'WALLET'] as const;
const SOURCES = ['PAYMENT', 'DEPOSIT', 'DEPOSIT_REFUND', 'COMPANY', 'OTA'] as const;
type Source = (typeof SOURCES)[number];
type Way = 'CARD' | 'WALLET';
/** The ledger account fees go to unless finance chooses another (Finance → PMS posting): Bank & Payment Gateway Charges. */
const FEE_CODE = '5130';
export const settlementNo = (seq: number) => `CS-${String(seq).padStart(4, '0')}`;
/** Which of an account's two rates a line pays: cards (and an OTA's virtual card charged on the machine), or the rest (wallets, a bank account or Raast through the gateway). */
const wayOf = (src: string, method: string | null): Way => (method === 'CARD_SLIP' || src === 'OTA' ? 'CARD' : 'WALLET');

const OpenQ = z.object({ accountId: uuid });
const HistoryQ = z.object({ accountId: uuid.optional() });
const Line = z.object({ source: z.enum(SOURCES), id: uuid }).strict();
const SettleIn = z.object({ accountId: uuid, bankAccountId: uuid, date, received: amount, lines: z.array(Line).min(1).max(2000), reference: opt(80), note: opt(300) }).strict();
const UndoIn = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const Rate = z.object({ pct: z.string().trim().regex(/^\d{1,2}(\.\d{1,3})?$/, 'Use a percentage like 1.93'), fixed: amount.default('0') }).strict();
const FeesIn = z.object({ card: Rate.nullable(), wallet: Rate.nullable() }).strict();

/** One payment (or refund) on a card, gateway or wallet account that the bank has not paid out yet: a line of the account's Bank Book. */
interface Open { src: Source; id: string; d: string; at: Date; branch_id: string | null; branch: string | null; party: string | null; what: string; doc: string | null; no: string | null; reference: string | null; method: string | null; inn: string; out: string }
interface Rates { CARD?: { pct: string; fixed: bigint }; WALLET?: { pct: string; fixed: bigint } }
interface Settlement { id: string; seq: number; from_account_id: string; bank_account_id: string; settled_on: string; currency: string; gross_minor: string; net_minor: string; fee_minor: string; reference: string | null; undone_at: Date | null; lines: number }
type VLine = { accountId: string; propertyId: string | null; debit: bigint; credit: bigint; description: string | null; reference: string | null };

/** The fee the account's rate gives for one line: a percentage of the money in, rounded to the nearest paisa, plus the fixed amount. Nothing on a refund. Undefined when no rate is set for that way of paying. */
function feeOf(rates: Rates, src: string, method: string | null, minor: bigint): bigint | undefined {
  if (minor <= 0n) return 0n;
  const r = rates[wayOf(src, method)]; if (!r) return undefined;
  const milli = BigInt(Math.round(Number(r.pct) * 1000));                       // 1.93 % → 1930
  return (minor * milli + 50_000n) / 100_000n + r.fixed;
}
/** The fee split between branches by their share of the money (what is left over by rounding goes to the largest); a branch with only refunds pays none. */
export function splitFee(fee: bigint, gross: Map<string | null, bigint>): Map<string | null, bigint> {
  const out = new Map<string | null, bigint>(); const pos = [...gross.entries()].filter(([, v]) => v > 0n); const total = pos.reduce((s, [, v]) => s + v, 0n);
  for (const [k] of gross) out.set(k, 0n);
  if (total <= 0n || fee === 0n) return out;
  let given = 0n;
  for (const [k, v] of pos) { const f = (fee * v) / total; out.set(k, f); given += f; }
  const largest = pos.reduce((a, b) => (b[1] > a[1] ? b : a))[0]; out.set(largest, out.get(largest)! + fee - given);
  return out;
}

/**
 * Card settlements in the ledger, once ledger posting is on (from its start date). The deposit is one voucher: the bank account receives what
 * arrived and the fee account what the bank kept, branch by branch, and the account each payment was taken into (card payments until the
 * bank settles, or the card account's own ledger account) gives up exactly what those payments put in. Undoing a settlement takes out exactly
 * what it put in. Like the desk's money, a failure never blocks the settlement: it waits in the exceptions list (Finance → PMS posting).
 */
@Injectable()
export class CardSettlementPosting {
  constructor(@Inject(FinanceService) private readonly fin: FinanceService) {}

  private async from(trx: Trx): Promise<string | null> { return (await trx.selectFrom('gl_settings').select('pms_posting_from').executeTakeFirst())?.pms_posting_from ?? null; }
  private async on(trx: Trx, d: string) { const f = await this.from(trx); return !!f && d >= f; }
  private async guarded(trx: Trx, module: string, eventId: string, propertyId: string | null, fn: () => Promise<void>) {
    await sql`SAVEPOINT card_post`.execute(trx);
    try { await fn(); await sql`RELEASE SAVEPOINT card_post`.execute(trx); }
    catch (e) {
      await sql`ROLLBACK TO SAVEPOINT card_post`.execute(trx);
      const reason = (e instanceof HttpException ? String((e.getResponse() as { message?: string }).message ?? e.message) : (e as Error).message).slice(0, 400);
      await sql`INSERT INTO finance_exception (tenant_id, property_id, source_module, source_event_id, reason) VALUES (${currentTenant().tenantId}, ${propertyId}, ${module}, ${eventId}, ${reason})
        ON CONFLICT (tenant_id, source_module, source_event_id) DO UPDATE SET reason = EXCLUDED.reason, attempts = finance_exception.attempts + 1, status = 'OPEN', resolved_at = NULL`.execute(trx);
    }
  }
  private resolve(trx: Trx, module: string, eventId: string) {
    return trx.updateTable('finance_exception').set({ status: 'RESOLVED', resolved_at: new Date() } as never).where('source_module', '=', module).where('source_event_id', '=', eventId).where('status', '=', 'OPEN').execute();
  }
  private async mapped(trx: Trx, key: string): Promise<string | null> { return (await trx.selectFrom('gl_posting_map').select('account_id').where('key', '=', key).executeTakeFirst())?.account_id ?? null; }

  /** Where the fee goes: the account chosen under Finance → PMS posting, else Bank & Payment Gateway Charges (remembered the first time). */
  private async feeAccount(trx: Trx): Promise<string> {
    const m = await this.mapped(trx, 'CARD_FEE'); if (m) return m;
    const a = await trx.selectFrom('gl_account').select('id').where('code', '=', FEE_CODE).where('is_group', '=', false).where('active', '=', true).executeTakeFirst();
    if (!a) throw err(409, 'NOT_MAPPED', 'No ledger account is set for card, wallet and gateway fees. Set it under Finance → PMS posting.');
    await sql`INSERT INTO gl_posting_map (tenant_id, key, account_id) VALUES (${currentTenant().tenantId}, 'CARD_FEE', ${a.id}) ON CONFLICT DO NOTHING`.execute(trx);
    return a.id;
  }
  private async bankAccount(trx: Trx, id: string): Promise<string> {
    const m = await this.mapped(trx, `PAYACC:${id}`); if (m) return m;
    const a = await trx.selectFrom('payment_account').select(['gl_account_id', 'name']).where('id', '=', id).executeTakeFirstOrThrow();
    if (a.gl_account_id) return a.gl_account_id;
    throw err(409, 'BANK_NO_LEDGER', `The bank account “${a.name}” has no ledger account yet. Create it under Finance → Banks and cash.`);
  }
  /** The account a line's money was taken into, by the same rule the desk's postings use: the card account's own ledger account if it has one, else by how the guest paid. */
  private async takenInto(trx: Trx, fromAccount: string, src: string, method: string | null): Promise<string> {
    const own = await this.mapped(trx, `PAYACC:${fromAccount}`); if (own) return own;
    const key = src === 'OTA' ? 'BANK_TRANSFER' : src === 'COMPANY' ? (method === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER')
      : method === 'CASH' ? 'CASH' : method === 'CARD_SLIP' ? 'CARD' : method === 'WALLET' ? 'WALLET' : 'BANK_TRANSFER';
    const m = await this.mapped(trx, key); if (m) return m;
    throw err(409, 'NOT_MAPPED', `No ledger account is set for “${key === 'CARD' ? 'Card payments (until the bank settles)' : key === 'WALLET' ? 'Wallet payments (until settled)' : key}”. Set it under Finance → PMS posting.`);
  }

  /** A settlement just recorded. */
  async onSettle(trx: Trx, id: string) {
    const s = await this.row(trx, id); if (!s || s.undone_at || !(await this.on(trx, s.settled_on))) return;
    await this.guarded(trx, 'CARD_SETTLEMENT', id, await this.oneBranch(trx, id), () => this.post(trx, s));
  }
  /** A settlement undone: whatever it put in the ledger comes out, dated like it. Never posted: nothing to undo. */
  async onUndo(trx: Trx, id: string, reason: string) {
    if (!(await this.voucher(trx, 'CARD_SETTLEMENT', id))) { await this.resolve(trx, 'CARD_SETTLEMENT', id); return; }
    await this.guarded(trx, 'CARD_SETTLEMENT_UNDO', id, await this.oneBranch(trx, id), () => this.reverse(trx, id, reason));
  }
  private row(trx: Trx, id: string) {
    return trx.selectFrom('card_settlement').select(['id', 'seq', 'from_account_id', 'bank_account_id', sql<string>`settled_on::text`.as('settled_on'), 'currency', 'gross_minor', 'net_minor', 'fee_minor', 'reference', 'undone_at', 'lines']).where('id', '=', id).executeTakeFirst() as Promise<Settlement | undefined>;
  }
  private async oneBranch(trx: Trx, id: string): Promise<string | null> {
    const b = await trx.selectFrom('card_settlement_share').select('property_id').where('settlement_id', '=', id).execute();
    return b.length === 1 ? b[0]!.property_id : null;
  }
  private async voucher(trx: Trx, module: string, id: string) { return trx.selectFrom('voucher').select(['id', 'voucher_no', sql<string>`voucher_date::text`.as('d')]).where('source_module', '=', module).where('source_event_id', '=', id).executeTakeFirst(); }

  private async post(trx: Trx, s: Settlement) {
    const no = settlementNo(s.seq); const ref = s.reference ?? no; const cur = s.currency; const m = (v: bigint) => Money.ofMinor(v, cur).toDecimalString();
    const accts = await trx.selectFrom('payment_account as a').select(['a.id', 'a.name', 'a.bank_name', last4.as('last4')]).where('a.id', 'in', [s.from_account_id, s.bank_account_id]).execute();
    const fromName = accts.find((a) => a.id === s.from_account_id)!.name; const bk = accts.find((a) => a.id === s.bank_account_id)!; const bankName = `${bk.name}${bk.last4 ? ` ••••${bk.last4}` : ''}`;
    const shares = await trx.selectFrom('card_settlement_share').select(['property_id', 'net_minor', 'fee_minor']).where('settlement_id', '=', s.id).execute();
    const items = await trx.selectFrom('card_settlement_item').select(['source', 'method', 'property_id', 'amount_minor']).where('settlement_id', '=', s.id).execute();
    const bank = await this.bankAccount(trx, s.bank_account_id);
    const lines: VLine[] = [];
    for (const sh of shares) { const v = BigInt(sh.net_minor); if (v !== 0n) lines.push({ accountId: bank, propertyId: sh.property_id, debit: v > 0n ? v : 0n, credit: v < 0n ? -v : 0n, description: `${no}: from ${fromName}`.slice(0, 300), reference: ref }); }
    if (BigInt(s.fee_minor) > 0n) {
      const fee = await this.feeAccount(trx);
      for (const sh of shares) { const v = BigInt(sh.fee_minor); if (v > 0n) lines.push({ accountId: fee, propertyId: sh.property_id, debit: v, credit: 0n, description: `${no}: fee kept by ${fromName}`.slice(0, 300), reference: ref }); }
    }
    const taken = new Map<string, { accountId: string; propertyId: string | null; v: bigint }>();      // what each account and branch gives up
    for (const it of items) {
      const a = await this.takenInto(trx, s.from_account_id, it.source, it.method); const k = `${a}|${it.property_id ?? ''}`;
      const x = taken.get(k) ?? { accountId: a, propertyId: it.property_id, v: 0n }; x.v += BigInt(it.amount_minor); taken.set(k, x);
    }
    for (const x of taken.values()) if (x.v !== 0n) lines.push({ accountId: x.accountId, propertyId: x.propertyId, debit: x.v < 0n ? -x.v : 0n, credit: x.v > 0n ? x.v : 0n, description: `${no}: ${fromName} settled`.slice(0, 300), reference: ref });
    await this.fin.postSystem(trx, { type: 'BRV', date: s.settled_on, module: 'CARD_SETTLEMENT', eventId: s.id,
      narration: `${no} · ${fromName} → ${bankName}: ${s.lines} payment${s.lines === 1 ? '' : 's'} of ${m(BigInt(s.gross_minor))}, received ${m(BigInt(s.net_minor))}, fee ${m(BigInt(s.fee_minor))}`, lines });
  }
  private async reverse(trx: Trx, id: string, reason: string) {
    const orig = await this.voucher(trx, 'CARD_SETTLEMENT', id); if (!orig) return;
    const net = (await sql<{ account_id: string; property_id: string | null; n: string }>`
      SELECT l.account_id, l.property_id, sum(l.debit_minor - l.credit_minor)::text AS n FROM voucher_line l WHERE l.voucher_id = ${orig.id}::uuid GROUP BY l.account_id, l.property_id`.execute(trx)).rows.filter((r) => BigInt(r.n) !== 0n);
    const s = (await this.row(trx, id))!;
    await this.fin.postSystem(trx, { type: 'BRV', date: orig.d, module: 'CARD_SETTLEMENT_UNDO', eventId: id, narration: `Undo of ${settlementNo(s.seq)}: ${reason}`.slice(0, 500),
      lines: net.map((r) => { const v = BigInt(r.n); return { accountId: r.account_id, propertyId: r.property_id, debit: v < 0n ? -v : 0n, credit: v > 0n ? v : 0n, description: `Undo: ${reason}`.slice(0, 300), reference: settlementNo(s.seq) }; }) });
  }

  // ───────────── what the screens show, and catching up ─────────────
  async vouchers(trx: Trx, ids: string[]) {
    if (!ids.length) return new Map<string, { id: string; number: string | null }>();
    const vs = await trx.selectFrom('voucher').select(['id', 'voucher_no', 'source_event_id']).where('source_module', '=', 'CARD_SETTLEMENT').where('source_event_id', 'in', ids).execute();
    return new Map(vs.map((v) => [v.source_event_id, { id: v.id, number: v.voucher_no }]));
  }
  async isOn(trx: Trx, d: string) { return this.on(trx, d); }
  private pending(trx: Trx, from: string, skipListed = false) {
    return sql<{ id: string }>`SELECT s.id::text AS id FROM card_settlement s WHERE s.undone_at IS NULL AND s.settled_on >= ${from}::date
      AND NOT EXISTS (SELECT 1 FROM voucher v WHERE v.tenant_id = s.tenant_id AND v.source_module = 'CARD_SETTLEMENT' AND v.source_event_id = s.id::text)
      AND (${!skipListed} OR NOT EXISTS (SELECT 1 FROM finance_exception x WHERE x.tenant_id = s.tenant_id AND x.status = 'OPEN' AND x.source_module = 'CARD_SETTLEMENT' AND x.source_event_id = s.id::text))
      ORDER BY s.settled_on, s.seq LIMIT 1000`.execute(trx);
  }
  /** How many standing settlements since posting started are not in the ledger yet. */
  async waiting(trx: Trx): Promise<number> { const f = await this.from(trx); return f ? (await this.pending(trx, f)).rows.length : 0; }
  /** Posts every standing settlement since posting started that is not in the ledger yet (made before posting was switched on, or failed). */
  async catchUp(trx: Trx): Promise<number> {
    const f = await this.from(trx); if (!f) return 0;
    let n = 0;
    for (const r of (await this.pending(trx, f, true)).rows) {
      await this.onSettle(trx, r.id);
      if (await this.voucher(trx, 'CARD_SETTLEMENT', r.id)) { n++; await this.resolve(trx, 'CARD_SETTLEMENT', r.id); }
    }
    return n;
  }
  /** One exception from the list tried again (throws if it still cannot post). */
  async retryOne(trx: Trx, module: string, id: string) {
    const s = await this.row(trx, id); if (!s) return;
    if (module === 'CARD_SETTLEMENT') { if (!s.undone_at && (await this.on(trx, s.settled_on))) await this.post(trx, s); return; }
    if (module === 'CARD_SETTLEMENT_UNDO') { const reason = (await trx.selectFrom('card_settlement').select('undo_reason').where('id', '=', id).executeTakeFirst())?.undo_reason ?? 'undone'; await this.reverse(trx, id, reason); }
  }
}

/**
 * Card settlements. A card machine, the online gateway or a wallet account takes the guest's money at once; the bank (or PayFast) pays it into
 * a hotel bank account days later as one sum for many payments, less its fee. Finance picks the payments a deposit covers and enters what
 * arrived: the card account is cleared of them, the bank account receives the deposit, and the rest is the fee. Each account's agreed rates
 * (a percentage and an amount per payment, for cards and for wallets) give the fee to expect, so a short deposit shows.
 * The account's Bank Book shows each payment coming in and each settlement taking it out again; the bank's shows the deposit.
 * Nothing is changed afterwards: a wrong settlement is undone with a reason, and its payments wait to be settled again.
 */
@Injectable()
export class CardSettlementsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FinanceScope) private readonly scope: FinanceScope,
    @Inject(BooksService) private readonly books: BooksService, @Inject(CardSettlementPosting) private readonly posting: CardSettlementPosting) {}

  private async account(trx: Trx, id: string) {
    const a = await trx.selectFrom('payment_account as a').select(['a.id', 'a.kind', 'a.name', 'a.bank_name', 'a.currency', 'a.status', 'a.property_id', last4.as('last4')]).where('a.id', '=', id).executeTakeFirst();
    if (!a) throw err(404, 'NOT_FOUND', 'No such account');
    if (!(SETTLED_KINDS as readonly string[]).includes(a.kind)) throw err(400, 'NOT_SETTLED_ACCOUNT', 'Only a card machine, online gateway or wallet account is settled by the bank. Money in a bank account is already there.');
    return a;
  }
  private async rates(trx: Trx, accountId: string): Promise<Rates> {
    const rows = await trx.selectFrom('payment_account_fee').select(['way', 'pct', 'fixed_minor']).where('payment_account_id', '=', accountId).execute();
    const r: Rates = {}; for (const x of rows) r[x.way] = { pct: String(x.pct), fixed: BigInt(x.fixed_minor) }; return r;
  }
  private showRates(r: Rates, cur: string) {
    const one = (x: Rates[Way]) => (x ? { pct: Number(x.pct).toString(), fixed: fmt(x.fixed, cur) } : null);
    return { card: one(r.CARD), wallet: one(r.WALLET) };
  }
  /**
   * Where the account's settlements start: its Bank Book opening, if it has one; else, for an account that took card money before Card settlements
   * existed, the day they came (that money was cleared by journal, by hand, and settling it here would move it to the bank twice); else nowhere.
   */
  private async startOf(trx: Trx, accountId: string): Promise<{ from: string; why: 'OPENING' | 'BEFORE_SETTLEMENTS' } | null> {
    const o = await trx.selectFrom('book_opening').select(sql<string>`as_of::text`.as('d')).where('book', '=', 'BANK').where('payment_account_id', '=', accountId).executeTakeFirst();
    if (o) return { from: o.d, why: 'OPENING' };
    const a = await trx.selectFrom('payment_account').select(sql<string | null>`settle_from::text`.as('d')).where('id', '=', accountId).executeTakeFirst();
    return a?.d ? { from: a.d, why: 'BEFORE_SETTLEMENTS' } : null;
  }
  /** The lines of the account's Bank Book that no standing settlement covers yet: from where its settlements start, in the person's branches. */
  private async openLines(trx: Trx, a: { id: string; currency: string }, sc: Scope | null): Promise<Open[]> {
    const start = await this.startOf(trx, a.id); const o = start && { d: start.from };
    const only = !sc || sc.all ? sql`` : sc.ids.length ? sql`AND m.branch_id IN (${sql.join(sc.ids.map((b) => sql`${b}::uuid`))})` : sql`AND false`;
    return (await sql<Open>`SELECT m.src, m.id::text AS id, m.d, m.at, m.branch_id::text AS branch_id, m.branch, m.party, m.what, m.doc, m.no, m.reference, m.method, m.inn::text AS inn, m.out::text AS out
      FROM (${this.books.bankMoves(a.id, a.currency)}) m
      WHERE m.src IN ('PAYMENT','DEPOSIT','DEPOSIT_REFUND','COMPANY','OTA') ${o ? sql`AND m.d >= ${o.d}` : sql``} ${only}
        AND NOT EXISTS (SELECT 1 FROM card_settlement_item i WHERE i.live AND i.source = m.src AND i.source_id = m.id)
      ORDER BY m.d, m.at, m.id`.execute(trx)).rows;
  }
  private async today(trx: Trx): Promise<string> {
    return (await sql<{ d: string | null }>`SELECT max(business_date)::text AS d FROM property WHERE status <> 'ARCHIVED'`.execute(trx)).rows[0]!.d ?? new Date().toISOString().slice(0, 10);
  }
  private seen(sc: Scope, a: { property_id: string | null }, links: string[]) {
    const used = links.length ? links : a.property_id ? [a.property_id] : null;          // none named: every branch may use it
    return sc.all || used === null || used.some((b) => this.scope.allows(sc, b));
  }

  /** Each card, gateway and wallet account with what is waiting to be paid out (and since when), its rates, and the bank accounts money can arrive in. */
  async overview() {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx);
      const accts = await trx.selectFrom('payment_account as a').select(['a.id', 'a.kind', 'a.name', 'a.bank_name', 'a.currency', 'a.status', 'a.property_id', last4.as('last4')]).where('a.kind', 'in', [...SETTLED_KINDS]).orderBy('a.name').execute();
      const links = await trx.selectFrom('payment_account_branch').select(['payment_account_id', 'property_id']).execute();
      const out = [];
      for (const a of accts) {
        if (!this.seen(sc, a, links.filter((l) => l.payment_account_id === a.id).map((l) => l.property_id))) continue;
        const open = await this.openLines(trx, a, sc); const rates = await this.rates(trx, a.id);
        if (a.status !== 'ACTIVE' && !open.length) continue;
        const total = open.reduce((s, l) => s + BigInt(l.inn) - BigInt(l.out), 0n);
        const last = await trx.selectFrom('card_settlement').select(sql<string | null>`max(settled_on)::text`.as('d')).where('from_account_id', '=', a.id).where('undone_at', 'is', null).executeTakeFirst();
        out.push({ id: a.id, kind: a.kind, name: a.name, label: a.name, currency: a.currency, closed: a.status !== 'ACTIVE', open: { count: open.length, amount: fmt(total, a.currency), oldest: open[0]?.d ?? null, oldestDays: open[0] ? days(open[0].d, today) : null }, lastSettled: last?.d ?? null, rates: this.showRates(rates, a.currency) });
      }
      // the company's own accounts first: a deposit from the card company goes to the account it was set up with, rarely to a personal one
      const banks = (await trx.selectFrom('payment_account as a').select(['a.id', 'a.name', 'a.bank_name', 'a.currency', 'a.property_id', 'a.owner_type', 'a.owner_name', last4.as('last4')]).where('a.kind', '=', 'BANK').where('a.status', '=', 'ACTIVE').orderBy(sql`a.owner_type = 'COMPANY'`, 'desc').orderBy('a.name').execute())
        .filter((b) => this.seen(sc, b, links.filter((l) => l.payment_account_id === b.id).map((l) => l.property_id)))
        .map((b) => ({ id: b.id, label: `${b.name}${b.last4 ? ` ••••${b.last4}` : ''}`, name: b.name, currency: b.currency, personal: b.owner_type !== 'COMPANY' ? b.owner_name : null }));
      return { today, companyWide: sc.all, ledgerFrom: (await trx.selectFrom('gl_settings').select('pms_posting_from').executeTakeFirst())?.pms_posting_from ?? null, accounts: out, banks };
    });
  }

  /** What one account took that the bank has not paid out yet, line by line, with the fee its rates give for each. */
  async open(q: z.infer<typeof OpenQ>) {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      const a = await this.account(trx, q.accountId); const cur = a.currency; const today = await this.today(trx);
      const rates = await this.rates(trx, a.id); const rows = await this.openLines(trx, a, sc);
      const lines = rows.map((l) => {
        const v = BigInt(l.inn) - BigInt(l.out); const fee = feeOf(rates, l.src, l.method, v);
        return { key: `${l.src}:${l.id}`, source: l.src, id: l.id, date: l.d, branch: l.branch_id ? { id: l.branch_id, name: l.branch } : null, party: l.party, what: l.what, doc: l.doc, receiptNo: l.no, reference: l.reference, method: l.method, way: wayOf(l.src, l.method), amount: fmt(v, cur), expectedFee: fee === undefined ? null : fmt(fee, cur), ageDays: days(l.d, today) };
      });
      return { account: { id: a.id, kind: a.kind, name: a.name, currency: cur }, rates: this.showRates(rates, cur), today, start: await this.startOf(trx, a.id), lines };
    });
  }

  /** The bank paid some of the account's payments into a bank account: the payments are settled, the deposit is recorded, the rest is the fee. */
  async settle(userId: string, i: z.infer<typeof SettleIn>) {
    if (new Set(i.lines.map((l) => `${l.source}:${l.id}`)).size !== i.lines.length) throw err(400, 'VALIDATION_FAILED', 'A payment is listed twice');
    return this.tdb.tx(async (trx) => {
      const a = await this.account(trx, i.accountId);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`card_settlement:${currentTenant().tenantId}:${a.id}`}))`.execute(trx);       // two people settling the same account wait for each other
      const bank = await this.books.side(trx, { book: 'BANK', accountId: i.bankAccountId });
      if ((await trx.selectFrom('payment_account').select('kind').where('id', '=', bank.accountId!).executeTakeFirstOrThrow()).kind !== 'BANK') throw err(400, 'NOT_A_BANK', 'Choose the bank account the money arrived in');
      if (bank.currency !== a.currency) throw err(400, 'CURRENCY_MISMATCH', 'Both accounts must be in the same currency');
      await this.books.checkDate(trx, i.date, bank.startsOn);
      // the payments themselves, as the desk's void locks them: a void at the same moment either finishes first (and the payment is no longer open here) or waits and finds it settled
      const payIds = [...new Set(i.lines.filter((l) => l.source === 'PAYMENT').map((l) => l.id))].sort();
      if (payIds.length) await trx.selectFrom('payment').select('id').where('id', 'in', payIds).orderBy('id').forUpdate().execute();
      const open = new Map((await this.openLines(trx, a, null)).map((l) => [`${l.src}:${l.id}`, l]));
      const picked: Open[] = [];
      for (const p of i.lines) {
        const l = open.get(`${p.source}:${p.id}`);
        if (!l) {
          if (await trx.selectFrom('card_settlement_item').select('settlement_id').where('source', '=', p.source).where('source_id', '=', p.id).where('live', '=', true).executeTakeFirst()) throw err(409, 'ALREADY_SETTLED', 'One of these payments is already in another settlement. Reload the list.');
          throw err(409, 'LINE_NOT_OPEN', 'One of these payments is not on this account, is not received yet, or is before the account’s settlements start (its Bank Book opening, or the day Card settlements came). Reload the list.');
        }
        picked.push(l);
      }
      await this.scope.assert('books.record', [...new Set(picked.map((l) => l.branch_id))]);
      const latest = picked.reduce((m, l) => (l.d > m ? l.d : m), picked[0]!.d);
      if (i.date < latest) throw err(400, 'DATE_BEFORE_PAYMENTS', `The money cannot arrive before the payments it covers: the latest is on ${latest}`);
      const cur = a.currency; const amt = (l: Open) => BigInt(l.inn) - BigInt(l.out);
      const gross = picked.reduce((s, l) => s + amt(l), 0n);
      if (gross <= 0n) throw err(400, 'NOTHING_CHOSEN', 'The payments chosen add up to nothing (refunds take as much out as came in)');
      const net = Money.parse(i.received, cur).minor;
      if (net <= 0n) throw err(400, 'AMOUNT_INVALID', 'Enter the amount that arrived in the bank');
      if (net > gross) throw err(409, 'MORE_THAN_TAKEN', `The bank paid ${fmt(net, cur).amount}, more than these payments come to (${fmt(gross, cur).amount}). Check whether a payment is missing from the ones chosen.`);
      const fee = gross - net;
      const rates = await this.rates(trx, a.id);
      let expected: bigint | null = 0n; for (const l of picked) { const f = feeOf(rates, l.src, l.method, amt(l)); if (f === undefined) { expected = null; break; } expected += f; }
      const byBranch = new Map<string | null, bigint>(); for (const l of picked) byBranch.set(l.branch_id, (byBranch.get(l.branch_id) ?? 0n) + amt(l));
      const fees = splitFee(fee, byBranch);
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`card_settlement_seq:${currentTenant().tenantId}`}))`.execute(trx);
      const seq = Number((await trx.selectFrom('card_settlement').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const t = currentTenant().tenantId;
      const s = await trx.insertInto('card_settlement').values({ tenant_id: t, seq, from_account_id: a.id, bank_account_id: bank.accountId!, settled_on: i.date, currency: cur, gross_minor: gross.toString(), net_minor: net.toString(), fee_minor: fee.toString(),
        expected_fee_minor: expected === null ? null : expected.toString(), lines: picked.length, reference: i.reference ?? null, note: i.note ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await trx.insertInto('card_settlement_share').values([...byBranch.entries()].map(([b, g]) => ({ tenant_id: t, settlement_id: s.id, property_id: b, gross_minor: g.toString(), fee_minor: fees.get(b)!.toString(), net_minor: (g - fees.get(b)!).toString() })) as never).execute();
      for (let k = 0; k < picked.length; k += 500) {
        await trx.insertInto('card_settlement_item').values(picked.slice(k, k + 500).map((l) => ({ tenant_id: t, settlement_id: s.id, source: l.src, source_id: l.id, property_id: l.branch_id, business_date: l.d, method: l.method, amount_minor: amt(l).toString() })) as never).execute();
      }
      await this.posting.onSettle(trx, s.id);
      await this.audit.record(trx, { action: 'finance.card_settlement.add', resourceType: 'card_settlement', resourceId: s.id, propertyId: byBranch.size === 1 ? [...byBranch.keys()][0] ?? undefined : undefined,
        after: { number: settlementNo(seq), account: a.name, bank: bank.label, date: i.date, payments: picked.length, gross: fmt(gross, cur).amount, received: fmt(net, cur).amount, fee: fmt(fee, cur).amount, expectedFee: expected === null ? null : fmt(expected, cur).amount } });
      return { id: s.id, number: settlementNo(seq), payments: picked.length, gross: fmt(gross, cur), received: fmt(net, cur), fee: fmt(fee, cur), expectedFee: expected === null ? null : fmt(expected, cur), difference: expected === null ? null : fmt(fee - expected, cur) };
    });
  }

  /** A wrong settlement is not changed or deleted: it is undone with a reason, its payments wait to be settled again, and the ledger gets the opposite. */
  async undo(userId: string, id: string, i: z.infer<typeof UndoIn>) {
    return this.tdb.tx(async (trx) => {
      const s = await trx.selectFrom('card_settlement').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(); if (!s) throw err(404, 'NOT_FOUND', 'No such settlement');
      if (s.undone_at) throw err(409, 'ALREADY_UNDONE', 'This settlement is already undone');
      const branches = (await trx.selectFrom('card_settlement_share').select('property_id').where('settlement_id', '=', id).execute()).map((x) => x.property_id);
      await this.scope.assert('books.record', branches);
      const matched = await sql<{ d: string }>`SELECT l.value_date::text AS d FROM voucher v JOIN gl_entry e ON e.tenant_id = v.tenant_id AND e.voucher_id = v.id JOIN bank_match m ON m.tenant_id = e.tenant_id AND m.gl_entry_id = e.id
        JOIN bank_statement_line l ON l.tenant_id = m.tenant_id AND l.id = m.statement_line_id WHERE v.source_module = 'CARD_SETTLEMENT' AND v.source_event_id = ${id} LIMIT 1`.execute(trx);
      if (matched.rows[0]) throw err(409, 'MATCHED_TO_STATEMENT', `This deposit is matched to the bank statement line of ${matched.rows[0].d}. Unmatch it under Finance → Bank reconciliation first.`);
      await trx.updateTable('card_settlement').set({ undone_by: userId, undone_at: sql`now()`, undo_reason: i.reason } as never).where('id', '=', id).execute();
      await trx.updateTable('card_settlement_item').set({ live: false } as never).where('settlement_id', '=', id).execute();
      await this.posting.onUndo(trx, id, i.reason);
      await this.audit.record(trx, { action: 'finance.card_settlement.undo', resourceType: 'card_settlement', resourceId: id, before: { number: settlementNo(s.seq), received: fmt(s.net_minor, s.currency).amount }, after: { reason: i.reason } });
      return { id, number: settlementNo(s.seq), undone: true };
    });
  }

  /** Settlements, newest first: what came in, what was kept against what should have been, and where each is in the ledger. */
  async history(q: z.infer<typeof HistoryQ>) {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      let x = trx.selectFrom('card_settlement as s').innerJoin('payment_account as f', (j) => j.onRef('f.id', '=', 's.from_account_id').onRef('f.tenant_id', '=', 's.tenant_id'))
        .innerJoin('payment_account as b', (j) => j.onRef('b.id', '=', 's.bank_account_id').onRef('b.tenant_id', '=', 's.tenant_id')).leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 's.created_by').onRef('u.tenant_id', '=', 's.tenant_id'))
        .select(['s.id', 's.seq', sql<string>`s.settled_on::text`.as('d'), 's.currency', 's.gross_minor', 's.net_minor', 's.fee_minor', 's.expected_fee_minor', 's.lines', 's.reference', 's.note', 's.created_at', 's.undone_at', 's.undo_reason', 'u.full_name as by', 'f.id as fid', 'f.name as fname',
          'b.id as bid', 'b.name as bname', sql<string | null>`coalesce(b.last4, right(b.account_number, 4), right(b.iban, 4))`.as('blast4'), sql<string[]>`ARRAY(SELECT coalesce(sh.property_id::text, '') FROM card_settlement_share sh WHERE sh.tenant_id = s.tenant_id AND sh.settlement_id = s.id)`.as('branches')])
        .orderBy('s.settled_on', 'desc').orderBy('s.seq', 'desc').limit(200);
      if (q.accountId) x = x.where('s.from_account_id', '=', q.accountId);
      const rows = (await x.execute()).filter((r) => sc.all || r.branches.every((b) => b !== '' && this.scope.allows(sc, b)));
      const vs = await this.posting.vouchers(trx, rows.map((r) => r.id));
      const waiting = new Set((await trx.selectFrom('finance_exception').select('source_event_id').where('status', '=', 'OPEN').where('source_module', 'in', ['CARD_SETTLEMENT', 'CARD_SETTLEMENT_UNDO']).execute()).map((e) => e.source_event_id));
      const items = [];
      for (const r of rows) {
        const c = r.currency; const fee = BigInt(r.fee_minor); const exp = r.expected_fee_minor === null ? null : BigInt(r.expected_fee_minor);
        items.push({ id: r.id, number: settlementNo(r.seq), date: r.d, from: { id: r.fid, name: r.fname }, bank: { id: r.bid, label: `${r.bname}${r.blast4 ? ` ••••${r.blast4}` : ''}` }, payments: r.lines,
          gross: fmt(r.gross_minor, c), received: fmt(r.net_minor, c), fee: fmt(fee, c), expectedFee: exp === null ? null : fmt(exp, c), difference: exp === null ? null : fmt(fee - exp, c),
          feePct: BigInt(r.gross_minor) > 0n ? (Number((fee * 100_000n) / BigInt(r.gross_minor)) / 1000).toFixed(2) : null,
          reference: r.reference, note: r.note, by: r.by, at: r.created_at, undone: r.undone_at ? { at: r.undone_at, reason: r.undo_reason } : null,
          ledger: { voucher: vs.get(r.id) ?? null, waiting: !vs.get(r.id) && !r.undone_at && (waiting.has(r.id) || (await this.posting.isOn(trx, r.d))) } });
      }
      return { items };
    });
  }

  /** One settlement with the payments it covers. */
  async detail(id: string) {
    const sc = await this.scope.of('books.view');
    return this.tdb.tx(async (trx) => {
      const s = await trx.selectFrom('card_settlement').selectAll().where('id', '=', id).executeTakeFirst(); if (!s) throw err(404, 'NOT_FOUND', 'No such settlement');
      const shares = await trx.selectFrom('card_settlement_share as sh').leftJoin('property as p', (j) => j.onRef('p.id', '=', 'sh.property_id').onRef('p.tenant_id', '=', 'sh.tenant_id')).select(['sh.property_id', 'p.name', 'sh.gross_minor', 'sh.fee_minor', 'sh.net_minor']).where('sh.settlement_id', '=', id).execute();
      if (!sc.all && shares.some((x) => !this.scope.allows(sc, x.property_id))) throw err(403, 'BRANCH_NOT_ALLOWED', 'This settlement covers a branch you do not have this permission for.');
      const a = await trx.selectFrom('payment_account').select(['id', 'currency']).where('id', '=', s.from_account_id).executeTakeFirstOrThrow(); const c = s.currency;
      const rows = (await sql<Open>`SELECT m.src, m.id::text AS id, m.d, m.at, m.branch_id::text AS branch_id, m.branch, m.party, m.what, m.doc, m.no, m.reference, m.method, m.inn::text AS inn, m.out::text AS out
        FROM (${this.books.bankMoves(a.id, a.currency)}) m JOIN card_settlement_item i ON i.settlement_id = ${id}::uuid AND i.source = m.src AND i.source_id = m.id ORDER BY m.d, m.at, m.id`.execute(trx)).rows;
      return {
        id, number: settlementNo(s.seq), date: s.settled_on, currency: c,
        branches: shares.map((x) => ({ id: x.property_id, name: x.name, gross: fmt(x.gross_minor, c), fee: fmt(x.fee_minor, c), received: fmt(x.net_minor, c) })),
        lines: rows.map((l) => ({ key: `${l.src}:${l.id}`, source: l.src, date: l.d, branch: l.branch_id ? { id: l.branch_id, name: l.branch } : null, party: l.party, what: l.what, doc: l.doc, receiptNo: l.no, reference: l.reference, method: l.method, amount: fmt(BigInt(l.inn) - BigInt(l.out), c) })),
      };
    });
  }

  // ───────────── what the bank or gateway keeps ─────────────
  async fees(accountId: string) {
    return this.tdb.tx(async (trx) => { const a = await this.account(trx, accountId); return { accountId: a.id, currency: a.currency, ...this.showRates(await this.rates(trx, a.id), a.currency) }; });
  }
  /** The rates agreed with the bank or gateway: a percentage of each payment and a fixed amount per payment, one pair for cards and one for wallets and bank accounts. Null takes a rate away. */
  async setFees(userId: string, accountId: string, i: z.infer<typeof FeesIn>) {
    return this.tdb.tx(async (trx) => {
      const a = await this.account(trx, accountId); const was = this.showRates(await this.rates(trx, a.id), a.currency); const t = currentTenant().tenantId;
      for (const [way, r] of [['CARD', i.card], ['WALLET', i.wallet]] as const) {
        if (!r) { await trx.deleteFrom('payment_account_fee').where('payment_account_id', '=', a.id).where('way', '=', way).execute(); continue; }
        const fixed = Money.parse(r.fixed, a.currency).minor;
        await trx.insertInto('payment_account_fee').values({ tenant_id: t, payment_account_id: a.id, way, pct: r.pct, fixed_minor: fixed.toString(), updated_by: userId } as never)
          .onConflict((oc) => oc.columns(['tenant_id', 'payment_account_id', 'way']).doUpdateSet({ pct: r.pct, fixed_minor: fixed.toString(), updated_by: userId, updated_at: new Date() } as never)).execute();
      }
      const now = this.showRates(await this.rates(trx, a.id), a.currency);
      await this.audit.record(trx, { action: 'finance.card_fees.set', resourceType: 'payment_account', resourceId: a.id, before: was, after: now });
      return { accountId: a.id, currency: a.currency, ...now };
    });
  }
}

const days = (from: string, to: string) => Math.max(0, Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000));

@Controller('v1/card-settlements')
export class CardSettlementsController {
  constructor(@Inject(CardSettlementsService) private readonly svc: CardSettlementsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('books.view', ANY) overview() { return this.svc.overview(); }
  @Get('open') @RequirePermission('books.view', ANY) open(@Query() q: unknown) { return this.svc.open(parse(OpenQ, q)); }
  @Get('history') @RequirePermission('books.view', ANY) history(@Query() q: unknown) { return this.svc.history(parse(HistoryQ, q)); }
  @Get('fees/:accountId') @RequirePermission('paymentaccount.view', ANY) fees(@Param('accountId', new ParseUUIDPipe()) id: string) { return this.svc.fees(id); }
  @Put('fees/:accountId') @RequirePermission('finance.setup') setFees(@Param('accountId', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.setFees(this.me(), id, parse(FeesIn, b)); }
  @Get(':id') @RequirePermission('books.view', ANY) detail(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.detail(id); }
  @Post() @RequirePermission('books.record', ANY) settle(@Body() b: unknown) { return this.svc.settle(this.me(), parse(SettleIn, b)); }
  @Post(':id/undo') @HttpCode(200) @RequirePermission('books.record', ANY) undo(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.undo(this.me(), id, parse(UndoIn, b)); }
}
