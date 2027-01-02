import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { BookPostingService } from '../finance/book-posting.js';
import { place, placeJoin } from '../finance/cash-place.js';
import { money } from '../folio/schemas.js';
import { FolioService } from '../folio/folio.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { ReceiptView } from './render.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

export const Handover = z.object({
  amount: money, receivedByName: z.string().trim().min(2).max(120), receivedByTitle: z.string().trim().max(80).nullish(), note: z.string().trim().max(300).nullish(),
  /** The safe balance the screen showed. If the safe has changed since, the handover is refused and the new balance shown. */
  safeBefore: money,
  /** Where the cash goes: the branch's cash account, or null for head office. Left out, it goes where the branch's cash normally goes. */
  cashAccountId: z.string().uuid().nullish(),
  /** Where the screen said the branch's cash goes: its cash account, or null for none. If that has changed since, the handover is refused, so cash is never booked to head office because the screen did not know of the account yet. */
  goesTo: z.string().uuid().nullish(),
});

/**
 * The property's safe: every closed register's takings (what was counted, less the float left in the drawer, plus anything dropped into the safe during the shift) go in as that
 * day's "envelope"; every handover comes out: to head office, or to the cash
 * account (somebody who keeps this branch's cash) the branch is set up with. Never edited: a mistake is corrected by a later, explained handover.
 */
