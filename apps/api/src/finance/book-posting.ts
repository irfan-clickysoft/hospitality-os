import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { currentTenant } from '../tenancy/tenant-context.js';
import { holdHandover, place, placeJoin } from './cash-place.js';
import { FinanceService } from './finance.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const PREFIX: Record<string, string> = { BANK: 'BB', CASH: 'CB', PETTY: 'PC' };
const no = (e: { book: string; seq: number }) => `${PREFIX[e.book]}-${String(e.seq).padStart(4, '0')}`;
/** Accounts kept by the desk or another module (money, guests, companies, suppliers, branches) are not chosen here; tax and the unclassified-receipts account are. */
const OPEN_CONTROLS = ['TAX', 'SUSPENSE'];
const DEFAULT_CODE = { EXPENSE: '5200', RECEIPT: '1800' } as const;      // Miscellaneous Approved Expense; Unallocated receipts, for the accountant to classify

interface Row { id: string; seq: number; book: 'BANK' | 'CASH' | 'PETTY'; payment_account_id: string | null; property_id: string | null; cash_account_id: string | null; direction: 'IN' | 'OUT'; kind: string; entry_date: string; amount_minor: string; party: string; category: string | null; purpose: string; reference: string | null; transfer_id: string | null; gl_account_id: string | null; voided_at: Date | null }
/** `to` is the cash account the cash went to; none is head office. */
interface Handover { id: string; property_id: string; d: string; amount: string; who: string; note: string | null; branch: string; to: string | null; to_name: string | null }
type Line = { accountId: string; propertyId: string | null; debit: bigint; credit: bigint; description: string | null; reference: string | null };
export interface LedgerChoice { id: string; code: string; name: string; type: string }

/**
 * Bank Book, Cash Book and Petty Cash entries in the ledger, once ledger posting is on (from its start date):
 * an expense is a payment voucher against the expense head, another receipt a receipt voucher, a move between books a contra voucher,
 * and a void the exact opposite of what the entry put in. Cash a branch hands over to head office moves from the branch's cash to head
 * office's (a contra voucher), or into the ledger account of the cash account it hands over to. Like the desk's money, a failure never blocks the entry: it waits in the exceptions list
 * (Finance → PMS posting) until it can be posted.
 */
@Injectable()
export class BookPostingService {
  constructor(@Inject(FinanceService) private readonly fin: FinanceService) {}

  private async from(trx: Trx): Promise<string | null> { return (await trx.selectFrom('gl_settings').select('pms_posting_from').executeTakeFirst())?.pms_posting_from ?? null; }
  private async on(trx: Trx, date: string) { const f = await this.from(trx); return !!f && date >= f; }

  private async guarded(trx: Trx, module: string, eventId: string, propertyId: string | null, fn: () => Promise<void>) {
    await sql`SAVEPOINT book_post`.execute(trx);
    try { await fn(); await sql`RELEASE SAVEPOINT book_post`.execute(trx); }
    catch (e) {
      await sql`ROLLBACK TO SAVEPOINT book_post`.execute(trx);
      const reason = (e instanceof HttpException ? String((e.getResponse() as { message?: string }).message ?? e.message) : (e as Error).message).slice(0, 400);
      await sql`INSERT INTO finance_exception (tenant_id, property_id, source_module, source_event_id, reason) VALUES (${currentTenant().tenantId}, ${propertyId}, ${module}, ${eventId}, ${reason})
        ON CONFLICT (tenant_id, source_module, source_event_id) DO UPDATE SET reason = EXCLUDED.reason, attempts = finance_exception.attempts + 1, status = 'OPEN', resolved_at = NULL`.execute(trx);
    }
  }
  private async wait(trx: Trx, module: string, eventId: string, propertyId: string | null, reason: string) {
    await sql`INSERT INTO finance_exception (tenant_id, property_id, source_module, source_event_id, reason) VALUES (${currentTenant().tenantId}, ${propertyId}, ${module}, ${eventId}, ${reason.slice(0, 400)})
      ON CONFLICT (tenant_id, source_module, source_event_id) DO UPDATE SET reason = EXCLUDED.reason, status = 'OPEN', resolved_at = NULL`.execute(trx);
  }
  private resolve(trx: Trx, module: string, eventId: string) {
    return trx.updateTable('finance_exception').set({ status: 'RESOLVED', resolved_at: new Date() } as never).where('source_module', '=', module).where('source_event_id', '=', eventId).where('status', '=', 'OPEN').execute();
  }
  private load(trx: Trx, where: { id?: string; transferId?: string }) {
    let q = trx.selectFrom('book_entry').select(['id', 'seq', 'book', 'payment_account_id', 'property_id', 'cash_account_id', 'direction', 'kind', sql<string>`entry_date::text`.as('entry_date'), 'amount_minor', 'party', 'category', 'purpose', 'reference', 'transfer_id', 'gl_account_id', 'voided_at']);
    q = where.id ? q.where('id', '=', where.id) : q.where('transfer_id', '=', where.transferId!);
    return q.orderBy('direction', 'desc').execute() as Promise<Row[]>;       // OUT before IN: the money leaves one book, then arrives in the other
  }

