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
import { SOURCES } from '../budgets/budgets.js';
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
const Rate = z.object({ pct: z.number().min(0).max(100), effectiveFrom: date.optional(), settlement: z.enum(['WE_PAY', 'THEY_DEDUCT']), base: z.enum(['ROOM', 'ROOM_EXTRAS']).default('ROOM') }).strict();
const ListQ = z.object({ status: z.enum(['ACCRUED', 'SETTLED']).optional(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), source: z.enum(SOURCES).optional(), agentId: z.string().uuid().optional() });
const StatementQ = z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-11'), source: z.enum(SOURCES).optional(), agentId: z.string().uuid().optional() });
const Adjust = z.object({ amount, reason: z.string().trim().min(3).max(300) }).strict();
const Settle = z.object({ ids: z.array(z.string().uuid()).min(1).max(500), how: z.enum(['PAID', 'DEDUCTED']), actual: amount.optional(), method: z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']).optional(), paymentAccountId: z.string().uuid().nullish(), reference: z.string().trim().min(2).max(80), date: date.optional() }).strict();
/** How a commission was worked out, in words: 10%, or 1,500.00 per booking. */
const rateText = (kind: string, pct: string, rate: string | null, cur: string) => (kind === 'PERCENT' || rate === null ? `${Number(pct)}%` : `${Money.ofMinor(BigInt(rate), cur as never).toDecimalString()} per ${kind === 'PER_BOOKING' ? 'booking' : 'night'}`);
type Rule = { pct: number; settlement: 'WE_PAY' | 'THEY_DEDUCT'; base: 'ROOM' | 'ROOM_EXTRAS' };

/** Commission to online travel agents and agents: the rate in force for a stay (rates change over time), an accrual when the stay is complete, and the settlement — paid against their invoice, or kept by them out of what they pay us. */
@Injectable()
export class CommissionAccrualService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(PmsPostingService) private readonly pms: PmsPostingService, @Inject(PaymentAccountsService) private readonly accounts: PaymentAccountsService) {}

  private async businessDate(trx: Trx, propertyId: string) { const p = await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirst(); if (!p) throw err(404, 'NOT_FOUND', 'No such property'); return String(p.business_date).slice(0, 10); }

  async rates(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('commission_rate').selectAll().where('property_id', '=', propertyId).orderBy('source').orderBy('effective_from', 'desc').execute();
      const bd = await this.businessDate(trx, propertyId);
      return { items: SOURCES.map((s) => { const mine = rows.filter((r) => r.source === s); const now = mine.find((r) => String(r.effective_from).slice(0, 10) <= bd) ?? null;
        return { source: s, current: now ? { pct: Number(now.pct), settlement: now.settlement, base: now.base, from: String(now.effective_from).slice(0, 10) } : null, history: mine.map((r) => ({ from: String(r.effective_from).slice(0, 10), pct: Number(r.pct), settlement: r.settlement, base: r.base })) }; }) };
    });
  }
  async setRate(propertyId: string, source: string, userId: string, i: z.infer<typeof Rate>) {
    return this.tdb.tx(async (trx) => {
      const bd = await this.businessDate(trx, propertyId); const from = i.effectiveFrom ?? bd;
      const v = { pct: String(i.pct), settlement: i.settlement, base: i.base, created_by: userId };
      await trx.insertInto('commission_rate').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, source, effective_from: from, ...v } as never).onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'source', 'effective_from']).doUpdateSet(v as never)).execute();
      // the sales and budget reports use one current percentage: keep it the rate in force today
      const cur = await trx.selectFrom('commission_rate').select('pct').where('property_id', '=', propertyId).where('source', '=', source).where('effective_from', '<=', bd).orderBy('effective_from', 'desc').executeTakeFirst();
      if (cur) await sql`INSERT INTO source_commission (tenant_id, property_id, source, pct, updated_by) VALUES (${currentTenant().tenantId}, ${propertyId}, ${source}, ${cur.pct}, ${userId}) ON CONFLICT (tenant_id, property_id, source) DO UPDATE SET pct = EXCLUDED.pct, updated_by = EXCLUDED.updated_by, updated_at = now()`.execute(trx);
      await this.audit.record(trx, { action: 'commission.rate', resourceType: 'commission_rate', resourceId: `${propertyId}:${source}`, propertyId, after: { source, from, ...i } });
      return { source, from, saved: true };
    });
  }
  /** The rate for a stay is the one in force on its arrival date; before the first rate was set, the first rate applies. A source with no rate earns no commission. */
  private ruleFor(rows: Array<{ effective_from: string | Date; pct: string; settlement: Rule['settlement']; base: Rule['base'] }>, arrival: string): Rule | null {
    if (!rows.length) return null; const sorted = [...rows].sort((a, b) => String(a.effective_from).localeCompare(String(b.effective_from)));
    const r = [...sorted].reverse().find((x) => String(x.effective_from).slice(0, 10) <= arrival) ?? sorted[0]!; return { pct: Number(r.pct), settlement: r.settlement, base: r.base };
  }

  /** Records the commission on every completed stay that does not have one yet. Safe to run again: each stay is accrued once. Stays that ended before ledger posting began are left alone. */
  async accrueDue(propertyId: string, upTo?: string): Promise<{ accrued: number; total: string }> {
    return this.tdb.tx(async (trx) => {
      const bd = await this.businessDate(trx, propertyId); const cap = upTo ?? bd; const from = await this.pms.enabledFrom(trx);
      if (!from) return { accrued: 0, total: '0.00' };
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rateRows = await trx.selectFrom('commission_rate').selectAll().where('property_id', '=', propertyId).execute();
      const lines = await sql<{ line: string; res: string; source: string; arrival: string; checkout: string; room: string; total: string; conf: string; agent: string | null; kind: 'PERCENT' | 'PER_BOOKING' | 'PER_NIGHT' | null; apct: string | null; fixed: string | null; abase: Rule['base'] | null; nights: number }>`
        SELECT ra.agent_id AS agent, ra.kind, ra.pct::text AS apct, ra.amount_minor::text AS fixed, ra.base AS abase,
          (SELECT count(*) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id)::int AS nights, l.id AS line, l.reservation_id AS res, r.source, l.arrival::text AS arrival, l.checked_out_business_date::text AS checkout, r.confirmation_no AS conf,
          coalesce((SELECT sum(n.room_minor - CASE WHEN n.room_minor + n.extras_minor > 0 THEN round(n.discount_minor::numeric * n.room_minor / (n.room_minor + n.extras_minor)) ELSE 0 END) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id), 0)::text AS room,
          coalesce((SELECT sum(n.total_minor) FROM stay_night n WHERE n.tenant_id = l.tenant_id AND n.reservation_room_id = l.id), 0)::text AS total
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id LEFT JOIN reservation_agent ra ON ra.tenant_id = r.tenant_id AND ra.reservation_id = r.id
        WHERE l.tenant_id = ${currentTenant().tenantId} AND l.property_id = ${propertyId} AND l.status = 'CHECKED_OUT' AND l.checked_out_business_date <= ${cap}::date AND l.checked_out_business_date >= ${from}::date
          AND NOT EXISTS (SELECT 1 FROM commission_accrual a WHERE a.tenant_id = l.tenant_id AND a.reservation_room_id = l.id)
          AND NOT (ra.kind IS NOT DISTINCT FROM 'PER_BOOKING' AND EXISTS (SELECT 1 FROM commission_accrual a WHERE a.tenant_id = l.tenant_id AND a.reservation_id = l.reservation_id))
        ORDER BY l.checked_out_business_date, l.id`.execute(trx);
      let n = 0, sum = 0n; const paidOnce = new Set<string>();          // bookings whose per-booking amount is in: their other rooms add nothing
      for (const l of lines.rows) {
        // the booking's own agent comes first, on the terms kept with the booking; otherwise the rate of its source
        const rule: Rule | null = l.agent ? { pct: Number(l.apct ?? 0), settlement: 'WE_PAY', base: l.abase! } : this.ruleFor(rateRows.filter((x) => x.source === l.source), l.arrival); if (!rule) continue;
        const kind = l.kind ?? 'PERCENT'; const base = BigInt(rule.base === 'ROOM' ? l.room : l.total);
        if (kind === 'PER_BOOKING') { if (paidOnce.has(l.res)) continue; paidOnce.add(l.res); }
        const amt = kind === 'PERCENT' ? (base * BigInt(Math.round(rule.pct * 100)) + 5000n) / 10000n                 // rounded to the nearest minor unit
          : BigInt(l.fixed!) * (kind === 'PER_NIGHT' ? BigInt(l.nights) : 1n);
        if (amt <= 0n) continue;
        const a = await trx.insertInto('commission_accrual').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: l.res, reservation_room_id: l.line, source: l.source, settlement: rule.settlement, base_minor: base.toString(), pct: String(rule.pct),
          amount_minor: amt.toString(), arrival: l.arrival, checkout_date: l.checkout, accrued_on: bd, agent_id: l.agent, kind, rate_minor: kind === 'PERCENT' ? null : l.fixed } as never).returning('id').executeTakeFirstOrThrow();
        await this.pms.onCommissionAccrual(trx, { propertyId, eventId: a.id, amount: amt, date: l.checkout, description: `Commission ${rateText(kind, String(rule.pct), l.fixed, cur)} on ${l.conf}`, reference: l.conf }); n++; sum += amt;
      }
      if (n) await this.audit.record(trx, { action: 'commission.accrue', resourceType: 'commission_accrual', resourceId: propertyId, propertyId, after: { stays: n, total: sum.toString() } });
      return { accrued: n, total: Money.ofMinor(sum, cur).toDecimalString() };
    });
  }

  async list(propertyId: string, q: z.infer<typeof ListQ>) {
    return this.tdb.tx(async (trx) => {
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await sql<{ id: string; conf: string; guest: string; source: string; settlement: string; base: string; pct: string; amount: string; arrival: string; checkout: string; status: string; reason: string | null; agent_id: string | null; agent: string | null; kind: string; rate: string | null }>`
        SELECT a.agent_id, ag.name AS agent, a.kind, a.rate_minor::text AS rate, a.id, r.confirmation_no AS conf, g.full_name AS guest, a.source, a.settlement, a.base_minor::text AS base, a.pct::text AS pct, a.amount_minor::text AS amount, a.arrival::text AS arrival, a.checkout_date::text AS checkout, a.status, a.adjusted_reason AS reason
        FROM commission_accrual a JOIN reservation r ON r.tenant_id = a.tenant_id AND r.id = a.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN booking_agent ag ON ag.tenant_id = a.tenant_id AND ag.id = a.agent_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} ${q.agentId ? sql`AND a.agent_id = ${q.agentId}` : sql``}
          ${q.status ? sql`AND a.status = ${q.status}` : sql``} ${q.source ? sql`AND a.source = ${q.source}` : sql``} ${q.month ? sql`AND to_char(a.checkout_date, 'YYYY-MM') = ${q.month}` : sql``}
        ORDER BY a.checkout_date DESC, r.confirmation_no LIMIT 1000`.execute(trx);
      const items = rows.rows.map((r) => ({ id: r.id, confirmationNo: r.conf, guest: r.guest, source: r.source, settlement: r.settlement, base: Money.ofMinor(BigInt(r.base), cur).toDecimalString(), pct: Number(r.pct), amount: Money.ofMinor(BigInt(r.amount), cur).toDecimalString(), arrival: r.arrival, checkout: r.checkout, status: r.status, reason: r.reason,
        agent: r.agent_id ? { id: r.agent_id, name: r.agent! } : null, kind: r.kind, rate: r.rate === null ? null : Money.ofMinor(BigInt(r.rate), cur).toDecimalString() }));
      const tot = (pred: (x: (typeof rows.rows)[number]) => boolean) => Money.ofMinor(rows.rows.filter(pred).reduce((s, x) => s + BigInt(x.amount), 0n), cur).toDecimalString();
      const bySource = SOURCES.map((s) => ({ source: s, owed: tot((x) => x.source === s && x.status === 'ACCRUED'), settled: tot((x) => x.source === s && x.status === 'SETTLED') })).filter((x) => x.owed !== '0.00' || x.settled !== '0.00');
      return { items, totalOwed: tot((x) => x.status === 'ACCRUED'), totalSettled: tot((x) => x.status === 'SETTLED'), bySource };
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
      const rows = await sql<{ source: string; conf: string; guest: string; arrival: string; checkout: string; base: string; pct: string; amount: string; status: string; sid: string | null; settled_on: string | null; reference: string | null; agent_id: string | null; agent: string | null; kind: string; rate: string | null }>`
        SELECT a.agent_id, ag.name AS agent, a.kind, a.rate_minor::text AS rate, a.source, r.confirmation_no AS conf, g.full_name AS guest, a.arrival::text AS arrival, a.checkout_date::text AS checkout, a.base_minor::text AS base, a.pct::text AS pct, a.amount_minor::text AS amount, a.status,
          a.settlement_id::text AS sid, s.settled_on::text AS settled_on, s.reference
        FROM commission_accrual a JOIN reservation r ON r.tenant_id = a.tenant_id AND r.id = a.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN commission_settlement s ON s.tenant_id = a.tenant_id AND s.id = a.settlement_id LEFT JOIN booking_agent ag ON ag.tenant_id = a.tenant_id AND ag.id = a.agent_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.property_id = ${propertyId} AND to_char(a.checkout_date, 'YYYY-MM') = ${q.month} ${q.source ? sql`AND a.source = ${q.source}` : sql``} ${q.agentId ? sql`AND a.agent_id = ${q.agentId}` : sql``} ORDER BY ag.name NULLS FIRST, a.source, a.checkout_date, r.confirmation_no`.execute(trx);
      const sids = [...new Set(rows.rows.map((r) => r.sid).filter((x): x is string => !!x))];
      const sets = sids.length ? await sql<{ id: string; reference: string; how: string; settled_on: string; accrued: string; actual: string }>`SELECT id::text, reference, how, settled_on::text, accrued_minor::text AS accrued, actual_minor::text AS actual FROM commission_settlement WHERE tenant_id = ${currentTenant().tenantId} AND id = ANY(${sids}::uuid[]) ORDER BY settled_on, reference`.execute(trx) : { rows: [] };
      const M = (n: bigint) => Money.ofMinor(n, cur).toDecimalString(); const LABEL: Record<string, string> = { OTA_BOOKING_COM: 'Booking.com', OTA_AIRBNB: 'Airbnb', OTA_AGODA: 'Agoda', OTA_OTHER: 'Other OTA', TRAVEL_AGENT: 'Travel agents', CORPORATE: 'Corporate', CRS: 'Reservations office', OTHER: 'Other' };
      const keyOf = (r: (typeof rows.rows)[number]) => r.agent_id ?? r.source;                 // an agent has a section of their own, whatever the source of the bookings
      const sections = [...new Set(rows.rows.map(keyOf))].map((key) => {
        const mine = rows.rows.filter((r) => keyOf(r) === key); const src = mine[0]!.source, agent = mine[0]!.agent; const sum = (f: (r: (typeof mine)[number]) => boolean, k: 'amount' | 'base') => mine.filter(f).reduce((a, r) => a + BigInt(r[k]), 0n);
        const mySets = sets.rows.filter((x) => mine.some((r) => r.sid === x.id));
        return { source: src, label: agent ? `Agent: ${agent}` : LABEL[src] ?? src, stays: mine.length, base: M(sum(() => true, 'base')), commission: M(sum(() => true, 'amount')), settled: M(sum((r) => r.status === 'SETTLED', 'amount')), owed: M(sum((r) => r.status !== 'SETTLED', 'amount')),
          rows: mine.map((r) => ({ confirmationNo: r.conf, guest: r.guest, arrival: r.arrival, checkout: r.checkout, base: M(BigInt(r.base)), pct: Number(r.pct), rate: rateText(r.kind, r.pct, r.rate, cur), amount: M(BigInt(r.amount)), status: r.status, settledOn: r.settled_on, reference: r.reference })),
          settlements: mySets.map((x) => ({ reference: x.reference, how: x.how, settledOn: x.settled_on, accrued: M(BigInt(x.accrued)), paid: M(BigInt(x.actual)), difference: M(BigInt(x.actual) - BigInt(x.accrued)) })) };
      });
      const all = (k: 'amount') => rows.rows.reduce((a, r) => a + BigInt(r[k]), 0n); const settledAll = rows.rows.filter((r) => r.status === 'SETTLED').reduce((a, r) => a + BigInt(r.amount), 0n);
      return { issuer: { name: le.name, property: p.name }, currency: cur, month: q.month, generated: String(p.business_date).slice(0, 10), sections, total: { stays: rows.rows.length, commission: M(all('amount')), settled: M(settledAll), owed: M(all('amount') - settledAll) } };
    });
  }
  async statementCsv(propertyId: string, q: z.infer<typeof StatementQ>) {
    const st = await this.statement(propertyId, q);
    const rows = st.sections.flatMap((s) => s.rows.map((r) => [s.label, r.confirmationNo, r.guest, r.arrival, r.checkout, r.base, r.rate.replace(/%$/, ''), r.amount, r.status === 'SETTLED' ? 'Settled' : 'Not yet settled', r.settledOn, r.reference]));
    return toCsv(['Source', 'Booking', 'Guest', 'Arrival', 'Check-out', `Room charge before tax (${st.currency})`, 'Rate (% or fixed amount)', `Commission (${st.currency})`, 'Status', 'Settled on', 'Reference'], rows);
  }
  async adjust(propertyId: string, id: string, userId: string, i: z.infer<typeof Adjust>) { return this.tdb.tx((trx) => this.adjustIn(trx, propertyId, id, userId, i)); }
  async adjustIn(trx: Trx, propertyId: string, id: string, userId: string, i: z.infer<typeof Adjust>) {
    {
      const a = await trx.selectFrom('commission_accrual').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst(); if (!a) throw err(404, 'NOT_FOUND', 'No such commission entry');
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
    return this.tdb.tx(async (trx) => {
      const whose = await trx.selectFrom('commission_accrual').select('agent_id').distinct().where('property_id', '=', propertyId).where('id', 'in', i.ids).execute();
      if (whose.length > 1) throw err(409, 'COMMISSION_MIXED_AGENTS', 'Pay each agent on their own: these stays are not all for the same agent');
      return this.settleIn(trx, propertyId, userId, i);
    });
  }
  async settleIn(trx: Trx, propertyId: string, userId: string, i: z.infer<typeof Settle>) {
    {
      const bd = await this.businessDate(trx, propertyId); const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await trx.selectFrom('commission_accrual').selectAll().where('property_id', '=', propertyId).where('id', 'in', i.ids).forUpdate().execute();
      if (rows.length !== new Set(i.ids).size) throw err(404, 'NOT_FOUND', 'One of these commission entries was not found');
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
  @Put('rates/:source') @RequirePermission('rate.manage', P) setRate(@Param('propertyId', uuid()) pid: string, @Param('source') source: string, @Body() b: unknown) { return this.svc.setRate(pid, parse(z.enum(SOURCES), source), me(), parse(Rate, b)); }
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