@Injectable()
export class CashHandoverService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService, @Inject(CLOCK) private readonly clock: ClockLike, @Inject(BookPostingService) private readonly posting: BookPostingService) {}

  private async figures(trx: Parameters<Parameters<TenantDb['tx']>[0]>[0], propertyId: string) {
    const t = currentTenant().tenantId;
    const env = await sql<{ day: string; register_name: string; sessions: number; envelope: string; variance: string }>`
      SELECT s.opened_business_date::text AS day, s.register_name, count(*)::int AS sessions,
        sum(coalesce(s.counted_minor,0) - s.opening_float_minor + coalesce((SELECT sum(d.amount_minor) FROM cash_drop d WHERE d.tenant_id = s.tenant_id AND d.cashier_session_id = s.id),0))::text AS envelope,
        sum(coalesce(s.variance_minor,0))::text AS variance
      FROM cashier_session s WHERE s.tenant_id = ${t} AND s.property_id = ${propertyId} AND s.status IN ('CLOSED','REVIEWED')
      GROUP BY 1, 2 ORDER BY 1 DESC, 2`.execute(trx);
    const handed = (await sql<{ n: string }>`SELECT coalesce(sum(amount_minor),0)::text AS n FROM cash_handover WHERE tenant_id = ${t} AND property_id = ${propertyId}`.execute(trx)).rows[0]!.n;
    const total = env.rows.reduce((a, r) => a + BigInt(r.envelope), 0n);
    return { envelopes: env.rows, inSafe: total - BigInt(handed), handedTotal: BigInt(handed), collected: total };
  }

  /** The cash account this branch hands its cash over to, if finance set one up; without one, all its cash goes to head office. */
  private async keeps(trx: Parameters<Parameters<TenantDb['tx']>[0]>[0], propertyId: string) {
    return trx.selectFrom('cash_account_branch as b').innerJoin('cash_account as a', (j) => j.onRef('a.id', '=', 'b.cash_account_id').onRef('a.tenant_id', '=', 'b.tenant_id')).select(['a.id', 'a.name', 'a.keeper_name', 'a.keeper_title']).where('b.property_id', '=', propertyId).where('a.status', '=', 'ACTIVE').executeTakeFirst();
  }

  async safe(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const c = p.currency;
      const f = await this.figures(trx, propertyId);
      const hs = await trx.selectFrom('cash_handover').selectAll().where('property_id', '=', propertyId).orderBy('created_at', 'desc').limit(30).execute();
      const at = new Map((await sql<{ id: string; name: string | null }>`SELECT h.id::text AS id, c.name FROM cash_handover h ${placeJoin} LEFT JOIN cash_account c ON c.tenant_id = h.tenant_id AND c.id = ${place} WHERE h.property_id = ${propertyId}::uuid ORDER BY h.created_at DESC LIMIT 30`.execute(trx)).rows.map((r) => [r.id, r.name]));
      const a = await this.keeps(trx, propertyId);
      return { goesTo: a ? { id: a.id, name: a.name, keeper: a.keeper_name, title: a.keeper_title } : null, balance: fmt(f.inSafe, c), collected: fmt(f.collected, c), handedOver: fmt(f.handedTotal, c),
        envelopes: f.envelopes.slice(0, 60).map((e) => ({ date: e.day, register: e.register_name, sessions: e.sessions, amount: fmt(e.envelope, c), variance: fmt(e.variance, c) })),
        handovers: hs.map((h) => ({ id: h.id, date: h.business_date, amount: fmt(h.amount_minor, c), safeBefore: fmt(h.safe_before_minor, c), difference: fmt(h.difference_minor, c), receivedBy: h.received_by_name, receivedByTitle: h.received_by_title, to: at.get(h.id) ?? null, note: h.note, createdAt: h.created_at })) };
    });
  }

  async handOver(propertyId: string, userId: string, i: z.infer<typeof Handover>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const c = p.currency;
      await sql`SELECT 1 FROM property WHERE tenant_id = ${currentTenant().tenantId} AND id = ${propertyId} FOR UPDATE`.execute(trx);     // one handover at a time per property
      const own = await this.keeps(trx, propertyId); const to = i.cashAccountId === undefined ? own?.id ?? null : i.cashAccountId;
      if (i.goesTo !== undefined && (i.goesTo ?? null) !== (own?.id ?? null)) throw fail(409, 'CASH_PLACE_CHANGED', 'Where this branch hands its cash over has changed since you looked. Check it and choose again.', { goesTo: own ? { id: own.id, name: own.name } : null });
      if (to && to !== own?.id) throw fail(422, 'CASH_ACCOUNT_NOT_OURS', 'This branch does not hand its cash over to that cash account. Reload the page and choose again.');
      // held until the handover is in: the account cannot be closed meanwhile, and one closed a moment ago is not used
      if (to && (await trx.selectFrom('cash_account').select('status').where('id', '=', to).forKeyShare().executeTakeFirst())?.status !== 'ACTIVE') throw fail(409, 'CASH_PLACE_CHANGED', 'Where this branch hands its cash over has changed since you looked. Check it and choose again.', { goesTo: null });
      const f = await this.figures(trx, propertyId);
      const amount = Money.parse(i.amount, c).minor, seen = Money.parse(i.safeBefore, c).minor;
      if (seen !== f.inSafe) throw fail(409, 'SAFE_CHANGED', 'The safe balance has changed since you looked. Check the new balance and try again.', { balance: fmt(f.inSafe, c) });
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (amount > f.inSafe) throw fail(422, 'HANDOVER_EXCEEDS_SAFE', 'That is more cash than the envelopes say the safe holds', { balance: fmt(f.inSafe, c) });
      const diff = amount - f.inSafe;
      if (diff !== 0n && (i.note?.length ?? 0) < 3) throw fail(422, 'NOTE_REQUIRED', 'Say why less than the whole safe is being handed over');
      const h = await trx.insertInto('cash_handover').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, business_date: p.business_date, amount_minor: amount.toString(), safe_before_minor: f.inSafe.toString(), difference_minor: diff.toString(),
        received_by_name: i.receivedByName, received_by_title: i.receivedByTitle ?? null, note: i.note ?? null, currency: c, cash_account_id: to, place_chosen: !!own, created_by: userId, created_at: new Date(this.clock.now()) } as never).returning('id').executeTakeFirstOrThrow();
      await this.posting.onHandover(trx, h.id);                       // the cash moves from the branch to where it went in the ledger, once posting is on
      await this.audit.record(trx, { action: 'cash.handover', resourceType: 'cash_handover', resourceId: h.id, propertyId, after: { amount: amount.toString(), safeBefore: f.inSafe.toString(), receivedBy: i.receivedByName, to: to ? own!.name : 'Head office' }, ...(i.note ? { note: i.note } : {}) });
      await this.outbox.publish(trx, { aggregateType: 'cash_handover', aggregateId: h.id, eventType: 'CashHandedOver', propertyId, businessDate: p.business_date, payload: { handoverId: h.id, amountMinor: amount.toString(), currency: c, receivedBy: i.receivedByName, cashAccountId: to } });
      return { id: h.id, balance: fmt(f.inSafe - amount, c) };
    });
  }

  /** What the printed receipt shows: the handover, and the envelopes of the registers closed since the previous handover. */
  async receipt(propertyId: string, id: string): Promise<ReceiptView> {
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      const p = await trx.selectFrom('property').select(['name', 'currency', 'legal_entity_id']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      const h = await trx.selectFrom('cash_handover').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
      if (!h) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Handover not found' });
      const le = await trx.selectFrom('legal_entity').select('name').where('id', '=', p.legal_entity_id).executeTakeFirstOrThrow();
      const by = await trx.selectFrom('staff_user').select('full_name').where('id', '=', h.created_by).executeTakeFirst();
      const prev = await trx.selectFrom('cash_handover').select('created_at').where('property_id', '=', propertyId).where('created_at', '<', h.created_at).orderBy('created_at', 'desc').limit(1).executeTakeFirst();
      const env = await sql<{ day: string; register_name: string; envelope: string; variance: string }>`
        SELECT s.opened_business_date::text AS day, s.register_name,
          (coalesce(s.counted_minor,0) - s.opening_float_minor + coalesce((SELECT sum(d.amount_minor) FROM cash_drop d WHERE d.tenant_id = s.tenant_id AND d.cashier_session_id = s.id),0))::text AS envelope, coalesce(s.variance_minor,0)::text AS variance
        FROM cashier_session s WHERE s.tenant_id = ${t} AND s.property_id = ${propertyId} AND s.status IN ('CLOSED','REVIEWED') AND s.closed_at <= ${h.created_at}
          ${prev ? sql`AND s.closed_at > ${prev.created_at}` : sql``} ORDER BY s.opened_business_date, s.register_name`.execute(trx);
      const to = (await sql<{ name: string | null }>`SELECT c.name FROM cash_handover h ${placeJoin} LEFT JOIN cash_account c ON c.tenant_id = h.tenant_id AND c.id = ${place} WHERE h.id = ${h.id}::uuid`.execute(trx)).rows[0]?.name ?? null;
      const c = h.currency; const a = (m: bigint | string) => fmt(m, c);
      return { property: p.name, company: le.name, date: h.business_date, createdAt: h.created_at.toISOString().replace('T', ' ').slice(0, 16) + ' UTC', handedBy: by?.full_name ?? '', receivedBy: h.received_by_name, receivedByTitle: h.received_by_title, to, note: h.note,
        amount: a(h.amount_minor), safeBefore: a(h.safe_before_minor), difference: a(h.difference_minor), balanceAfter: a(BigInt(h.safe_before_minor) - BigInt(h.amount_minor)), since: prev ? prev.created_at.toISOString().slice(0, 10) : null,
        envelopes: env.rows.map((e) => ({ date: e.day, register: e.register_name, amount: a(e.envelope), variance: a(e.variance) })) };
    });
  }
}