  // ───────────── which ledger accounts ─────────────
  private choices(trx: Trx) {
    return trx.selectFrom('gl_account').select(['id', 'code', 'name', 'account_type as type']).where('is_group', '=', false).where('active', '=', true)
      .where((w) => w.or([w('control_type', 'is', null), w('control_type', 'in', OPEN_CONTROLS)])).orderBy('code').execute() as Promise<LedgerChoice[]>;
  }
  /** What the entry screens offer when ledger posting is on: the expense heads, the other accounts, and what is chosen if nobody chooses. */
  async ledger(trx: Trx) {
    const from = await this.from(trx); if (!from) return null;
    const all = await this.choices(trx);
    const def = (code: string) => all.find((a) => a.code === code)?.id ?? null;
    return { from, expense: all.filter((a) => a.type === 'EXPENSE'), other: all.filter((a) => a.type !== 'EXPENSE'), defaults: { EXPENSE: def(DEFAULT_CODE.EXPENSE), RECEIPT: def(DEFAULT_CODE.RECEIPT) } };
  }
  /** The account a new expense or receipt is for: the one chosen (checked), else the one named like its category, else the default. Null while posting is off and nothing was chosen. */
  async accountFor(trx: Trx, kind: 'EXPENSE' | 'RECEIPT', date: string, chosen?: string, category?: string): Promise<string | null> {
    if (chosen) { await this.check(trx, chosen); return chosen; }
    if (!(await this.on(trx, date))) return null;
    return this.guess(trx, kind, category);
  }
  private async guess(trx: Trx, kind: 'EXPENSE' | 'RECEIPT', category?: string | null) {
    const all = await this.choices(trx);
    const named = category ? all.find((a) => a.name.toLowerCase() === category.trim().toLowerCase()) : undefined;
    return named?.id ?? all.find((a) => a.code === DEFAULT_CODE[kind])?.id ?? null;
  }
  async check(trx: Trx, accountId: string): Promise<LedgerChoice> {
    const a = (await this.choices(trx)).find((x) => x.id === accountId);
    if (a) return a;
    const any = await trx.selectFrom('gl_account').select(['code', 'name']).where('id', '=', accountId).executeTakeFirst();
    if (!any) throw err(400, 'ACCOUNT_UNKNOWN', 'That ledger account does not exist');
    throw err(400, 'ACCOUNT_NOT_ALLOWED', `${any.code} ${any.name} cannot be used here: it is a heading, switched off, or kept by another part of the system`);
  }
  private async money(trx: Trx, e: Pick<Row, 'book' | 'payment_account_id' | 'cash_account_id'>): Promise<string> {
    if (e.book === 'BANK') {
      const m = await trx.selectFrom('gl_posting_map').select('account_id').where('key', '=', `PAYACC:${e.payment_account_id}`).executeTakeFirst(); if (m) return m.account_id;
      const a = await trx.selectFrom('payment_account').select(['gl_account_id', 'name']).where('id', '=', e.payment_account_id!).executeTakeFirstOrThrow();
      if (a.gl_account_id) return a.gl_account_id;
      throw err(409, 'BANK_NO_LEDGER', `The bank account “${a.name}” has no ledger account yet. Create it under Finance → Banks and cash.`);
    }
    return e.cash_account_id ? this.cashAccount(trx, e.cash_account_id) : this.cash(trx, e.book);
  }
  private async cash(trx: Trx, book: 'CASH' | 'PETTY'): Promise<string> {
    const m = await trx.selectFrom('gl_posting_map').select('account_id').where('key', '=', book).executeTakeFirst(); if (m) return m.account_id;
    const a = await trx.selectFrom('gl_account').select('id').where('code', '=', book === 'CASH' ? '1010' : '1040').where('is_group', '=', false).where('active', '=', true).executeTakeFirst(); if (a) return a.id;
    throw err(409, 'NOT_MAPPED', `No ledger account is set for ${book === 'CASH' ? 'cash' : 'petty cash'}. Set it under Finance → PMS posting.`);
  }

