import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

/** What an agent earns: a percentage of the room (or room and extras), a fixed amount for the booking, or a fixed amount for each room each night. */
export const AGENT_KINDS = ['PERCENT', 'PER_BOOKING', 'PER_NIGHT'] as const;
const amount = z.string().trim().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Use an amount like 1500').refine((v) => Number(v) > 0, 'More than zero');
const optional = (n: number) => z.string().trim().max(n).transform((v) => v || null).nullish();
const Terms = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('PERCENT'), pct: z.number().min(0.01).max(100).refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, 'At most two decimals'), base: z.enum(['ROOM', 'ROOM_EXTRAS']).default('ROOM'),
    /** cancellation and no-show fees earn the percentage too (D5) */
    onFees: z.boolean().default(false) }).strict(),
  z.object({ kind: z.literal('PER_BOOKING'), amount }).strict(),
  z.object({ kind: z.literal('PER_NIGHT'), amount }).strict(),
]);
const name = z.string().trim().min(2).max(120);
/** A travel agency's IATA number (D5): seven or eight digits, one agent per number. */
const iata = z.string().trim().regex(/^[0-9]{7,8}$/, 'An IATA number is 7 or 8 digits').nullish().transform((v) => (v === undefined ? undefined : v || null));
/** Travel agencies (D5): the IATA number, the company account the agent is billed through (its contacts and receivables), and who settles the commission:
 *  we pay it against their invoice, or they keep it out of what they pay us. */
const Profile = { iataCode: iata, companyId: z.string().uuid().nullish(), settlement: z.enum(['WE_PAY', 'THEY_DEDUCT']).optional() };
export const CreateAgent = z.object({ name, phone: optional(30), note: optional(300), terms: Terms, ...Profile }).strict();
export const UpdateAgent = z.object({ name: name.optional(), phone: optional(30), note: optional(300), terms: Terms.optional(), active: z.boolean().optional(), ...Profile }).strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'Change at least one thing');

type AgentRow = { id: string; name: string; phone: string | null; note: string | null; kind: string; pct: string | null; amount_minor: string | null; currency: string; base: string; active: boolean;
  iata_code: string | null; company_id: string | null; settlement: string; on_fees: boolean };
export const agentView = (r: AgentRow) => ({
  id: r.id, name: r.name, phone: r.phone, note: r.note, active: r.active, currency: r.currency, iataCode: r.iata_code, companyId: r.company_id, settlement: r.settlement,
  terms: { kind: r.kind, pct: r.pct === null ? null : Number(r.pct), amount: r.amount_minor === null ? null : Money.ofMinor(BigInt(r.amount_minor), r.currency as never).toDecimalString(), base: r.base, onFees: r.on_fees },
});
/** Which of two unique rules a duplicate broke: the name, or the IATA number. */
const duplicate = (e: unknown) => ((e as { constraint?: string })?.constraint === 'booking_agent_iata_uq'
  ? err(409, 'DUPLICATE_IATA', 'Another agent already has this IATA number') : err(409, 'AGENT_EXISTS', 'There is already an agent with this name'));
const unique = (e: unknown) => (e as { code?: string })?.code === '23505';

/** The agent on a booking, if any: what its rooms are priced for again when they change (an agent's own rate stays open to it). */
export async function agentIdOn(trx: Trx, reservationId: string): Promise<string | null> {
  return (await trx.selectFrom('reservation_agent').select('agent_id').where('reservation_id', '=', reservationId).executeTakeFirst())?.agent_id ?? null;
}
/** An agent a quote, booking or quotation can name (D5): one of the business's agents that is still active. */
export async function assertAgent(trx: Trx, id: string) {
  const a = await trx.selectFrom('booking_agent').select(['id', 'active']).where('id', '=', id).executeTakeFirst();
  if (!a || !a.active) throw err(422, 'AGENT_UNKNOWN', 'Choose an agent from the list');
}

