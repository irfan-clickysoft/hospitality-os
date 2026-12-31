import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BookPostingService } from './book-posting.js';
import { BooksService } from './books.js';
import { holdHandover, place, placeJoin } from './cash-place.js';

const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-01');
const Fields = {
  name: z.string().trim().min(2).max(80), keeperName: z.string().trim().min(2).max(120), keeperTitle: z.string().trim().max(80).optional().transform((v) => v || null),
  /** The branches that hand their cash over here, and from which day on. */
  branches: z.array(z.object({ id: uuid, since: date }).strict()).max(50).refine((l) => new Set(l.map((b) => b.id)).size === l.length, 'Name each branch once'),
};
const CreateIn = z.object(Fields).strict();
const UpdateIn = z.object({ ...Fields, version: z.number().int().min(1) }).strict();
const CloseIn = z.object({ version: z.number().int().min(1) }).strict();
const EarlierQ = z.object({ branchId: uuid, since: date, accountId: uuid.optional() });

type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];
type BranchIn = z.infer<typeof CreateIn>['branches'][number];
/** What the screen is told of each branch set: the day it had before is for the audit log. */
const shown = (l: Array<{ was: string | null }>) => l.map(({ was: _was, ...b }) => b);

/**
 * Cash accounts: cash that a branch hands over to somebody other than head office, who keeps it and makes payments from it (Islamabad's cash,
 * kept there by one person). Each has a Cash Book of its own, beside head office's and the branches', and its own ledger account. The branch's
 * handovers go into it from the day named here; the ones recorded earlier, when every handover counted as head office's, are brought over.
 */