  cashLedgerName(name: string) { return `Cash – ${name}`.slice(0, 120); }
  /** The ledger account of a cash account: its own, beside Cash in Hand, made the first time it is needed. Null while there is no chart of accounts. */
  async cashLedger(trx: Trx, id: string, userId?: string): Promise<string | null> {
    const a = await trx.selectFrom('cash_account').select(['name', 'gl_account_id']).where('id', '=', id).executeTakeFirstOrThrow(); if (a.gl_account_id) return a.gl_account_id;
    const cash = (await trx.selectFrom('gl_posting_map as m').innerJoin('gl_account as g', (j) => j.onRef('g.id', '=', 'm.account_id').onRef('g.tenant_id', '=', 'm.tenant_id')).select('g.parent_id').where('m.key', '=', 'CASH').executeTakeFirst())
      ?? (await trx.selectFrom('gl_account').select('parent_id').where('code', '=', '1010').where('is_group', '=', false).executeTakeFirst());
    if (!cash) return null;
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`cash_ledger:${currentTenant().tenantId}`}))`.execute(trx);
    const again = await trx.selectFrom('cash_account').select('gl_account_id').where('id', '=', id).executeTakeFirstOrThrow(); if (again.gl_account_id) return again.gl_account_id;
    const used = new Set((await trx.selectFrom('gl_account').select('code').where('code', '>', '1010').where('code', '<', '1040').execute()).map((x) => x.code));
    let code = ''; for (let n = 1011; n < 1040; n++) if (!used.has(String(n))) { code = String(n); break; }
    if (!code) throw err(409, 'CASH_CODES_USED', 'The cash account codes 1011 to 1039 are all used');
    const g = await trx.insertInto('gl_account').values({ tenant_id: currentTenant().tenantId, code, name: this.cashLedgerName(a.name), parent_id: cash.parent_id, account_type: 'ASSET', normal_balance: 'DEBIT', is_group: false, control_type: 'CASH', ...(userId ? { created_by: userId } : {}) } as never).returning('id').executeTakeFirstOrThrow();
    await trx.updateTable('cash_account').set({ gl_account_id: g.id }).where('id', '=', id).execute();
    return g.id;
  }
  private async cashAccount(trx: Trx, id: string): Promise<string> {
    const g = await this.cashLedger(trx, id); if (g) return g;
    throw err(409, 'NO_CHART', 'Load the chart of accounts first: this cash account has no ledger account yet.');
  }

  // ───────────── posting ─────────────
  /** An expense or other receipt just entered. */
  async onEntry(trx: Trx, entryId: string) {
    const [e] = await this.load(trx, { id: entryId }); if (!e || e.kind === 'TRANSFER' || !(await this.on(trx, e.entry_date))) return;
    await this.guarded(trx, 'BOOK_ENTRY', e.id, e.property_id, () => this.postEntry(trx, e));
  }
  /** Both halves of a move between books (or the one half, for head-office cash put into petty cash). */
  async onTransfer(trx: Trx, transferId: string) {
    const hs = await this.load(trx, { transferId }); if (!hs.length || !(await this.on(trx, hs[0]!.entry_date))) return;
    await this.guarded(trx, 'BOOK_TRANSFER', transferId, hs[0]!.property_id, () => this.postTransfer(trx, hs));
  }
  /** An entry (or a whole move) voided: whatever it put in the ledger comes out, dated like the entry. Never posted: nothing to undo. */
  async onVoid(trx: Trx, e: { id: string; transfer_id: string | null; property_id: string | null }, reason: string) {
    const [module, ev] = e.transfer_id ? ['BOOK_TRANSFER', e.transfer_id] : ['BOOK_ENTRY', e.id];
    if (!(await trx.selectFrom('voucher').select('id').where('source_module', '=', module).where('source_event_id', '=', ev).executeTakeFirst())) { await this.resolve(trx, module, ev); return; }
    await this.guarded(trx, 'BOOK_VOID', ev, e.property_id, () => this.postVoid(trx, module, ev, reason));
  }

  private async postEntry(trx: Trx, e: Row) {
    if (!e.gl_account_id) {                                  // made before posting was on: the account named like its category, else the default
      const g = await this.guess(trx, e.kind === 'EXPENSE' ? 'EXPENSE' : 'RECEIPT', e.category);
      if (!g) throw err(409, 'NO_LEDGER_ACCOUNT', `${no(e)} has no ledger account. Choose its expense head on the entry, then try again.`);
      await trx.updateTable('book_entry').set({ gl_account_id: g } as never).where('id', '=', e.id).execute(); e.gl_account_id = g;
    }
    const money = await this.money(trx, e); const a = BigInt(e.amount_minor); const inn = e.direction === 'IN';
    const l = (accountId: string, dr: boolean): Line => ({ accountId, propertyId: e.property_id, debit: dr ? a : 0n, credit: dr ? 0n : a, description: `${e.party}: ${e.purpose}`.slice(0, 300), reference: e.reference ?? no(e) });
    await this.fin.postSystem(trx, { type: e.book === 'BANK' ? (inn ? 'BRV' : 'BPV') : inn ? 'CRV' : 'CPV', date: e.entry_date, narration: `${no(e)} · ${e.party}: ${e.purpose}`, module: 'BOOK_ENTRY', eventId: e.id, lines: [l(money, inn), l(e.gl_account_id, !inn)] });
  }
  private async postTransfer(trx: Trx, hs: Row[]) {
    const h0 = hs[0]!; const a = BigInt(h0.amount_minor);
    const lines: Line[] = [];
    for (const h of hs) lines.push({ accountId: await this.money(trx, h), propertyId: h.property_id, debit: h.direction === 'IN' ? a : 0n, credit: h.direction === 'OUT' ? a : 0n, description: h.purpose.slice(0, 300), reference: h.reference ?? no(h) });
    if (hs.length === 1) lines.push({ accountId: await this.cash(trx, 'CASH'), propertyId: null, debit: h0.direction === 'OUT' ? a : 0n, credit: h0.direction === 'IN' ? a : 0n, description: 'Head office cash', reference: h0.reference ?? no(h0) });
    await this.fin.postSystem(trx, { type: 'CTV', date: h0.entry_date, narration: `${hs.map(no).join(' → ')}: ${h0.purpose}`, module: 'BOOK_TRANSFER', eventId: h0.transfer_id!, lines });
  }
  private async postVoid(trx: Trx, module: string, ev: string, reason: string) {
    const orig = await trx.selectFrom('voucher').select(['id', 'voucher_type', sql<string>`voucher_date::text`.as('d')]).where('source_module', '=', module).where('source_event_id', '=', ev).executeTakeFirstOrThrow();
    // the entry's own voucher and any later corrections of its expense head, undone together
    const net = (await sql<{ account_id: string; property_id: string | null; n: string }>`
      SELECT l.account_id, l.property_id, sum(l.debit_minor - l.credit_minor)::text AS n FROM voucher v JOIN voucher_line l ON l.tenant_id = v.tenant_id AND l.voucher_id = v.id
      WHERE v.status = 'POSTED' AND ((v.source_module = ${module} AND v.source_event_id = ${ev}) OR (v.source_module = 'BOOK_RECLASS' AND v.source_event_id LIKE ${`${ev}:%`}))
      GROUP BY l.account_id, l.property_id`.execute(trx)).rows.filter((r) => BigInt(r.n) !== 0n);
    const hs = await this.load(trx, module === 'BOOK_TRANSFER' ? { transferId: ev } : { id: ev });
    const label = hs.map(no).join(' → ');
    // a move that left every account where it was (an old move from head office's cash to a branch's, both kept as the branch's cash) is undone line by line
    const lines = net.length ? net.map((r) => { const v = BigInt(r.n); return { accountId: r.account_id, propertyId: r.property_id, debit: v < 0n ? -v : 0n, credit: v > 0n ? v : 0n }; })
      : (await trx.selectFrom('voucher_line').select(['account_id', 'property_id', 'debit_minor', 'credit_minor']).where('voucher_id', '=', orig.id).orderBy('line_no').execute())
        .map((l) => ({ accountId: l.account_id, propertyId: l.property_id, debit: BigInt(l.credit_minor), credit: BigInt(l.debit_minor) }));
    await this.fin.postSystem(trx, { type: orig.voucher_type as 'CTV', date: orig.d, narration: `Void of ${label}: ${reason}`, module: 'BOOK_VOID', eventId: ev,
      lines: lines.map((l) => ({ ...l, description: `Void: ${reason}`.slice(0, 300), reference: label })) });
  }

  /** The expense head of an entry is corrected: if it is already in the ledger, a journal moves the amount from the old account to the new one. */
  async reclass(trx: Trx, e: { id: string; seq: number; book: string; direction: string; property_id: string | null; transfer_id: string | null }, from: string | null, to: string, userId: string) {
    const posted = await trx.selectFrom('voucher').select('id').where('source_module', '=', 'BOOK_ENTRY').where('source_event_id', '=', e.id).executeTakeFirst();
    if (!posted) {                                            // waiting in the exceptions list, or never due: try again now with the right account
      if (await trx.selectFrom('finance_exception').select('id').where('source_module', '=', 'BOOK_ENTRY').where('source_event_id', '=', e.id).where('status', '=', 'OPEN').executeTakeFirst()) { await this.resolve(trx, 'BOOK_ENTRY', e.id); }
      await this.onEntry(trx, e.id); return;
    }
    if (!from || from === to) return;
    const k = Number((await sql<{ n: number }>`SELECT count(*)::int AS n FROM voucher WHERE source_module = 'BOOK_RECLASS' AND source_event_id LIKE ${`${e.id}:%`}`.execute(trx)).rows[0]!.n) + 1;
    const amt = BigInt((await trx.selectFrom('book_entry').select('amount_minor').where('id', '=', e.id).executeTakeFirstOrThrow()).amount_minor);
    const names = await trx.selectFrom('gl_account').select(['id', 'code', 'name']).where('id', 'in', [from, to]).execute();
    const nm = (id: string) => { const a = names.find((x) => x.id === id); return a ? `${a.code} ${a.name}` : id; };
    const out = e.direction === 'OUT';                       // an expense sits on the debit side; a receipt on the credit side
    const d = (await sql<{ d: string }>`SELECT entry_date::text AS d FROM book_entry WHERE id = ${e.id}`.execute(trx)).rows[0]!.d;
    await this.fin.postSystem(trx, { type: 'JV', date: d, userId, narration: `${no(e as Row)} moved from ${nm(from)} to ${nm(to)}`, module: 'BOOK_RECLASS', eventId: `${e.id}:${k}`, lines: [
      { accountId: to, propertyId: e.property_id, debit: out ? amt : 0n, credit: out ? 0n : amt, description: `Correct head: ${nm(to)}`, reference: no(e as Row) },
      { accountId: from, propertyId: e.property_id, debit: out ? 0n : amt, credit: out ? amt : 0n, description: `Was: ${nm(from)}`, reference: no(e as Row) }] });
  }

  // ───────────── cash a branch hands over ─────────────
  /** A branch hands its cash over: in the ledger it moves from the branch's cash to head office's (no branch), or to the account of the cash account it went to, where it stays the branch's money. Handovers are never changed. */
  async onHandover(trx: Trx, id: string) {
    const h = await this.handover(trx, id); if (!h || !(await this.on(trx, h.d))) return;
    await this.guarded(trx, 'BOOK_HANDOVER', h.id, h.property_id, () => this.postHandover(trx, h));
  }
  private async handover(trx: Trx, id: string) {
    await holdHandover(trx, id);                                    // a move of its cash at the same moment waits until it is in the ledger, and then moves it there
    return (await sql<Handover>`SELECT h.id::text AS id, h.property_id::text AS property_id, h.business_date::text AS d, h.amount_minor::text AS amount, h.received_by_name AS who, h.note, p.name AS branch, c.id::text AS to, c.name AS to_name
      FROM cash_handover h ${placeJoin} JOIN property p ON p.tenant_id = h.tenant_id AND p.id = h.property_id LEFT JOIN cash_account c ON c.tenant_id = h.tenant_id AND c.id = ${place} WHERE h.id = ${id}::uuid`.execute(trx)).rows[0];
  }
  private async postHandover(trx: Trx, h: Handover) {
    const cash = await this.cash(trx, 'CASH'); const a = BigInt(h.amount);
    const what = `Cash handed over by ${h.branch} to ${h.who}`.slice(0, 300);
    await this.fin.postSystem(trx, { type: 'CTV', date: h.d, narration: `${what}${h.note ? `: ${h.note}` : ''}`.slice(0, 500), module: 'BOOK_HANDOVER', eventId: h.id, lines: [
      { ...(await this.arrives(trx, h)), debit: a, credit: 0n, description: `${h.to_name ?? 'Head office cash'}, from ${h.branch}`.slice(0, 300), reference: 'Handover' },
      { accountId: cash, propertyId: h.property_id, debit: 0n, credit: a, description: what, reference: 'Handover' }] });
  }
  /** Where the cash arrives: head office's cash has no branch; in a cash account it is still the branch's money. */
  private async arrives(trx: Trx, h: Handover) { return h.to ? { accountId: await this.cashAccount(trx, h.to), propertyId: h.property_id } : { accountId: await this.cash(trx, 'CASH'), propertyId: null }; }
  /** It turned out that the cash went somewhere else than first recorded. In the ledger already: a contra voucher moves it to the right place. Not there yet: it is posted to the right place when its turn comes. */
  async onHandoverMoved(trx: Trx, id: string) {
    const h = await this.handover(trx, id); if (!h) return;
    if (!(await trx.selectFrom('voucher').select('id').where('source_module', '=', 'BOOK_HANDOVER').where('source_event_id', '=', id).executeTakeFirst())) return;
    // in the ledger already, but posting is switched off now: it waits in the exceptions list, and is moved when posting is on and it is tried again
    if (!(await this.from(trx))) { await this.wait(trx, 'BOOK_HANDOVER_MOVE', id, h.property_id, `Ledger posting is off: the cash handed over by ${h.branch} on ${h.d} is moved in the ledger once it is on again`); return; }
    await this.guarded(trx, 'BOOK_HANDOVER_MOVE', id, h.property_id, () => this.postHandoverMove(trx, h));
  }
  /** Moves what the ledger still has in the old place: nothing if it already agrees, so trying again never moves it twice. */
  private async postHandoverMove(trx: Trx, h: Handover) {
    const a = BigInt(h.amount); const to = await this.arrives(trx, h);
    const net = (await sql<{ account_id: string; property_id: string | null; n: string }>`
      SELECT l.account_id::text AS account_id, l.property_id::text AS property_id, sum(l.debit_minor - l.credit_minor)::text AS n FROM voucher v JOIN voucher_line l ON l.tenant_id = v.tenant_id AND l.voucher_id = v.id
      WHERE v.status = 'POSTED' AND ((v.source_module = 'BOOK_HANDOVER' AND v.source_event_id = ${h.id}) OR (v.source_module = 'BOOK_HANDOVER_MOVE' AND v.source_event_id LIKE ${`${h.id}:%`}))
      GROUP BY 1, 2`.execute(trx)).rows;
    const from = net.find((r) => BigInt(r.n) === a);                // the place that holds this handover's cash now (the branch's own cash is on the other side)
    if (!from || (from.account_id === to.accountId && from.property_id === to.propertyId)) { await this.resolve(trx, 'BOOK_HANDOVER_MOVE', h.id); return; }
    const k = Number((await sql<{ n: number }>`SELECT count(*)::int AS n FROM voucher WHERE source_module = 'BOOK_HANDOVER_MOVE' AND source_event_id LIKE ${`${h.id}:%`}`.execute(trx)).rows[0]!.n) + 1;
    const what = `Cash handed over by ${h.branch} on ${h.d} went to ${h.to_name ?? 'head office'}`.slice(0, 300);
    await this.fin.postSystem(trx, { type: 'CTV', date: h.d, narration: what, module: 'BOOK_HANDOVER_MOVE', eventId: `${h.id}:${k}`, lines: [
      { ...to, debit: a, credit: 0n, description: what, reference: 'Handover' }, { accountId: from.account_id, propertyId: from.property_id, debit: 0n, credit: a, description: what, reference: 'Handover' }] });
    await this.resolve(trx, 'BOOK_HANDOVER_MOVE', h.id);
  }
  private pendingHandovers(trx: Trx, from: string, skipListed = false) {
    return sql<{ id: string }>`
      SELECT h.id::text AS id FROM cash_handover h WHERE h.business_date >= ${from}::date AND h.amount_minor > 0
        AND NOT EXISTS (SELECT 1 FROM voucher v WHERE v.tenant_id = h.tenant_id AND v.source_module = 'BOOK_HANDOVER' AND v.source_event_id = h.id::text)
        AND (${!skipListed} OR NOT EXISTS (SELECT 1 FROM finance_exception x WHERE x.tenant_id = h.tenant_id AND x.status = 'OPEN' AND x.source_module = 'BOOK_HANDOVER' AND x.source_event_id = h.id::text))
      ORDER BY h.business_date, h.created_at LIMIT 1000`.execute(trx);
  }

  // ───────────── what the screens show, and catching up ─────────────
  /** For each entry: the voucher it is in, its ledger account, and whether it is still waiting to be posted. */
  async info(trx: Trx, entries: Array<{ id: string; transfer_id: string | null; date: string; voided: boolean }>) {
    const out = new Map<string, { voucher: { id: string; number: string | null } | null; account: { id: string; code: string; name: string } | null; waiting: boolean }>();
    if (!entries.length) return out;
    const from = await this.from(trx);
    const evs = [...new Set(entries.map((e) => e.transfer_id ?? e.id))];
    const vs = await trx.selectFrom('voucher').select(['id', 'voucher_no', 'source_event_id']).where('source_module', 'in', ['BOOK_ENTRY', 'BOOK_TRANSFER']).where('source_event_id', 'in', evs).execute();
    const acc = await trx.selectFrom('book_entry as e').innerJoin('gl_account as g', (j) => j.onRef('g.id', '=', 'e.gl_account_id').onRef('g.tenant_id', '=', 'e.tenant_id')).select(['e.id', 'g.id as gid', 'g.code', 'g.name']).where('e.id', 'in', entries.map((e) => e.id)).execute();
    for (const e of entries) {
      const v = vs.find((x) => x.source_event_id === (e.transfer_id ?? e.id)); const a = acc.find((x) => x.id === e.id);
      out.set(e.id, { voucher: v ? { id: v.id, number: v.voucher_no } : null, account: a ? { id: a.gid, code: a.code, name: a.name } : null, waiting: !v && !e.voided && !!from && e.date >= from });
    }
    return out;
  }
  private pending(trx: Trx, from: string, skipListed = false) {
    return sql<{ ev: string; property_id: string | null; transfer: boolean }>`
      SELECT DISTINCT coalesce(e.transfer_id::text, e.id::text) AS ev, min(e.property_id::text)::uuid AS property_id, bool_or(e.transfer_id IS NOT NULL) AS transfer FROM book_entry e
      WHERE e.voided_at IS NULL AND e.entry_date >= ${from}::date
        AND NOT EXISTS (SELECT 1 FROM voucher v WHERE v.tenant_id = e.tenant_id AND v.source_module IN ('BOOK_ENTRY','BOOK_TRANSFER') AND v.source_event_id = coalesce(e.transfer_id::text, e.id::text))
        AND (${!skipListed} OR NOT EXISTS (SELECT 1 FROM finance_exception x WHERE x.tenant_id = e.tenant_id AND x.status = 'OPEN' AND x.source_module IN ('BOOK_ENTRY','BOOK_TRANSFER') AND x.source_event_id = coalesce(e.transfer_id::text, e.id::text)))
      GROUP BY coalesce(e.transfer_id::text, e.id::text) ORDER BY 1 LIMIT 1000`.execute(trx);
  }
  /** How many live entries and cash handovers since posting started are not in the ledger yet. */
  async waiting(trx: Trx): Promise<number> { const f = await this.from(trx); return f ? (await this.pending(trx, f)).rows.length + (await this.pendingHandovers(trx, f)).rows.length : 0; }
  /** Posts every live entry and cash handover since posting started that is not in the ledger yet (made before posting was switched on, or failed). */
  async catchUp(trx: Trx): Promise<number> {
    const f = await this.from(trx); if (!f) return 0;
    let n = 0;
    for (const r of (await this.pending(trx, f, true)).rows) {      // those already in the exceptions list were just tried
      if (r.transfer) await this.onTransfer(trx, r.ev); else await this.onEntry(trx, r.ev);
      if (await trx.selectFrom('voucher').select('id').where('source_module', 'in', ['BOOK_ENTRY', 'BOOK_TRANSFER']).where('source_event_id', '=', r.ev).executeTakeFirst()) { n++; await this.resolve(trx, r.transfer ? 'BOOK_TRANSFER' : 'BOOK_ENTRY', r.ev); }
    }
    for (const r of (await this.pendingHandovers(trx, f, true)).rows) {
      await this.onHandover(trx, r.id);
      if (await trx.selectFrom('voucher').select('id').where('source_module', '=', 'BOOK_HANDOVER').where('source_event_id', '=', r.id).executeTakeFirst()) { n++; await this.resolve(trx, 'BOOK_HANDOVER', r.id); }
    }
    return n;
  }
  /** One exception from the list tried again (throws if it still cannot post). */
  async retryOne(trx: Trx, module: string, ev: string) {
    if (module === 'BOOK_ENTRY') { const [e] = await this.load(trx, { id: ev }); if (e && !e.voided_at && (await this.on(trx, e.entry_date))) await this.postEntry(trx, e); return; }
    if (module === 'BOOK_TRANSFER') { const hs = await this.load(trx, { transferId: ev }); if (hs.length && !hs[0]!.voided_at && (await this.on(trx, hs[0]!.entry_date))) await this.postTransfer(trx, hs); return; }
    if (module === 'BOOK_HANDOVER') { const h = await this.handover(trx, ev); if (h && (await this.on(trx, h.d))) await this.postHandover(trx, h); return; }
    if (module === 'BOOK_HANDOVER_MOVE') {
      if (!(await this.from(trx))) throw err(409, 'POSTING_OFF', 'Ledger posting is off: switch it on, then try again');
      const h = await this.handover(trx, ev); if (h) await this.postHandoverMove(trx, h); return;
    }
    if (module === 'BOOK_VOID') {
      const hs = await this.load(trx, { transferId: ev }); const m = hs.length ? 'BOOK_TRANSFER' : 'BOOK_ENTRY'; const e = hs[0] ?? (await this.load(trx, { id: ev }))[0];
      if (!e) return;
      const reason = (await trx.selectFrom('book_entry').select('void_reason').where('id', '=', e.id).executeTakeFirst())?.void_reason ?? 'voided';
      if (await trx.selectFrom('voucher').select('id').where('source_module', '=', m).where('source_event_id', '=', ev).executeTakeFirst()) await this.postVoid(trx, m, ev, reason);
    }
  }
}
