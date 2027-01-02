import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, PaymentMethod } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { renderCommissionStatementHtml, type CommissionStatement } from '../invoices/commission-statement.js';
import { toCsv } from '../reports/csv.js';
import { SourceCode, checkSource, listSources, sourceNames, sourceParents } from '../reservations/sources.js';
import { agentView } from '../reservations/agents.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { PaymentAccountsService } from '../payment-accounts/payment-accounts.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { PmsPostingService } from './pms-posting.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-11-20');
const amount = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'Use an amount like 15000');
const Rate = z.object({ pct: z.number().min(0).max(100), effectiveFrom: date.optional(), settlement: z.enum(['WE_PAY', 'THEY_DEDUCT']), base: z.enum(['ROOM', 'ROOM_EXTRAS']).default('ROOM'), onFees: z.boolean().default(false) }).strict();
const ListQ = z.object({ status: z.enum(['ACCRUED', 'SETTLED', 'CANCELLED']).optional(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), source: SourceCode.optional(), agentId: z.string().uuid().optional() });
const StatementQ = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11'), source: SourceCode.optional(), agentId: z.string().uuid().optional() });
const Adjust = z.object({ amount, reason: z.string().trim().min(3).max(300) }).strict();
const Settle = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), how: z.enum(['PAID', 'DEDUCTED']), actual: amount.optional(), method: z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']).optional(), paymentAccountId: z.string().uuid().nullish(), reference: z.string().trim().min(2).max(80), date: date.optional() }).strict();
/** How a commission was worked out, in words: 10%, or 1,500.00 per booking. */
const rateText = (kind: string, pct: string, rate: string | null, cur: string) => (kind === 'PERCENT' || rate === null ? `${Number(pct)}%` : `${Money.ofMinor(BigInt(rate), cur as never).toDecimalString()} per ${kind === 'PER_BOOKING' ? 'booking' : 'night'}`);
type Rule = { pct: number; settlement: 'WE_PAY' | 'THEY_DEDUCT'; base: 'ROOM' | 'ROOM_EXTRAS'; onFees: boolean };
type Kind = 'PERCENT' | 'PER_BOOKING' | 'PER_NIGHT';
type Found = Rule & { kind: Kind; from: 'SOURCE' | 'AGENT' | 'RATE_PLAN' };
/** The agent's terms as the booking keeps them (0146, 0166): none when the booking has no agent. */
type Terms = { agent: string | null; kind: Kind | null; apct: string | null; abase: Rule['base'] | null; asettle: Rule['settlement'] | null; afees: boolean | null };
type Plan = { commissionable: boolean; commission_pct: string | null };
type RateRow = { source: string; effective_from: string | Date; pct: string; settlement: Rule['settlement']; base: Rule['base']; on_fees: boolean };
const pctOf = (base: bigint, pct: number) => (base * BigInt(Math.round(pct * 100)) + 5000n) / 10000n;     // rounded to the nearest minor unit