@Injectable()
export class CashAccountsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(BooksService) private readonly books: BooksService, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  /** The accounts with what each holds, and the branches with the cash they have handed to head office so far. */
  async list() {
    return this.tdb.tx(async (trx) => {
      const accts = await trx.selectFrom('cash_account as a').leftJoin('gl_account as g', (j) => j.onRef('g.id', '=', 'a.gl_account_id').onRef('g.tenant_id', '=', 'a.tenant_id'))
        .select(['a.id', 'a.name', 'a.keeper_name', 'a.keeper_title', 'a.currency', 'a.version', 'g.code', 'g.name as gl_name']).where('a.status', '=', 'ACTIVE').orderBy('a.name').execute();
      const links = await trx.selectFrom('cash_account_branch').select(['property_id', 'cash_account_id', sql<string>`since::text`.as('since')]).execute();
      const props = await trx.selectFrom('property').select(['id', 'name', 'currency', sql<string>`business_date::text`.as('bd')]).where('status', '!=', 'ARCHIVED').orderBy('name').execute();
      const first = (await sql<{ property_id: string; d: string }>`SELECT h.property_id::text AS property_id, min(h.business_date)::text AS d FROM cash_handover h ${placeJoin} WHERE NOT h.place_chosen AND ${place} IS NULL GROUP BY 1`.execute(trx)).rows;
      const items = [];
      for (const a of accts) items.push({ id: a.id, name: a.name, keeperName: a.keeper_name, keeperTitle: a.keeper_title, currency: a.currency.trim(), version: a.version, balance: fmt(await this.books.cashAccountBalance(trx, a.id), a.currency.trim()),
        ledger: a.code ? { code: a.code, name: a.gl_name } : null, branches: links.filter((l) => l.cash_account_id === a.id).map((l) => ({ id: l.property_id, name: props.find((p) => p.id === l.property_id)?.name ?? '', since: l.since })) });
      return { items, branches: props.map((p) => ({ id: p.id, name: p.name, currency: p.currency, businessDate: p.bd, accountId: links.find((l) => l.property_id === p.id)?.cash_account_id ?? null, firstHandover: first.find((f) => f.property_id === p.id)?.d ?? null })) };
    });
  }

  /** What choosing this date does to the branch's earlier handovers: how many come over from head office, and how many go back there. */
  async earlier(q: z.infer<typeof EarlierQ>) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select('currency').where('id', '=', q.branchId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such branch');
      const m = await this.moves(trx, q.branchId, p.currency, q.accountId ?? null, q.since);
      const sum = (l: typeof m) => ({ count: l.length, amount: fmt(l.reduce((s, x) => s + BigInt(x.amount), 0n), p.currency) });
      return { comes: sum(m.filter((x) => x.comes)), back: sum(m.filter((x) => !x.comes)) };
    });
  }
  /** Handovers recorded when their branch had no cash account: from the date on they belong to it; before the date, back to head office. One whose recorder chose the place stays there. */
  private async moves(trx: Trx, branchId: string, cur: string, accountId: string | null, since: string) {
    const rows = (await sql<{ id: string; d: string; at: string | null; n: number; amount: string }>`
      SELECT h.id::text AS id, h.business_date::text AS d, (${place})::text AS at, coalesce(mv.n, 0) AS n, h.amount_minor::text AS amount FROM cash_handover h ${placeJoin}
      WHERE h.property_id = ${branchId}::uuid AND NOT h.place_chosen AND h.currency = ${cur} ORDER BY h.created_at, h.id`.execute(trx)).rows;
    return rows.map((r) => ({ ...r, comes: r.d >= since && r.at === null, back: r.d < since && accountId !== null && r.at === accountId })).filter((r) => r.comes || r.back);
  }

  private async setBranches(trx: Trx, userId: string, a: { id: string; currency: string }, want: BranchIn[]) {
    const has = await trx.selectFrom('cash_account_branch').select(['property_id', sql<string>`since::text`.as('since')]).where('cash_account_id', '=', a.id).execute();
    const gone = has.filter((h) => !want.some((w) => w.id === h.property_id));
    const names = new Map(gone.length ? (await trx.selectFrom('property').select(['id', 'name']).where('id', 'in', gone.map((g) => g.property_id)).execute()).map((p) => [p.id, p.name]) : []);
    if (gone.length) await trx.deleteFrom('cash_account_branch').where('cash_account_id', '=', a.id).where('property_id', 'in', gone.map((g) => g.property_id)).execute();      // its next handover goes to head office; what was handed over here stays here
    const done: Array<{ branch: string; since: string; was: string | null; cameOver: number; wentBack: number }> = [];
    for (const w of [...want].sort((x, y) => (x.id < y.id ? -1 : 1))) {
      const p = (await sql<{ name: string; currency: string; bd: string }>`SELECT name, currency, business_date::text AS bd FROM property WHERE id = ${w.id}::uuid AND status <> 'ARCHIVED' FOR NO KEY UPDATE`.execute(trx)).rows[0];      // waits for a handover being recorded
      if (!p) throw err(400, 'BRANCH_UNKNOWN', 'That branch does not exist');
      if (p.currency.trim() !== a.currency.trim()) throw err(400, 'CASH_ACCOUNT_CURRENCY', `${p.name} takes cash in ${p.currency}, and this account is kept in ${a.currency}`);
      const other = await trx.selectFrom('cash_account_branch as b').innerJoin('cash_account as c', (j) => j.onRef('c.id', '=', 'b.cash_account_id').onRef('c.tenant_id', '=', 'b.tenant_id')).select(['c.id', 'c.name']).where('b.property_id', '=', w.id).executeTakeFirst();
      if (other && other.id !== a.id) throw err(409, 'BRANCH_HAS_CASH_ACCOUNT', `${p.name} already hands its cash over to ${other.name}. Take it off there first.`);
      const was = has.find((h) => h.property_id === w.id); if (was?.since === w.since) continue;
      if (w.since > p.bd) throw err(400, 'CASH_SINCE_FUTURE', `${p.name} is on ${p.bd}: choose that day or an earlier one`);
      await trx.insertInto('cash_account_branch').values({ tenant_id: currentTenant().tenantId, property_id: w.id, cash_account_id: a.id, since: w.since, set_by: userId })
        .onConflict((c) => c.columns(['tenant_id', 'property_id']).doUpdateSet({ since: w.since, set_by: userId, set_at: sql`now()` } as never)).execute();
      const mv = await this.moves(trx, w.id, p.currency, a.id, w.since);
      for (const m of mv) {
        await holdHandover(trx, m.id);                                // a posting of it at the same moment waits, then posts to the new place
        await trx.insertInto('cash_handover_move').values({ tenant_id: currentTenant().tenantId, handover_id: m.id, n: m.n + 1, cash_account_id: m.comes ? a.id : null, moved_by: userId }).execute();
        await this.posting.onHandoverMoved(trx, m.id);
      }
      done.push({ branch: p.name, since: w.since, was: was?.since ?? null, cameOver: mv.filter((m) => m.comes).length, wentBack: mv.filter((m) => m.back).length });
    }
    return { branches: done, takenOff: gone.length, removed: gone.map((g) => ({ branch: names.get(g.property_id) ?? g.property_id, since: g.since })) };
  }

  async create(userId: string, i: z.infer<typeof CreateIn>) {
    return this.tdb.tx(async (trx) => {
      const first = i.branches[0] ? await trx.selectFrom('property').select('currency').where('id', '=', i.branches[0].id).executeTakeFirst() : undefined;
      const currency = first?.currency ?? (await this.books.hoCurrency(trx));
      await this.free(trx, i.name);
      const a = await trx.insertInto('cash_account').values({ tenant_id: currentTenant().tenantId, name: i.name, keeper_name: i.keeperName, keeper_title: i.keeperTitle, currency, created_by: userId }).returning(['id', 'currency']).executeTakeFirstOrThrow();
      await this.posting.cashLedger(trx, a.id, userId);               // its own ledger account, once there is a chart of accounts
      const { removed: _none, ...done } = await this.setBranches(trx, userId, a, i.branches);
      await this.audit.record(trx, { action: 'cash_account.create', resourceType: 'cash_account', resourceId: a.id, after: { name: i.name, keeper: i.keeperName, ...done } });
      return { id: a.id, branches: shown(done.branches), takenOff: done.takenOff };
    });
  }
  async update(userId: string, id: string, i: z.infer<typeof UpdateIn>) {
    return this.tdb.tx(async (trx) => {
      // a handover holds its branch and then reads the account: the branches it hands over from, before and after, are taken first, and the account after them
      await this.branchesFirst(trx, [...i.branches.map((b) => b.id), ...(await trx.selectFrom('cash_account_branch').select('property_id').where('cash_account_id', '=', id).execute()).map((b) => b.property_id)]);
      const was = await this.locked(trx, id, i.version); await this.free(trx, i.name, id);
      await trx.updateTable('cash_account').set({ name: i.name, keeper_name: i.keeperName, keeper_title: i.keeperTitle, version: sql`version + 1` } as never).where('id', '=', id).execute();
      if (was.gl_account_id && was.name !== i.name) await trx.updateTable('gl_account').set({ name: this.posting.cashLedgerName(i.name) } as never).where('id', '=', was.gl_account_id).where('name', '=', this.posting.cashLedgerName(was.name)).execute();      // unless finance gave it a name of its own
      const { removed, ...done } = await this.setBranches(trx, userId, was, i.branches);
      await this.audit.record(trx, { action: 'cash_account.update', resourceType: 'cash_account', resourceId: id, before: { name: was.name, keeper: was.keeper_name }, after: { name: i.name, keeper: i.keeperName, ...done, ...(removed.length ? { removed } : {}) } });
      return { id, branches: shown(done.branches), takenOff: done.takenOff };
    });
  }
  /** Closed once it is empty; its book stays to be read. The branches' next handovers go to head office. */
  async close(id: string, i: z.infer<typeof CloseIn>) {
    return this.tdb.tx(async (trx) => {
      const was = await this.locked(trx, id, i.version); const left = await this.books.cashAccountBalance(trx, id);
      if (left !== 0n) throw err(409, 'CASH_ACCOUNT_NOT_EMPTY', `${was.name} still holds ${was.currency} ${fmt(left, was.currency).amount}. Move the money out first: to head office, a bank account or another cash book.`);
      await trx.deleteFrom('cash_account_branch').where('cash_account_id', '=', id).execute();
      await trx.updateTable('cash_account').set({ status: 'CLOSED', version: sql`version + 1` } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'cash_account.close', resourceType: 'cash_account', resourceId: id, before: { name: was.name } });
      return { closed: true };
    });
  }
  private async branchesFirst(trx: Trx, ids: string[]) {
    const all = [...new Set(ids)]; if (all.length) await sql`SELECT 1 FROM property WHERE id = ANY(${all}::uuid[]) ORDER BY id FOR NO KEY UPDATE`.execute(trx);
  }
  private async locked(trx: Trx, id: string, version: number) {
    const a = await trx.selectFrom('cash_account').selectAll().where('id', '=', id).forUpdate().executeTakeFirst(); if (!a) throw err(404, 'NOT_FOUND', 'No such cash account');
    if (a.status !== 'ACTIVE') throw err(409, 'ACCOUNT_CLOSED', 'That cash account is closed');
    if (a.version !== version) throw err(412, 'VERSION_CONFLICT', 'Someone else changed this cash account. Reload and try again.');
    return a;
  }
  private async free(trx: Trx, name: string, except?: string) {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`cash_account:${currentTenant().tenantId}`}))`.execute(trx);
    let q = trx.selectFrom('cash_account').select('id').where('status', '=', 'ACTIVE').where(sql<string>`lower(btrim(name))`, '=', name.toLowerCase()); if (except) q = q.where('id', '!=', except);
    if (await q.executeTakeFirst()) throw err(409, 'DUPLICATE', `A cash account called “${name}” already exists`);
  }
}

@Controller('v1/cash-accounts')
export class CashAccountsController {
  constructor(@Inject(CashAccountsService) private readonly svc: CashAccountsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('finance.view') list() { return this.svc.list(); }
  @Get('earlier') @RequirePermission('finance.view') earlier(@Query() q: unknown) { return this.svc.earlier(parse(EarlierQ, q)); }
  @Post() @RequirePermission('finance.setup') create(@Body() b: unknown) { return this.svc.create(this.me(), parse(CreateIn, b)); }
  @Put(':id') @RequirePermission('finance.setup') update(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.update(this.me(), id, parse(UpdateIn, b)); }
  @Post(':id/close') @HttpCode(200) @RequirePermission('finance.setup') close(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.close(id, parse(CloseIn, b)); }
}