/** People who bring guests for a commission, and the one who brought a booking. The commission itself is worked out at check-out (finance/commissions.ts). */
@Injectable()
export class AgentsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** For the desk to choose from: no terms, those are between the business and the agent. */
  pickList() {
    return this.tdb.tx(async (trx) => ({ items: await trx.selectFrom('booking_agent').select(['id', 'name', 'phone']).where('active', '=', true).orderBy('name').execute() }));
  }

  private termColumns(t: z.infer<typeof Terms>, currency: string) {
    return t.kind === 'PERCENT' ? { kind: t.kind, pct: String(t.pct), amount_minor: null, base: t.base, on_fees: t.onFees } : { kind: t.kind, pct: null, amount_minor: Money.parse(t.amount, currency as never).minor.toString(), base: 'ROOM', on_fees: false };
  }
  /** The profile columns given (D5); the company must be one of the business's own accounts. */
  private async profileColumns(trx: Trx, i: { iataCode?: string | null; companyId?: string | null; settlement?: 'WE_PAY' | 'THEY_DEDUCT' }) {
    const m: Record<string, unknown> = {};
    if (i.iataCode !== undefined) m.iata_code = i.iataCode;
    if (i.settlement !== undefined) m.settlement = i.settlement;
    if (i.companyId !== undefined) {
      if (i.companyId && !(await trx.selectFrom('company').select('id').where('id', '=', i.companyId).where('status', '=', 'ACTIVE').executeTakeFirst())) throw err(422, 'COMPANY_UNKNOWN', 'Choose a company account from the list');
      m.company_id = i.companyId ?? null;
    }
    return m;
  }

  create(userId: string, i: z.infer<typeof CreateAgent>) {
    return this.tdb.tx(async (trx) => {
      const currency = (await trx.selectFrom('property').select('currency').orderBy('created_at').limit(1).executeTakeFirst())?.currency ?? 'PKR';
      try {
        const r = await trx.insertInto('booking_agent').values({ tenant_id: currentTenant().tenantId, name: i.name, phone: i.phone ?? null, note: i.note ?? null, currency, created_by: userId, ...this.termColumns(i.terms, currency), ...(await this.profileColumns(trx, i)) } as never).returningAll().executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'agent.create', resourceType: 'booking_agent', resourceId: r.id, after: agentView(r) });
        return agentView(r);
      } catch (e) { if (unique(e)) throw duplicate(e); throw e; }
    });
  }

  /** New terms are for bookings the agent is put on from now; a booking that already has the agent keeps what was agreed. */
  update(id: string, i: z.infer<typeof UpdateAgent>) {
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('booking_agent').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such agent');
      const m: Record<string, unknown> = { updated_at: new Date(), ...(i.terms ? this.termColumns(i.terms, before.currency) : {}), ...(await this.profileColumns(trx, i)) };
      if (i.name !== undefined) m.name = i.name; if (i.phone !== undefined) m.phone = i.phone; if (i.note !== undefined) m.note = i.note; if (i.active !== undefined) m.active = i.active;
      try {
        const r = await trx.updateTable('booking_agent').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
        await this.audit.record(trx, { action: 'agent.update', resourceType: 'booking_agent', resourceId: id, before: agentView(before), after: agentView(r) });
        return agentView(r);
      } catch (e) { if (unique(e)) throw duplicate(e); throw e; }
    });
  }

  /** The agent on a booking, by name only. */
  async onBooking(trx: Trx, reservationId: string): Promise<{ id: string; name: string } | null> {
    return await trx.selectFrom('reservation_agent as ra').innerJoin('booking_agent as a', (j) => j.onRef('a.tenant_id', '=', 'ra.tenant_id').onRef('a.id', '=', 'ra.agent_id'))
      .select(['a.id', 'a.name']).where('ra.reservation_id', '=', reservationId).executeTakeFirst() ?? null;
  }

  /** An online travel agency already takes its own commission, so its bookings cannot have an agent too. */
  checkSource(source: string) {
    if (source.startsWith('OTA_')) throw err(422, 'AGENT_NOT_FOR_OTA', 'A booking from an online travel agency cannot also have a commission agent');
  }

  /** Puts an agent on a booking with the terms they have now, changes the agent, or (null) takes them off. Not once commission has been worked out for the stay,
   *  nor once a room has checked out on a day that has since closed: commission is worked out for the day of check-out, so a stay that ended with none
   *  (a direct booking) is not given an agent afterwards (D-100). */
  async setOn(trx: Trx, b: { propertyId: string; reservationId: string; source: string; currency: string }, agentId: string | null, userId: string | null) {
    const now = await this.onBooking(trx, b.reservationId);
    if ((now?.id ?? null) === agentId) return;
    const used = await trx.selectFrom('commission_accrual').select('id').where('reservation_id', '=', b.reservationId).limit(1).executeTakeFirst();
    if (used) throw err(409, 'AGENT_LOCKED', 'Commission has already been worked out for this stay, so its agent can no longer be changed');
    const ended = await trx.selectFrom('reservation_room as l').innerJoin('property as p', (j) => j.onRef('p.tenant_id', '=', 'l.tenant_id').onRef('p.id', '=', 'l.property_id')).select('l.id')
      .where('l.reservation_id', '=', b.reservationId).where('l.status', '=', 'CHECKED_OUT').whereRef('l.checked_out_business_date', '<', 'p.business_date').limit(1).executeTakeFirst();
    if (ended) throw err(409, 'AGENT_STAY_CLOSED', 'A room of this booking checked out on a day that has since closed, so its agent can no longer be changed');
    await trx.deleteFrom('reservation_agent').where('reservation_id', '=', b.reservationId).execute();
    if (!agentId) return;
    this.checkSource(b.source);
    const a = await trx.selectFrom('booking_agent').selectAll().where('id', '=', agentId).executeTakeFirst();
    if (!a || !a.active) throw err(422, 'AGENT_UNKNOWN', 'Choose an agent from the list');
    if (a.kind !== 'PERCENT' && a.currency !== b.currency) throw err(422, 'AGENT_CURRENCY', `This agent's amount is in ${a.currency} and the booking is in ${b.currency}`);
    await trx.insertInto('reservation_agent').values({ tenant_id: currentTenant().tenantId, reservation_id: b.reservationId, property_id: b.propertyId, agent_id: a.id, kind: a.kind, pct: a.pct, amount_minor: a.amount_minor, base: a.base,
      settlement: a.settlement, on_fees: a.on_fees, set_by: userId } as never).execute();
  }

  /**
   * A booking that moves to another branch takes its agent along, on the terms already agreed (a fixed amount only where the money is the same).
   * The agent of a fixed amount that cannot go: who it was and the amount, for the move to say so (D-112); null when nothing was left behind.
   */
  async carry(trx: Trx, fromReservationId: string, to: { propertyId: string; reservationId: string }, sameCurrency: boolean): Promise<{ agentId: string; name: string; amount: { amount: string; currency: string } } | null> {
    const left = sameCurrency ? undefined : await trx.selectFrom('reservation_agent as ra').innerJoin('booking_agent as a', (j) => j.onRef('a.tenant_id', '=', 'ra.tenant_id').onRef('a.id', '=', 'ra.agent_id'))
      .select(['a.id', 'a.name', 'a.currency', 'ra.amount_minor']).where('ra.reservation_id', '=', fromReservationId).where('ra.kind', '<>', 'PERCENT').executeTakeFirst();
    await sql`INSERT INTO reservation_agent (tenant_id, reservation_id, property_id, agent_id, kind, pct, amount_minor, base, settlement, on_fees, set_by, set_at)
      SELECT tenant_id, ${to.reservationId}, ${to.propertyId}, agent_id, kind, pct, amount_minor, base, settlement, on_fees, set_by, set_at FROM reservation_agent WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${fromReservationId} AND (kind = 'PERCENT' OR ${sameCurrency})`.execute(trx);
    return left?.amount_minor ? { agentId: left.id, name: left.name, amount: { amount: Money.ofMinor(BigInt(left.amount_minor), left.currency as never).toDecimalString(), currency: left.currency } } : null;
  }
}

@Controller('v1/booking-agents')
export class AgentsController {
  constructor(@Inject(AgentsService) private readonly svc: AgentsService) {}
  @Get() @RequirePermission('reservation.view', { anyScope: true }) list() { return this.svc.pickList(); }
  /** The list belongs to the whole business: only someone who manages its rates across the business changes it. */
  @Post() @RequirePermission('rate.manage') create(@Body() b: unknown) { return this.svc.create(currentTenant().actorId!, parse(CreateAgent, b)); }
  @Patch(':id') @RequirePermission('rate.manage') update(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.update(id, parse(UpdateAgent, b)); }
}