/** Commission to online travel agents and agents: the rate in force for a stay (rates change over time), an accrual when the stay is complete, and the settlement — paid against their invoice, or kept by them out of what they pay us. */
@Injectable()
export class CommissionAccrualService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(PmsPostingService) private readonly pms: PmsPostingService, @Inject(PaymentAccountsService) private readonly accounts: PaymentAccountsService) {}

  private async businessDate(trx: Trx, propertyId: string) { const p = await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such property'); return String(p.business_date).slice(0, 10); }

  async rates(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('commission_rate').selectAll().where('property_id', '=', propertyId).orderBy('source').orderBy('effective_from', 'desc').execute();
      const bd = await this.businessDate(trx, propertyId);
      return { items: (await listSources(trx)).map(({ code: s, reportsAs, builtIn }) => { const mine = rows.filter((r) => r.source === s); const now = mine.find((r) => String(r.effective_from).slice(0, 10) <= bd) ?? null;
        return { source: s, ...(!builtIn && !mine.length && rows.some((r) => r.source === reportsAs) ? { follows: reportsAs } : {}), current: now ? { pct: Number(now.pct), settlement: now.settlement, base: now.base, onFees: now.on_fees, from: String(now.effective_from).slice(0, 10) } : null, history: mine.map((r) => ({ from: String(r.effective_from).slice(0, 10), pct: Number(r.pct), settlement: r.settlement, base: r.base })) }; }) };
    });
  }
  async setRate(propertyId: string, source: string, userId: string, i: z.infer<typeof Rate>) {
    return this.tdb.tx(async (trx) => {
      await checkSource(trx, source);
      const bd = await this.businessDate(trx, propertyId); const from = i.effectiveFrom ?? bd;
      const v = { pct: String(i.pct), settlement: i.settlement, base: i.base, on_fees: i.onFees, created_by: userId };
      await trx.insertInto('commission_rate').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, source, effective_from: from, ...v } as never).onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'source', 'effective_from']).doUpdateSet(v as never)).execute();
      // the sales and budget reports use one current percentage: keep it the rate in force today
      const cur = await trx.selectFrom('commission_rate').select('pct').where('property_id', '=', propertyId).where('source', '=', source).where('effective_from', '<=', bd).orderBy('effective_from', 'desc').executeTakeFirst();
      if (cur) await sql`INSERT INTO source_commission (tenant_id, property_id, source, pct, updated_by) VALUES (${currentTenant().tenantId}, ${propertyId}, ${source}, ${cur.pct}, ${userId}) ON CONFLICT (tenant_id, property_id, source) DO UPDATE SET pct = EXCLUDED.pct, updated_by = EXCLUDED.updated_by, updated_at = now()`.execute(trx);
      await this.audit.record(trx, { action: 'commission.rate', resourceType: 'commission_rate', resourceId: `${propertyId}:${source}`, propertyId, after: { source, from, ...i } });
      return { source, from, saved: true };
    });
  }
  /** The rate for a stay is the one in force on its arrival date; before the first rate was set, the first rate applies. A source with no rate earns no commission. */
  private ruleFor(rows: RateRow[], arrival: string): Rule | null {
    if (!rows.length) return null; const sorted = [...rows].sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)));
    const r = [...sorted].reverse().find((x) => String(x.effective_from).slice(0, 10) <= arrival) ?? sorted[0]!; return { pct: Number(r.pct), settlement: r.settlement, base: r.base, onFees: r.on_fees };
  }
  /** Where a booking's commission comes from (D5): a rate plan that earns none stops it; the booking's agent, on the terms the booking keeps, comes first,
   *  then the booking source's rate (or that of the source it counts as); a rate plan with its own percentage puts that in place of a percentage from either (an agent paid a fixed amount keeps it). */
  private pick(o: { source: string; arrival: string; terms: Terms; plan: Plan | null }, rateRows: RateRow[], parents: Map<string, string>): Found | null {
    if (o.plan && !o.plan.commissionable) return null;
    const t = o.terms; let r: Found | null = null;
    if (t.agent) r = { pct: Number(t.apct ?? 0), settlement: t.asettle ?? 'WE_PAY', base: t.abase ?? 'ROOM', onFees: !!t.afees, kind: t.kind ?? 'PERCENT', from: 'AGENT' };
    else { const rowsOf = (src: string | undefined) => rateRows.filter((x) => x.source === src); const own = rowsOf(o.source); const s = this.ruleFor(own.length ? own : rowsOf(parents.get(o.source)), o.arrival);       // a source the business added, with no rate of its own, follows the one it counts as
      if (s) r = { ...s, kind: 'PERCENT', from: 'SOURCE' }; }
    if (r && r.kind === 'PERCENT' && o.plan?.commission_pct != null) r = { ...r, pct: Number(o.plan.commission_pct), from: 'RATE_PLAN' };
    return r;
  }

  /** Records the commission on every completed stay that does not have one yet, and on cancellation and no-show fees where the agent's terms or the source's rate
   *  say so (each fee added later earns its own). A fee's commission not yet settled is called off when the fee is taken back (waived, or the booking reinstated).
   *  Safe to run again: each stay is accrued once, and runs for one branch wait for each other. Stays that ended before ledger posting began are left alone. */
  async accrueDue(propertyId: string, upTo?: string): Promise<{ accrued: number; total: string; cancelled?: number }> {
    return this.tdb.tx(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`commission:${propertyId}`}))`.execute(trx);
      const bd = await this.businessDate(trx, propertyId); const cap = upTo ?? bd; const from = await this.pms.enabledFrom(trx);
      if (!from) return { accrued: 0, total: '0.00' };
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rateRows = (await trx.selectFrom('commission_rate').selectAll().where('property_id', '=', propertyId).execute()) as unknown as RateRow[];
      const parents = await sourceParents(trx);
      const plans = new Map((await trx.selectFrom('rate_plan').select(['id', 'commissionable', 'commission_pct']).where('property_id', '=', propertyId).execute()).map((x) => [x.id, x as Plan]));
      const lines = await sql<Terms & { line: string; res: string; source: string; plan: string; arrival: string; checkout: string; room: string; total: string; conf: string; fixed: string | null; nights: number }>`
        SELECT ra.agent_id AS agent, ra.kind, ra.pct::text AS apct, ra.amount_minor::text AS fixed, ra.base AS abase, ra.settlement AS asettle, ra.on_fees AS afees,
          (SELECT count(*) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id)::int AS nights, l.id AS line, l.reservation_id AS res, r.source, l.rate_plan_id AS plan, l.arrival::text AS arrival, l.checked_out_business_date::text AS checkout, r.confirmation_no AS conf,
          coalesce((SELECT sum(n.room_minor - CASE WHEN n.room_minor + n.extras_minor > 0 THEN round(n.discount_minor::numeric * n.room_minor / (n.room_minor + n.extras_minor)) ELSE 0 END) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id), 0)::text AS room,
          coalesce((SELECT sum(n.total_minor) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id), 0)::text AS total
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id LEFT JOIN reservation_agent ra ON ra.tenant_id = r.tenant_id AND ra.reservation_id = r.id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND l.status = 'CHECKED_OUT' AND l.checked_out_business_date <= ${cap}::date AND l.checked_out_business_date >= ${from}::date
          AND NOT EXISTS (SELECT 1 FROM commission_accrual a WHERE a.tenant_id = l.tenant_id AND a.reservation_room_id = l.id)
          AND NOT (ra.kind IS NOT DISTINCT FROM 'PER_BOOKING' AND EXISTS (SELECT 1 FROM commission_accrual a WHERE a.tenant_id = l.tenant_id AND a.reservation_id = l.reservation_id AND a.earned_on = 'STAY'))
        ORDER BY l.checked_out_business_date, l.id`.execute(trx);
      // fees: what the booking was charged (before tax, as it stands, never waived) less the fee already earning commission
      const fees = await sql<Terms & { res: string; source: string; conf: string; fee: string; done: string; arrival: string; plans: string[] | null }>`
        SELECT r.id AS res, r.source, ra.agent_id AS agent, ra.kind, ra.pct::text AS apct, ra.base AS abase, ra.settlement AS asettle, ra.on_fees AS afees, r.confirmation_no AS conf, r.penalty_minor::text AS fee,
          coalesce((SELECT sum(a.base_minor) FROM commission_accrual a WHERE a.tenant_id = r.tenant_id AND a.reservation_id = r.id AND a.earned_on = 'FEE' AND a.status <> 'CANCELLED'), 0)::text AS done,
          (SELECT min(l.arrival) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id)::text AS arrival,
          (SELECT array_agg(DISTINCT l.rate_plan_id::text) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status IN ('CANCELLED','NO_SHOW')) AS plans
        FROM reservation r LEFT JOIN reservation_agent ra ON ra.tenant_id = r.tenant_id AND ra.reservation_id = r.id
          -- when the fee was charged: the booking's cancel time, or, for rooms of a party cancelled or not come while the booking stays (D-09), the last of those
          CROSS JOIN LATERAL (SELECT coalesce(r.cancelled_at, (SELECT max(h.occurred_at) FROM reservation_history h WHERE h.tenant_id = r.tenant_id AND h.reservation_id = r.id AND h.reservation_room_id IS NOT NULL AND h.to_status IN ('CANCELLED','NO_SHOW'))) AS at) g
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND r.penalty_minor > 0 AND NOT r.penalty_waived AND g.at >= ${from}::date
          AND r.penalty_minor > coalesce((SELECT sum(a.base_minor) FROM commission_accrual a WHERE a.tenant_id = r.tenant_id AND a.reservation_id = r.id AND a.earned_on = 'FEE' AND a.status <> 'CANCELLED'), 0)
        ORDER BY g.at, r.id`.execute(trx);
      let n = 0, sum = 0n; const paidOnce = new Set<string>();          // bookings whose per-booking amount is in: their other rooms add nothing
      const accrue = async (o: { res: string; line: string | null; on: 'STAY' | 'FEE'; source: string; agent: string | null; rule: Found; base: bigint; amt: bigint; fixed: string | null; arrival: string; checkout: string; conf: string }) => {
        const a = await trx.insertInto('commission_accrual').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: o.res, reservation_room_id: o.line, source: o.source, settlement: o.rule.settlement, base_minor: o.base.toString(), pct: String(o.rule.pct),
          amount_minor: o.amt.toString(), arrival: o.arrival, checkout_date: o.checkout, accrued_on: bd, agent_id: o.agent, kind: o.rule.kind, rate_minor: o.rule.kind === 'PERCENT' ? null : o.fixed, earned_on: o.on, rule_from: o.rule.from } as never).returning('id').executeTakeFirstOrThrow();
        await this.pms.onCommissionAccrual(trx, { propertyId, eventId: a.id, amount: o.amt, date: o.checkout, description: `Commission ${rateText(o.rule.kind, String(o.rule.pct), o.fixed, cur)} on ${o.on === 'FEE' ? 'the fee of ' : ''}${o.conf}`, reference: o.conf }); n++; sum += o.amt;
      };
      for (const l of lines.rows) {
        const rule = this.pick({ source: l.source, arrival: l.arrival, terms: l, plan: plans.get(l.plan) ?? null }, rateRows, parents); if (!rule) continue;
        const base = BigInt(rule.base === 'ROOM' ? l.room : l.total);
        if (rule.kind === 'PER_BOOKING') { if (paidOnce.has(l.res)) continue; paidOnce.add(l.res); }
        const amt = rule.kind === 'PERCENT' ? pctOf(base, rule.pct) : BigInt(l.fixed!) * (rule.kind === 'PER_NIGHT' ? BigInt(l.nights) : 1n);
        if (amt <= 0n) continue;
        await accrue({ res: l.res, line: l.line, on: 'STAY', source: l.source, agent: l.agent, rule, base, amt, fixed: l.fixed, arrival: l.arrival, checkout: l.checkout, conf: l.conf });
      }
      for (const f of fees.rows) {
        // the rate plan of the rooms that were cancelled or did not come: none of them earning commission stops it; one plan of their own with a percentage gives it
        const ps = (f.plans ?? []).map((id) => plans.get(id)).filter((x): x is Plan => !!x); const live = ps.filter((x) => x.commissionable);
        const plan: Plan | null = ps.length && !live.length ? { commissionable: false, commission_pct: null } : live.length && live.every((x) => x.commission_pct !== null && x.commission_pct === live[0]!.commission_pct) ? live[0]! : null;
        const rule = this.pick({ source: f.source, arrival: f.arrival, terms: f, plan }, rateRows, parents); if (!rule || rule.kind !== 'PERCENT' || !rule.onFees) continue;     // a fixed amount is for a stay, never for a fee
        const base = BigInt(f.fee) - BigInt(f.done); const amt = pctOf(base, rule.pct); if (amt <= 0n) continue;
        await accrue({ res: f.res, line: null, on: 'FEE', source: f.source, agent: f.agent, rule, base, amt, fixed: null, arrival: f.arrival, checkout: bd, conf: f.conf });
      }
      // a fee taken back: its commission, if not yet settled, is called off and taken out of the ledger again
      const gone = await sql<{ id: string; amount: string; conf: string }>`SELECT a.id, a.amount_minor::text AS amount, r.confirmation_no AS conf FROM commission_accrual a JOIN reservation r ON r.tenant_id = a.tenant_id AND r.id = a.reservation_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND a.earned_on = 'FEE' AND a.status = 'ACCRUED' AND (r.penalty_minor = 0 OR r.penalty_waived) FOR UPDATE OF a`.execute(trx);
      for (const g of gone.rows) {
        await trx.updateTable('commission_accrual').set({ status: 'CANCELLED', cancelled_reason: 'The fee was taken off the bill' } as never).where('id', '=', g.id).execute();
        await this.pms.onCommissionAccrual(trx, { propertyId, eventId: randomUUID(), amount: -BigInt(g.amount), date: bd, description: `Commission called off: the fee of ${g.conf} was taken back`, reference: g.conf });
      }
      if (n || gone.rows.length) await this.audit.record(trx, { action: 'commission.accrue', resourceType: 'commission_accrual', resourceId: propertyId, propertyId, after: { stays: n, total: sum.toString(), ...(gone.rows.length ? { cancelled: gone.rows.map((g) => g.id) } : {}) } });
      return { accrued: n, total: Money.ofMinor(sum, cur).toDecimalString(), ...(gone.rows.length ? { cancelled: gone.rows.length } : {}) };
    });
  }

  async list(propertyId: string, q: z.infer<typeof ListQ>) {
    return this.tdb.tx(async (trx) => {
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await sql<{ id: string; conf: string; guest: string; source: string; settlement: string; base: string; pct: string; amount: string; arrival: string; checkout: string; status: string; reason: string | null; agent_id: string | null; agent: string | null; kind: string; rate: string | null; earned_on: string; rule_from: string; cancelled: string | null }>`
        SELECT a.agent_id, ag.name AS agent, a.kind, a.rate_minor::text AS rate, a.earned_on, a.rule_from, a.cancelled_reason AS cancelled, a.id, r.confirmation_no AS conf, g.full_name AS guest, a.source, a.settlement, a.base_minor::text AS base, a.pct::text AS pct, a.amount_minor::text AS amount, a.arrival::text AS arrival, a.checkout_date::text AS checkout, a.status, a.adjusted_reason AS reason
        FROM commission_accrual a JOIN reservation r ON r.tenant_id = a.tenant_id AND r.id = a.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN booking_agent ag ON ag.tenant_id = a.tenant_id AND ag.id = a.agent_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} ${q.agentId ? sql`AND a.agent_id = ${q.agentId}` : sql``}
          ${q.status ? sql`AND a.status = ${q.status}` : sql``} ${q.source ? sql`AND a.source = ${q.source}` : sql``} ${q.month ? sql`AND to_char(a.checkout_date, 'YYYY-MM') = ${q.month}` : sql``}
        ORDER BY a.checkout_date DESC, r.confirmation_no LIMIT 1000`.execute(trx);
      const items = rows.rows.map((r) => ({ id: r.id, confirmationNo: r.conf, guest: r.guest, source: r.source, settlement: r.settlement, base: Money.ofMinor(BigInt(r.base), cur).toDecimalString(), pct: Number(r.pct), amount: Money.ofMinor(BigInt(r.amount), cur).toDecimalString(), arrival: r.arrival, checkout: r.checkout, status: r.status, reason: r.reason,
        agent: r.agent_id ? { id: r.agent_id, name: r.agent! } : null, kind: r.kind, rate: r.rate === null ? null : Money.ofMinor(BigInt(r.rate), cur).toDecimalString(),
        earnedOn: r.earned_on, ruleFrom: r.rule_from, cancelledReason: r.cancelled }));
      const tot = (pred: (x: (typeof rows.rows)[number]) => boolean) => Money.ofMinor(rows.rows.filter(pred).reduce((s, x) => s + BigInt(x.amount), 0n), cur).toDecimalString();
      const bySource = (await listSources(trx)).map(({ code: s }) => ({ source: s, owed: tot((x) => x.source === s && x.status === 'ACCRUED'), settled: tot((x) => x.source === s && x.status === 'SETTLED') })).filter((x) => x.owed !== '0.00' || x.settled !== '0.00');
      const agentIds = [...new Set(rows.rows.map((x) => x.agent_id).filter((x): x is string => !!x))];
      const byAgent = agentIds.map((id) => ({ agent: { id, name: rows.rows.find((x) => x.agent_id === id)!.agent ?? '' }, owed: tot((x) => x.agent_id === id && x.status === 'ACCRUED'), settled: tot((x) => x.agent_id === id && x.status === 'SETTLED') })).sort((a, b) => a.agent.name.localeCompare(b.agent.name));
      return { items, totalOwed: tot((x) => x.status === 'ACCRUED'), totalSettled: tot((x) => x.status === 'SETTLED'), bySource, byAgent };
    });
  }
  /** Every agent with their terms, and what they have brought and earned at this branch. */
  async agents(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such property');
      const rows = await trx.selectFrom('booking_agent').selectAll().orderBy('active', 'desc').orderBy('name').execute();
      const t = currentTenant().tenantId;
      const sums = await sql<{ agent: string; owed: string; settled: string }>`SELECT agent_id AS agent, coalesce(sum(amount_minor) FILTER (WHERE status = 'ACCRUED'), 0)::text AS owed, coalesce(sum(amount_minor) FILTER (WHERE status = 'SETTLED'), 0)::text AS settled
        FROM commission_accrual WHERE tenant_id = ${t} AND property_id = ${propertyId} AND agent_id IS NOT NULL GROUP BY 1`.execute(trx);
      const booked = await sql<{ agent: string; n: number }>`SELECT ra.agent_id AS agent, count(*)::int AS n FROM reservation_agent ra JOIN reservation r ON r.tenant_id = ra.tenant_id AND r.id = ra.reservation_id
        WHERE ra.tenant_id = ${t} AND ra.property_id = ${propertyId} AND r.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT') GROUP BY 1`.execute(trx);
      const M = (v: string | undefined) => Money.ofMinor(BigInt(v ?? '0'), p.currency).toDecimalString();
      return { items: rows.map((r) => { const s = sums.rows.find((x) => x.agent === r.id); return { ...agentView(r), bookings: booked.rows.find((x) => x.agent === r.id)?.n ?? 0, owed: M(s?.owed), settled: M(s?.settled) }; }) };
    });
  }
  /** One month of commission, by source (and each agent apart): every stay with its rate and amount, what has been settled and what is still open, and the settlements (an invoice paid, or what they kept) to set beside the OTA's own invoice. */
  async statement(propertyId: string, q: z.infer<typeof StatementQ>): Promise<CommissionStatement> {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['name', 'currency', 'legal_entity_id', 'business_date']).where('id', '=', propertyId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such property');
      const le = await trx.selectFrom('legal_entity').select('name').where('id', '=', p.legal_entity_id).executeTakeFirstOrThrow(); const cur = p.currency;
      const rows = await sql<{ source: string; conf: string; guest: string; arrival: string; checkout: string; base: string; pct: string; amount: string; status: string; sid: string | null; settled_on: string | null; reference: string | null; agent_id: string | null; agent: string | null; iata: string | null; kind: string; rate: string | null; earned_on: 'STAY' | 'FEE' }>`
        SELECT a.agent_id, ag.name AS agent, ag.iata_code AS iata, a.kind, a.rate_minor::text AS rate, a.earned_on, a.source, r.confirmation_no AS conf, g.full_name AS guest, a.arrival::text AS arrival, a.checkout_date::text AS checkout, a.base_minor::text AS base, a.pct::text AS pct, a.amount_minor::text AS amount, a.status,
          a.settlement_id::text AS sid, s.settled_on::text AS settled_on, s.reference
        FROM commission_accrual a JOIN reservation r ON r.tenant_id = a.tenant_id AND r.id = a.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN commission_settlement s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id LEFT JOIN booking_agent ag ON ag.tenant_id = a.tenant_id AND ag.id = a.agent_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND a.status <> 'CANCELLED' AND to_char(a.checkout_date, 'YYYY-MM') = ${q.month} ${q.source ? sql`AND a.source = ${q.source}` : sql``} ${q.agentId ? sql`AND a.agent_id = ${q.agentId}` : sql``} ORDER BY ag.name NULLS FIRST, a.source, a.checkout_date, r.confirmation_no`.execute(trx);
      const sids = [...new Set(rows.rows.map((r) => r.sid).filter((x): x is string => !!x))];
      const sets = sids.length ? await sql<{ id: string; reference: string; how: string; settled_on: string; accrued: string; actual: string }>`SELECT id::text, reference, how, settled_on::text, accrued_minor::text AS accrued, actual_minor::text AS actual FROM commission_settlement WHERE tenant_id = ${currentTenant().tenantId} AND id = ANY(${sids}::uuid[]) ORDER BY settled_on, reference`.execute(trx) : { rows: [] };
      const M = (n: bigint) => Money.ofMinor(n, cur).toDecimalString(); const names = await sourceNames(trx); const LABEL: Record<string, string> = { ...Object.fromEntries(names), TRAVEL_AGENT: 'Travel agents', CRS: 'Reservations office' };
      const keyOf = (r: (typeof rows.rows)[number]) => r.agent_id ?? r.source;                 // an agent has a section of their own, whatever the source of the bookings
      const sections = [...new Set(rows.rows.map(keyOf))].map((key) => {
        const mine = rows.rows.filter((r) => keyOf(r) === key); const src = mine[0]!.source, agent = mine[0]!.agent_id ? { id: mine[0]!.agent_id, name: mine[0]!.agent ?? '', iataCode: mine[0]!.iata } : null; const sum = (f: (r: (typeof mine)[number]) => boolean, k: 'amount' | 'base') => mine.filter(f).reduce((a, r) => a + BigInt(r[k]), 0n);
        const mySets = sets.rows.filter((x) => mine.some((r) => r.sid === x.id));
        return { source: src, agent, label: agent ? `Agent: ${agent.name}${agent.iataCode ? ` (IATA ${agent.iataCode})` : ''}` : LABEL[src] ?? src, stays: mine.length, base: M(sum(() => true, 'base')), commission: M(sum(() => true, 'amount')), settled: M(sum((r) => r.status === 'SETTLED', 'amount')), owed: M(sum((r) => r.status !== 'SETTLED', 'amount')),
          rows: mine.map((r) => ({ earnedOn: r.earned_on, confirmationNo: r.conf, guest: r.guest, arrival: r.arrival, checkout: r.checkout, base: M(BigInt(r.base)), pct: Number(r.pct), rate: rateText(r.kind, r.pct, r.rate, cur), amount: M(BigInt(r.amount)), status: r.status, settledOn: r.settled_on, reference: r.reference })),
          settlements: mySets.map((x) => ({ reference: x.reference, how: x.how, settledOn: x.settled_on, accrued: M(BigInt(x.accrued)), paid: M(BigInt(x.actual)), difference: M(BigInt(x.actual) - BigInt(x.accrued)) })) };
      });
      const all = (k: 'amount') => rows.rows.reduce((a, r) => a + BigInt(r[k]), 0n); const settledAll = rows.rows.filter((r) => r.status === 'SETTLED').reduce((a, r) => a + BigInt(r.amount), 0n);
      return { issuer: { name: le.name, property: p.name }, currency: cur, month: q.month, generated: String(p.business_date).slice(0, 10), sections, total: { stays: rows.rows.length, commission: M(all('amount')), settled: M(settledAll), owed: M(all('amount') - settledAll) } };
    });
  }
  async statementCsv(propertyId: string, q: z.infer<typeof StatementQ>) {
    const st = await this.statement(propertyId, q);
    const rows = st.sections.flatMap((s) => s.rows.map((r) => [s.label, r.confirmationNo, r.guest, r.arrival, r.checkout, r.base, r.rate.replace(/%$/, ''), r.amount, r.status === 'SETTLED' ? 'Settled' : 'Not yet settled', r.settledOn, r.reference, r.earnedOn === 'FEE' ? 'Cancellation or no-show fee' : 'Stay']));
    return toCsv(['Source', 'Booking', 'Guest', 'Arrival', 'Check-out', `Room charge before tax (${st.currency})`, 'Rate (% or fixed amount)', `Commission (${st.currency})`, 'Status', 'Settled on', 'Reference', 'For'], rows);
  }
  async adjust(propertyId: string, id: string, userId: string, i: z.infer<typeof Adjust>) { return this.tdb.tx((trx) => this.adjustIn(trx, propertyId, id, userId, i)); }
  async adjustIn(trx: Trx, propertyId: string, id: string, userId: string, i: z.infer<typeof Adjust>) {
    {
      const a = await trx.selectFrom('commission_accrual').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst(); if (!a) throw err(404, 'NOT_FOUND', 'No such commission entry');
      if (a.status === 'CANCELLED') throw err(409, 'COMMISSION_CANCELLED', 'This commission was called off: the fee it was on was taken back');
      if (a.status !== 'ACCRUED') throw err(409, 'COMMISSION_SETTLED', 'This commission is already settled');
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency; const next = Money.parse(i.amount, cur).minor; if (next <= 0n) throw err(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      const delta = next - BigInt(a.amount_minor); if (delta === 0n) return { amount: i.amount };
      await trx.updateTable('commission_accrual').set({ amount_minor: next.toString(), adjusted_reason: i.reason } as never).where('id', '=', id).execute();
      await this.pms.onCommissionAccrual(trx, { propertyId, eventId: randomUUID(), amount: delta, date: await this.businessDate(trx, propertyId), description: `Commission corrected: ${i.reason}`, reference: null });
      await this.audit.record(trx, { action: 'commission.adjust', resourceType: 'commission_accrual', resourceId: id, propertyId, before: { amount: a.amount_minor }, after: { amount: next.toString(), reason: i.reason } });
      return { amount: Money.ofMinor(next, cur).toDecimalString() };
    }
  }
  async settle(propertyId: string, userId: string, i: z.infer<typeof Settle>) { 
    return this.tdb.tx((trx) => this.settleIn(trx, propertyId, userId, i));
  }
  /** One settlement pays one agent (or one OTA), whichever way it is made: here, or by matching a statement (ota-statements.ts, D-103). */
  async settleIn(trx: Trx, propertyId: string, userId: string, i: z.infer<typeof Settle>) {
    {
      const bd = await this.businessDate(trx, propertyId); const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await trx.selectFrom('commission_accrual').selectAll().where('property_id', '=', propertyId).where('id', 'in', i.ids).forUpdate().execute();
      if (rows.length !== new Set(i.ids).size) throw err(404, 'NOT_FOUND', 'One of these commission entries was not found');
      if (new Set(rows.map((r) => r.agent_id ?? null)).size > 1) throw err(409, 'COMMISSION_MIXED_AGENTS', 'Pay each agent on their own: these stays are not all for the same agent');
      if (rows.some((r) => r.status === 'CANCELLED')) throw err(409, 'COMMISSION_CANCELLED', 'One of these was called off: the fee it was on was taken back');
      if (rows.some((r) => r.status !== 'ACCRUED')) throw err(409, 'COMMISSION_SETTLED', 'One of these is already settled');
      const want = i.how === 'PAID' ? 'WE_PAY' : 'THEY_DEDUCT'; if (rows.some((r) => r.settlement !== want)) throw err(409, 'COMMISSION_WRONG_KIND', i.how === 'PAID' ? 'Only commission that we pay can be marked paid; commission the OTA keeps is marked as deducted' : 'Only commission the OTA keeps out of its payment can be marked deducted');
      const accrued = rows.reduce((s, r) => s + BigInt(r.amount_minor), 0n);
      let actual = accrued, method: PaymentMethod | null = null, accountId: string | null = null;
      if (i.how === 'PAID') {
        if (!i.method) throw err(422, 'METHOD_REQUIRED', 'Say how it was paid'); method = i.method; actual = i.actual ? Money.parse(i.actual, cur).minor : accrued; if (actual < 0n) throw err(422, 'AMOUNT_INVALID', 'The amount cannot be negative');
        accountId = await this.accounts.resolve(trx, propertyId, i.method, i.paymentAccountId, cur);
      } else if (i.actual && Money.parse(i.actual, cur).minor !== accrued) throw err(422, 'COMMISSION_DEDUCTED_EXACT', 'A commission the OTA keeps is cleared at the amount accrued; correct an entry first if their figure differs');
      const date_ = i.date ?? bd;
      const s = await trx.insertInto('commission_settlement').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, how: i.how, accrued_minor: accrued.toString(), actual_minor: actual.toString(), method, payment_account_id: accountId, reference: i.reference, settled_on: date_, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('commission_accrual').set({ status: 'SETTLED', settlement_id: s.id } as never).where('id', 'in', i.ids).execute();
      await this.pms.onCommissionSettlement(trx, { propertyId, eventId: s.id, how: i.how, accrued, actual, date: date_, method, paymentAccountId: accountId, reference: i.reference, description: i.how === 'PAID' ? `Commission paid (${i.reference})` : `Commission kept by the OTA (${i.reference})` });
      await this.audit.record(trx, { action: 'commission.settle', resourceType: 'commission_settlement', resourceId: s.id, propertyId, after: { how: i.how, stays: rows.length, accrued: accrued.toString(), actual: actual.toString() } });
      return { id: s.id, stays: rows.length, accrued: Money.ofMinor(accrued, cur).toDecimalString(), paid: Money.ofMinor(actual, cur).toDecimalString(), difference: Money.ofMinor(actual - accrued, cur).toDecimalString() };
    }
  }
}
@Controller('v1/properties/:propertyId/commission')
export class CommissionAccrualController {
  constructor(@Inject(CommissionAccrualService) private readonly svc: CommissionAccrualService) {}
  @Get('rates') @RequirePermission('finance.view', P) rates(@Param('propertyId', uuid()) pid: string) { return this.svc.rates(pid); }
  @Put('rates/:source') @RequirePermission('rate.manage', P) setRate(@Param('propertyId', uuid()) pid: string, @Param('source') source: string, @Body() b: unknown) { return this.svc.setRate(pid, parse(SourceCode, source), me(), parse(Rate, b)); }
  @Get('accruals') @RequirePermission('finance.view', P) list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.list(pid, parse(ListQ, q)); }
  @Get('agents') @RequirePermission('finance.view', P) agents(@Param('propertyId', uuid()) pid: string) { return this.svc.agents(pid); }
  @Get('statement') @RequirePermission('finance.view', P) statement(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.statement(pid, parse(StatementQ, q)); }
  @Get('statement/print') @RequirePermission('finance.view', P)
  async statementPrint(@Param('propertyId', uuid()) pid: string, @Query() q: unknown, @Res() reply: FastifyReply) {
    const html = renderCommissionStatementHtml(await this.svc.statement(pid, parse(StatementQ, q)));
    reply.header('content-type', 'text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'").header('x-content-type-options', 'nosniff').send(html);
  }
  @Get('statement/csv') @RequirePermission('finance.view', P)
  async statementCsv(@Param('propertyId', uuid()) pid: string, @Query() q: unknown, @Res() reply: FastifyReply) {
    const x = parse(StatementQ, q);
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="commission-${x.month}${x.source ? `-${x.source.toLowerCase()}` : ''}.csv"`).header('x-content-type-options', 'nosniff').send(await this.svc.statementCsv(pid, x));
  }
  @Post('accrue') @RequirePermission('finance.prepare', P) accrue(@Param('propertyId', uuid()) pid: string) { return this.svc.accrueDue(pid); }
  @Post('accruals/:id/adjust') @RequirePermission('finance.approve', P) adjust(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.adjust(pid, id, me(), parse(Adjust, b)); }
  @Post('settle') @RequirePermission('finance.approve', P) settle(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.settle(pid, me(), parse(Settle, b)); }
}
