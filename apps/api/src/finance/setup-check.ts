import { Controller, Get, Inject, Injectable, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { PAYROLL_ACCOUNTS } from '../payroll/payroll.js';
import { TenantDb } from '../db/tenant-db.js';
import { BooksService } from './books.js';
import { FinanceService } from './finance.js';
import { DEFAULT_MAP, MADE_ON_USE, PmsPostingService } from './pms-posting.js';
import { FinanceScope } from './scope.js';

type Trx = Transaction<DB>;
/** OK: ready. MISSING: not set up. ATTENTION: set up, but something has to be looked at. LATER: nothing wrong, done at the end or only to know. */
export type CheckStatus = 'OK' | 'MISSING' | 'ATTENTION' | 'LATER';
/** One thing that was looked at. `say` picks the words on the page, `v` fills them in, `fix` is the page where it is put right. */
export interface CheckItem { key: string; status: CheckStatus; say: string; v?: Record<string, string | number>; names?: string[]; fix?: string }
export interface CheckPlace { id: string; name: string; items: CheckItem[] }

const isDay = (s: string) => { const d = new Date(`${s}T00:00:00Z`); return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };
const Q = z.object({ start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-01-01').refine(isDay, 'No such date') }).strict();
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** Filled by the posting itself from the standard chart the first time it is needed, so an empty one is no gap while that account exists. */
const FILLED_ON_USE = ['SECURITY_DEPOSIT', 'COMMISSION_EXPENSE', 'COMMISSION_PAYABLE', 'DUE_FROM', 'DUE_TO'];
const FIX = { accounts: '/finance?tab=accounts', posting: '/finance?tab=posting', vouchers: '/finance?tab=vouchers', periods: '/finance?tab=periods', banks: '/finance?tab=banks', bankbook: '/finance?tab=bankbook', cashbook: '/finance?tab=cashbook', petty: '/finance?tab=petty', cash: '/finance?tab=cash', night: '/reports?tab=nightaudit', payAccounts: '/payroll?tab=accounts', employees: '/payroll?tab=employees' };

/**
 * Is the accounting set up well enough to start from a given day? It reads what the other finance pages keep and says what is ready and what is
 * missing, for the company, each bank account, each branch and the cash head office and others keep. It changes nothing.
 * A branch role sees its own branches and the bank accounts only they use; what belongs to the whole company needs a company-wide role.
 */
@Injectable()
export class SetupCheckService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FinanceScope) private readonly scope: FinanceScope, @Inject(FinanceService) private readonly fin: FinanceService, @Inject(PmsPostingService) private readonly posting: PmsPostingService,
    @Inject(BooksService) private readonly books: BooksService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  async check(start: string) {
    const sc = await this.scope.of('finance.view'); const bk = await this.scope.of('books.view'); const pay = await this.scope.of('payroll.view');
    const wide = sc.all && bk.all; const before = addDays(start, -1);
    const st = await this.posting.status();
    const places = await this.tdb.tx((trx) => this.load(trx, start));
    const setup = bk.all || bk.ids.length ? await this.books.setup() : null;      // limited to the branches this person keeps books for

    // ── what is in the ledger on the day before, beside what the books say: only where one ledger account is one book's alone ──
    const uses = new Map<string, number>(); for (const id of [places.cashAcc, places.pettyAcc, ...places.cashAccounts.map((a) => a.gl), ...places.banks.map((b) => b.gl)]) if (id) uses.set(id, (uses.get(id) ?? 0) + 1);
    const compare = async (gl: string | null, currency: string, opening: { asOf: string } | null, branch: string | null | undefined, book: () => Promise<bigint>): Promise<CheckItem[]> => {
      if (!wide || !st.enabledFrom || !gl || uses.get(gl)! > 1 || !opening || opening.asOf > start || currency !== places.base) return [];
      const ledger = await this.tdb.tx((trx) => this.ledger(trx, gl, before, branch)); const b = await book(); const f = (v: bigint) => Money.ofMinor(v, currency).toDecimalString();
      const v = { c: currency, d: before, book: f(b), ledger: f(ledger), diff: f(b > ledger ? b - ledger : ledger - b) };
      return [b === ledger ? { key: 'balance', status: 'OK', say: 'ok', v } : { key: 'balance', status: 'ATTENTION', say: b > ledger ? 'less' : 'more', v, fix: FIX.vouchers }];
    };
    const minor = (m: { amount: string } | null, c: string) => { const a = m?.amount ?? '0'; return Money.parse(a.replace(/^-/, ''), c).minor * (a.startsWith('-') ? -1n : 1n); };
    const opens = (key: string, o: { asOf: string; amount: { amount: string } } | null, currency: string, fix: string): CheckItem =>
      !o ? { key, status: 'MISSING', say: 'none', v: { start }, fix } : o.asOf > start ? { key, status: 'ATTENTION', say: 'late', v: { d: o.asOf, start }, fix } : { key, status: 'OK', say: 'ok', v: { d: o.asOf, a: o.amount.amount, c: currency } };

    const banks: CheckPlace[] = [];
    for (const b of setup?.banks.filter((x) => !x.closed) ?? []) {
      const p = places.banks.find((x) => x.id === b.id)!; const items: CheckItem[] = [];
      if (p.kind === 'BANK') {
        const gaps = [!p.branches && 'branches', !p.purpose && 'purpose', !p.account_type && 'type'].filter((x): x is string => !!x);
        items.push(gaps.length ? { key: 'details', status: 'MISSING', say: 'none', names: gaps, fix: FIX.banks } : { key: 'details', status: 'OK', say: 'ok' });
        if (p.owner_type !== 'COMPANY') items.push(p.authorised ? { key: 'authorised', status: 'OK', say: 'ok' } : { key: 'authorised', status: 'MISSING', say: 'none', v: { who: b.personal ?? '' }, fix: FIX.banks });
        items.push(!p.gl ? { key: 'ledger', status: 'MISSING', say: 'none', fix: FIX.banks } : uses.get(p.gl)! > 1 ? { key: 'ledger', status: 'ATTENTION', say: 'shared', v: { code: p.code! }, fix: FIX.posting } : { key: 'ledger', status: 'OK', say: 'ok', v: { code: p.code! } });
      }
      items.push(opens('bankbook', b.opening, b.currency, FIX.bankbook));
      items.push(...await compare(p.gl, b.currency, b.opening, undefined, async () => minor((await this.books.bank({ accountId: b.id, from: start, to: start })).opening, b.currency)));
      banks.push({ id: b.id, name: b.name, items });
    }

    const branches: CheckPlace[] = [];
    for (const p of places.live.filter((x) => this.scope.allows(sc, x.id))) {
      const items: CheckItem[] = []; const kept = setup?.branches.find((x) => x.id === p.id);
      if (kept) {
        items.push(opens('cashbook', kept.opening, p.currency, FIX.cashbook));
        items.push(...await compare(places.cashAcc, p.currency, kept.opening, p.id, async () => minor((await this.books.cash({ branchId: p.id, from: start, to: start })).opening, p.currency)));
        const f = places.petty.find((x) => x.property_id === p.id);
        items.push(!f ? { key: 'petty', status: 'ATTENTION', say: 'none', fix: FIX.petty } : f.d > start ? { key: 'petty', status: 'ATTENTION', say: 'late', v: { d: f.d, start }, fix: FIX.petty } : { key: 'petty', status: 'OK', say: 'ok', v: { d: f.d } });
      }
      const n = p.banks; items.push(n ? { key: 'bank', status: 'OK', say: 'ok', v: { n } } : { key: 'bank', status: 'MISSING', say: 'none', fix: FIX.banks });
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: p.timezone }).format(this.clock.now());
      items.push(p.d < addDays(today, -1) ? { key: 'day', status: 'ATTENTION', say: 'behind', v: { d: p.d }, fix: FIX.night } : { key: 'day', status: 'OK', say: 'ok', v: { d: p.d } });
      if (this.scope.allows(pay, p.id)) items.push(p.staff ? { key: 'staff', status: 'OK', say: 'ok', v: { n: p.staff } } : { key: 'staff', status: 'MISSING', say: 'none', fix: FIX.employees });
      branches.push({ id: p.id, name: p.name, items });
    }

    // cash that is not at a branch: head office's, and what others keep
    const cash: CheckPlace[] = [];
    if (setup?.headOffice && sc.all) { const h = setup.headOffice;
      cash.push({ id: 'HEAD_OFFICE', name: '', items: [opens('cashbook', h.opening, h.currency, FIX.cashbook), ...await compare(places.cashAcc, h.currency, h.opening, null, async () => minor((await this.books.cash({ headOffice: 'true', from: start, to: start })).opening, h.currency))] }); }
    for (const a of setup?.cashAccounts.filter((x) => !x.closed) ?? []) cash.push({ id: a.id, name: a.name, items: [opens('cashbook', a.opening, a.currency, FIX.cashbook),
      ...await compare(places.cashAccounts.find((x) => x.id === a.id)?.gl ?? null, a.currency, a.opening, undefined, async () => minor((await this.books.cash({ cashAccountId: a.id, from: start, to: start })).opening, a.currency))] });

    const company = sc.all ? await this.company(start, st, places) : null;
    const all = [...(company ?? []), ...[...banks, ...branches, ...cash].flatMap((p) => p.items)]; const count = (s: CheckStatus) => all.filter((i) => i.status === s).length;
    return { start, before, companyWide: sc.all, counts: { ok: count('OK'), missing: count('MISSING'), attention: count('ATTENTION'), later: count('LATER') }, company, banks, branches, cash, notLive: places.notLive.filter((x) => this.scope.allows(sc, x.id)).map((x) => x.name) };
  }

  /** What belongs to the whole company. */
  private async company(start: string, st: Awaited<ReturnType<PmsPostingService['status']>>, p: Awaited<ReturnType<SetupCheckService['load']>>): Promise<CheckItem[]> {
    const out: CheckItem[] = [];
    out.push(p.chart ? { key: 'chart', status: 'OK', say: 'ok', v: { n: p.chart } } : { key: 'chart', status: 'MISSING', say: 'none', fix: FIX.accounts });
    const on = st.enabledFrom;
    out.push(!on ? { key: 'posting', status: 'MISSING', say: 'none', fix: FIX.posting } : on > start ? { key: 'posting', status: 'ATTENTION', say: 'late', v: { d: on, start }, fix: FIX.posting } : { key: 'posting', status: 'OK', say: 'ok', v: { d: on } });
    if (on) {
      const gaps = st.mappings.filter((m) => !m.account && !MADE_ON_USE[m.key] && !(FILLED_ON_USE.includes(m.key) && p.codes.has(DEFAULT_MAP[m.key]!.code)));
      out.push(gaps.length ? { key: 'kinds', status: 'MISSING', say: 'none', v: { n: gaps.length }, names: gaps.map((g) => g.label), fix: FIX.posting } : { key: 'kinds', status: 'OK', say: 'ok' });
      const waiting = Math.max(0, st.booksWaiting + st.settlementsWaiting - p.bookExceptions);      // those that failed are counted once, with the failed ones
      out.push(st.openExceptions || waiting ? { key: 'entries', status: 'ATTENTION', say: 'none', v: { n: st.openExceptions, w: waiting }, fix: FIX.posting } : { key: 'entries', status: 'OK', say: 'ok' });
      const to = p.lastDay && p.lastDay > on ? p.lastDay : on; const r = await this.posting.reconciliation(on, to);
      const v = { from: on, to, a: r.pmsEntries, b: r.postedEntries, c: r.currency, diff: r.difference.replace('-', '') };
      out.push(r.agrees ? { key: 'agree', status: 'OK', say: 'ok', v } : { key: 'agree', status: 'ATTENTION', say: 'none', v, fix: FIX.posting });
    }
    const bad = PAYROLL_ACCOUNTS.filter((a) => !p.payroll.some((h) => h.code === a.code && h.account_type === a.type && !h.is_group && h.active));
    out.push(bad.length ? { key: 'payroll', status: 'MISSING', say: 'none', names: bad.map((a) => `${a.code} ${a.name}`), fix: FIX.payAccounts } : { key: 'payroll', status: 'OK', say: 'ok' });
    out.push(p.vouchers ? { key: 'vouchers', status: 'ATTENTION', say: 'none', v: { n: p.vouchers, start }, fix: FIX.vouchers } : { key: 'vouchers', status: 'OK', say: 'ok', v: { start } });
    out.push(start.slice(8) === '01' && Number(start.slice(5, 7)) === p.fiscalMonth ? { key: 'year', status: 'OK', say: 'ok', v: { m: p.fiscalMonth } } : { key: 'year', status: 'LATER', say: 'other', v: { m: p.fiscalMonth } });
    if (p.startClosed) out.push({ key: 'startMonth', status: 'ATTENTION', say: 'closed', v: { m: start.slice(0, 7) }, fix: FIX.periods });
    out.push(p.openMonths ? { key: 'months', status: 'LATER', say: 'open', v: { n: p.openMonths, start }, fix: FIX.periods } : { key: 'months', status: 'OK', say: 'ok', v: { start } });
    return out;
  }

  private async ledger(trx: Trx, account: string, to: string, branch: string | null | undefined): Promise<bigint> {
    const b = branch === undefined ? sql`` : branch === null ? sql`AND property_id IS NULL` : sql`AND property_id = ${branch}::uuid`;
    return BigInt((await sql<{ s: string }>`SELECT coalesce(sum(debit_minor - credit_minor), 0)::text AS s FROM gl_entry WHERE account_id = ${account}::uuid AND posting_date <= ${to}::date ${b}`.execute(trx)).rows[0]!.s);
  }

  private async load(trx: Trx, start: string) {
    const s = await this.fin.settings(trx); const month = `${start.slice(0, 7)}-01`;
    const accts = await trx.selectFrom('gl_account').select(['id', 'code', 'account_type', 'is_group', 'active']).execute(); const usable = accts.filter((a) => !a.is_group && a.active);
    const maps = new Map((await trx.selectFrom('gl_posting_map').select(['key', 'account_id']).execute()).map((m) => [m.key, m.account_id])); const standard = (code: string) => usable.find((a) => a.code === code)?.id ?? null;
    const props = (await sql<{ id: string; name: string; currency: string; timezone: string; status: string; d: string; banks: number; staff: number }>`
      SELECT p.id, p.name, trim(p.currency) AS currency, p.timezone, p.status, p.business_date::text AS d,
        (SELECT count(*)::int FROM payment_account a WHERE a.tenant_id = p.tenant_id AND a.kind = 'BANK' AND a.status = 'ACTIVE' AND (a.property_id = p.id OR EXISTS (SELECT 1 FROM payment_account_branch b WHERE b.tenant_id = a.tenant_id AND b.payment_account_id = a.id AND b.property_id = p.id))) AS banks,
        (SELECT count(*)::int FROM payroll_employee e WHERE e.tenant_id = p.tenant_id AND e.property_id = p.id AND (e.left_on IS NULL OR e.left_on >= ${start}::date)) AS staff
      FROM property p WHERE p.status <> 'ARCHIVED' ORDER BY p.name`.execute(trx)).rows;
    const banks = (await sql<{ id: string; kind: string; owner_type: string; purpose: string | null; account_type: string | null; authorised: boolean; branches: boolean }>`
      SELECT a.id, a.kind, a.owner_type, a.purpose, a.account_type, a.authorised_at IS NOT NULL AS authorised, EXISTS (SELECT 1 FROM payment_account_branch b WHERE b.tenant_id = a.tenant_id AND b.payment_account_id = a.id) AS branches
      FROM payment_account a WHERE a.status = 'ACTIVE'`.execute(trx)).rows.map((b) => { const gl = maps.get(`PAYACC:${b.id}`) ?? null; return { ...b, gl, code: accts.find((a) => a.id === gl)?.code ?? null }; });
    const n = (await sql<{ vouchers: number; exc: number; open: number; closed: boolean }>`SELECT
      (SELECT count(*)::int FROM voucher WHERE status IN ('DRAFT', 'SUBMITTED') AND posting_date < ${start}::date) AS vouchers,
      (SELECT count(*)::int FROM finance_exception WHERE status = 'OPEN' AND (source_module LIKE 'BOOK\\_%' OR source_module LIKE 'CARD\\_SETTLEMENT%')) AS exc,
      (SELECT count(*)::int FROM (SELECT DISTINCT date_trunc('month', posting_date)::date AS m FROM gl_entry WHERE posting_date < ${month}::date) x WHERE NOT EXISTS (SELECT 1 FROM gl_period p WHERE p.month = x.m AND p.status = 'CLOSED')) AS open,
      EXISTS (SELECT 1 FROM gl_period WHERE month = ${month}::date AND status = 'CLOSED') AS closed`.execute(trx)).rows[0]!;
    const live = props.filter((p) => p.status === 'LIVE');
    return {
      base: s.base_currency.trim(), fiscalMonth: s.fiscal_year_start_month, chart: usable.length, codes: new Set(usable.map((a) => a.code)), payroll: accts, cashAcc: maps.get('CASH') ?? standard('1010'), pettyAcc: maps.get('PETTY') ?? standard('1040'),
      live, notLive: props.filter((p) => p.status !== 'LIVE'), lastDay: live.map((p) => p.d).sort().at(-1) ?? null, banks,
      petty: await trx.selectFrom('petty_fund').select(['property_id', sql<string>`opening_date::text`.as('d')]).execute(), cashAccounts: (await trx.selectFrom('cash_account').select(['id', 'gl_account_id']).where('status', '=', 'ACTIVE').execute()).map((a) => ({ id: a.id, gl: a.gl_account_id })),
      vouchers: n.vouchers, bookExceptions: n.exc, openMonths: n.open, startClosed: n.closed,
    };
  }
}

@Controller('v1/finance/setup-check')
export class SetupCheckController {
  constructor(@Inject(SetupCheckService) private readonly svc: SetupCheckService) {}
  @Get() @RequirePermission('finance.view', { anyScope: true }) check(@Query() q: unknown) { return this.svc.check(parse(Q, q).start); }
}
