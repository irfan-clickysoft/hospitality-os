import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Sales (Phase 2 D10 slice 1, docs/opera-gap-analysis/03-phase-2-plan.md#d10). One sales team for the business, working the same company accounts
 * as the rest of the system:
 *   - a lead is someone who may buy, with where they came from and the salesperson who has them (20.01). Qualified, it becomes an opportunity;
 *     disqualified, it says why, and may be reopened.
 *   - an opportunity is business being worked for one branch: its stage, what it is worth in the branch's money and when it is expected to close
 *     (20.02). The pipeline board shows the open stages and what was won or lost lately (20.09).
 *   - an activity is a call, visit, e-mail or meeting with an account, a lead or an opportunity (20.04). Logged, it is done; planned for a day, it
 *     is a follow-up: its salesperson sees it on their list and in their Inbox from that day until it is done or called off (20.05).
 * Nothing here is ever removed: a lead is closed, an opportunity lost, an activity called off, each with a reason.
 */

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
const me = () => currentTenant().actorId!;

export const SOURCES = ['PHONE', 'EMAIL', 'WEBSITE', 'WALK_IN', 'REFERRAL', 'EVENT', 'SOCIAL', 'OTHER'] as const;
export const STAGES = ['PROSPECT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST'] as const;
export const OPEN_STAGES = ['PROSPECT', 'PROPOSAL', 'NEGOTIATION'] as const;
export const KINDS = ['CALL', 'VISIT', 'EMAIL', 'MEETING'] as const;
/** Won and lost stay on the board this long after they close. */
const RECENT_DAYS = 90;

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const opt = (max: number) => z.string().trim().max(max).nullish().transform((x) => x || null);
const optName = z.string().trim().max(120).nullish().transform((x) => x || null).refine((x) => x === null || x.length >= 2, 'At least 2 characters');
const email = z.string().trim().max(254).nullish().transform((x) => x || null).refine((x) => x === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x), 'An e-mail address');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2027-03-15').refine((x) => !Number.isNaN(Date.parse(`${x}T00:00:00Z`)) && new Date(`${x}T00:00:00Z`).toISOString().startsWith(x), 'A real date');
const amount = z.string().trim().regex(/^\d{1,10}(\.\d{1,2})?$/, 'An amount like 250000 or 250000.50');
const id = z.string().uuid();
const version = z.number().int().positive();
const nights = z.number().int().min(1).max(100000).nullish();

const LeadFields = { name: text(2, 160), contactName: optName, phone: opt(40), email, source: z.enum(SOURCES), propertyId: id.nullish(), companyId: id.nullish(), ownerId: id.optional(), note: opt(2000) };
export const AddLead = z.object(LeadFields).strict();
export const EditLead = z.object({ ...Object.fromEntries(Object.entries(LeadFields).map(([k, v]) => [k, (v as z.ZodTypeAny).optional()])), version }).strict();
export const Qualify = z.object({ name: text(2, 160).optional(), propertyId: id.optional(), value: amount, expectedOn: day, roomNights: nights, companyId: id.nullish(), version }).strict();
export const Disqualify = z.object({ reason: text(3, 300), version }).strict();
export const Reopen = z.object({ version }).strict();
const OppFields = { name: text(2, 160), propertyId: id, companyId: id.nullish(), ownerId: id.optional(), value: amount, expectedOn: day, roomNights: nights, note: opt(2000) };
export const AddOpportunity = z.object(OppFields).strict();
export const EditOpportunity = z.object({ name: text(2, 160).optional(), companyId: id.nullish(), ownerId: id.optional(), value: amount.optional(), expectedOn: day.optional(), roomNights: nights, note: opt(2000).optional(), version }).strict();
export const MoveStage = z.object({ stage: z.enum(STAGES), reason: text(3, 300).optional(), version }).strict()
  .refine((x) => x.stage !== 'LOST' || !!x.reason, { message: 'Say why it was lost', path: ['reason'] });
export const AddActivity = z.object({
  kind: z.enum(KINDS), subject: text(2, 160), note: opt(2000), companyId: id.nullish(), leadId: id.nullish(), opportunityId: id.nullish(), ownerId: id.optional(),
  /** Planned for this day: a follow-up. Without it the activity is logged as done now. */
  dueOn: day.optional(), outcome: opt(1000),
}).strict()
  .refine((x) => !!(x.companyId || x.leadId || x.opportunityId), 'Log it with an account, a lead or an opportunity')
  .refine((x) => !(x.dueOn && x.outcome), { message: 'A planned activity has no outcome yet', path: ['outcome'] });
export const EditActivity = z.object({ subject: text(2, 160).optional(), note: opt(2000).optional(), dueOn: day.optional(), ownerId: id.optional(), version }).strict();
export const DoneActivity = z.object({ outcome: opt(1000), version }).strict();
export const CancelActivity = z.object({ reason: text(3, 300), version }).strict();
const owner = z.union([z.literal('me'), z.literal('all'), id]).default('all');
export const LeadList = z.object({ status: z.enum(['OPEN', 'ALL', 'NEW', 'WORKING', 'QUALIFIED', 'DISQUALIFIED']).default('OPEN'), owner, q: z.string().trim().max(80).optional() }).strict();
export const OppList = z.object({ stage: z.enum(['OPEN', 'ALL', ...STAGES]).default('OPEN'), owner, propertyId: id.optional(), q: z.string().trim().max(80).optional() }).strict();
export const Board = z.object({ owner, propertyId: id.optional() }).strict();
export const ActivityList = z.object({ status: z.enum(['PLANNED', 'DONE', 'ALL']).default('PLANNED'), owner: z.union([z.literal('me'), z.literal('all'), id]).default('me'),
  companyId: id.optional(), leadId: id.optional(), opportunityId: id.optional(), propertyId: id.optional() }).strict();

export const money = (minor: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(minor), cur).toDecimalString(), currency: cur });
/** The calendar day at a branch: follow-ups fall due by the branch's own clock. */
export const dayIn = (ms: number, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
const ownerOf = (o: string) => (o === 'me' ? me() : o === 'all' ? null : o);
const bump = (v: number) => ({ version: v + 1, updated_at: sql<Date>`now()` as never });

/** People who may be given leads, opportunities and follow-ups: active staff who may work the pipeline. */
export async function salespeople(trx: Trx) {
  return (await sql<{ id: string; name: string }>`
    SELECT DISTINCT u.id, u.full_name AS name FROM staff_user u JOIN role_assignment a ON a.tenant_id = u.tenant_id AND a.user_id = u.id
      JOIN role_permission rp ON rp.tenant_id = a.tenant_id AND rp.role_id = a.role_id
    WHERE u.status = 'ACTIVE' AND rp.permission_key = 'sales.manage' AND (a.valid_to IS NULL OR a.valid_to > now()) ORDER BY u.full_name`.execute(trx)).rows;
}

/** A salesperson's planned follow-ups due on or before a day: the Inbox shows them. */
export async function followUpsDue(trx: Trx, userId: string, today: string): Promise<number> {
  const r = await trx.selectFrom('sales_activity').select((e) => e.fn.countAll<string>().as('n')).where('owner_id', '=', userId).where('status', '=', 'PLANNED').where('due_on', '<=', today).executeTakeFirst();
  return Number(r?.n ?? 0);
}

@Injectable()
export class SalesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  // ---------------------------------------------------------------- what is checked on the way in

  private async salesperson(trx: Trx, userId: string) {
    if (!(await salespeople(trx)).some((x) => x.id === userId)) throw err(422, 'NOT_A_SALESPERSON', 'Only someone who works the sales pipeline can have it');
  }
  private async company(trx: Trx, cid: string | null | undefined) {
    if (!cid) return null;
    const c = await trx.selectFrom('company').select(['id', 'name', 'status']).where('id', '=', cid).executeTakeFirst();
    if (!c) throw err(422, 'REFERENCE_INVALID', 'No such account');
    return c;
  }
  private async property(trx: Trx, pid: string | null | undefined) {
    if (!pid) return null;
    const p = await trx.selectFrom('property').select(['id', 'name', 'currency', 'timezone']).where('id', '=', pid).executeTakeFirst();
    if (!p) throw err(422, 'REFERENCE_INVALID', 'No such branch');
    return p;
  }
  /** Today at the branch asked about, or else at the business's first branch. */
  private async today(trx: Trx, pid?: string) {
    const p = (pid ? await trx.selectFrom('property').select('timezone').where('id', '=', pid).executeTakeFirst() : undefined)
      ?? await trx.selectFrom('property').select('timezone').orderBy('created_at').executeTakeFirst();
    return dayIn(this.clock.now(), p?.timezone ?? 'Asia/Karachi');
  }
  private async leadRow(trx: Trx, lid: string, lock = false) {
    let q = trx.selectFrom('sales_lead').selectAll().where('id', '=', lid);
    if (lock) q = q.forUpdate();
    const l = await q.executeTakeFirst();
    if (!l) throw err(404, 'NOT_FOUND', 'Lead not found');
    return l;
  }
  private async oppRow(trx: Trx, oid: string, lock = false) {
    let q = trx.selectFrom('sales_opportunity').selectAll().where('id', '=', oid);
    if (lock) q = q.forUpdate();
    const o = await q.executeTakeFirst();
    if (!o) throw err(404, 'NOT_FOUND', 'Opportunity not found');
    return o;
  }
  private async activityRow(trx: Trx, aid: string) {
    const a = await trx.selectFrom('sales_activity').selectAll().where('id', '=', aid).forUpdate().executeTakeFirst();
    if (!a) throw err(404, 'NOT_FOUND', 'Activity not found');
    return a;
  }
  /** Once a lead is known to be an account, what was logged with the lead is the account's history too. */
  private async toAccount(trx: Trx, lid: string, companyId: string) {
    await trx.updateTable('sales_activity').set({ company_id: companyId, updated_at: sql<Date>`now()` as never }).where('lead_id', '=', lid).where('company_id', 'is', null).execute();
  }
  private same(v: number, want: number) { if (v !== want) throw err(409, 'VERSION_CONFLICT', 'Someone changed this in the meantime: look again'); }

  // ---------------------------------------------------------------- how they are shown

  private async leadsWhere(trx: Trx, where: (q: ReturnType<SalesService['leadBase']>) => ReturnType<SalesService['leadBase']>, today: string) {
    const rows = await where(this.leadBase(trx)).orderBy('l.created_at', 'desc').orderBy('l.updated_at', 'desc').limit(300).execute();
    return rows.map((r) => ({
      id: r.id, name: r.name, contactName: r.contact_name, phone: r.phone, email: r.email, source: r.source, status: r.status, note: r.note,
      property: r.property_id ? { id: r.property_id, name: r.property_name! } : null, company: r.company_id ? { id: r.company_id, name: r.company_name! } : null,
      owner: { id: r.owner_id, name: r.owner_name }, closedReason: r.closed_reason, closedAt: r.closed_at, opportunityId: r.opportunity_id,
      nextFollowUp: r.next_due, overdue: !!r.next_due && r.next_due < today, lastActivity: r.last_done, createdAt: r.created_at, version: r.version,
    }));
  }
  private leadBase(trx: Trx) {
    return trx.selectFrom('sales_lead as l').innerJoin('staff_user as u', 'u.id', 'l.owner_id').leftJoin('property as p', 'p.id', 'l.property_id').leftJoin('company as c', 'c.id', 'l.company_id')
      .selectAll('l').select(['u.full_name as owner_name', 'p.name as property_name', 'c.name as company_name'])
      .select(sql<string | null>`(SELECT min(a.due_on)::text FROM sales_activity a WHERE a.tenant_id = l.tenant_id AND a.lead_id = l.id AND a.status = 'PLANNED')`.as('next_due'))
      .select(sql<Date | null>`(SELECT max(a.done_at) FROM sales_activity a WHERE a.tenant_id = l.tenant_id AND a.lead_id = l.id AND a.status = 'DONE')`.as('last_done'));
  }
  private oppBase(trx: Trx) {
    return trx.selectFrom('sales_opportunity as o').innerJoin('staff_user as u', 'u.id', 'o.owner_id').innerJoin('property as p', 'p.id', 'o.property_id')
      .leftJoin('company as c', 'c.id', 'o.company_id').leftJoin('sales_lead as l', 'l.id', 'o.lead_id')
      .selectAll('o').select(['u.full_name as owner_name', 'p.name as property_name', 'c.name as company_name', 'l.name as lead_name', 'l.source as lead_source'])
      .select(sql<string | null>`(SELECT min(a.due_on)::text FROM sales_activity a WHERE a.tenant_id = o.tenant_id AND a.opportunity_id = o.id AND a.status = 'PLANNED')`.as('next_due'));
  }
  private async oppsWhere(trx: Trx, where: (q: ReturnType<SalesService['oppBase']>) => ReturnType<SalesService['oppBase']>, today: string, limit = 300) {
    const rows = await where(this.oppBase(trx)).orderBy('o.expected_on').orderBy('o.created_at').limit(limit).execute();
    return rows.map((r) => ({
      id: r.id, name: r.name, stage: r.stage, value: money(r.value_minor, r.currency), expectedOn: r.expected_on, roomNights: r.room_nights, note: r.note,
      property: { id: r.property_id, name: r.property_name }, company: r.company_id ? { id: r.company_id, name: r.company_name! } : null,
      lead: r.lead_id ? { id: r.lead_id, name: r.lead_name!, source: r.lead_source! } : null, owner: { id: r.owner_id, name: r.owner_name },
      lostReason: r.lost_reason, closedAt: r.closed_at, nextFollowUp: r.next_due, overdue: !!r.next_due && r.next_due < today,
      late: (OPEN_STAGES as readonly string[]).includes(r.stage) && r.expected_on < today, createdAt: r.created_at, version: r.version,
    }));
  }
  private async activitiesWhere(trx: Trx, where: (q: ReturnType<SalesService['activityBase']>) => ReturnType<SalesService['activityBase']>, today: string, planned: boolean) {
    let q = where(this.activityBase(trx));
    q = planned ? q.orderBy('a.due_on').orderBy('a.created_at') : q.orderBy(sql`coalesce(a.done_at, a.updated_at)`, 'desc').orderBy('a.created_at', 'desc');
    const rows = await q.limit(300).execute();
    return rows.map((r) => ({
      id: r.id, kind: r.kind, subject: r.subject, note: r.note, status: r.status, dueOn: r.due_on, doneAt: r.done_at, outcome: r.outcome, cancelledReason: r.cancelled_reason,
      owner: { id: r.owner_id, name: r.owner_name }, by: r.by_name, overdue: r.status === 'PLANNED' && !!r.due_on && r.due_on < today, dueToday: r.status === 'PLANNED' && r.due_on === today,
      company: r.company_id ? { id: r.company_id, name: r.company_name! } : null, lead: r.lead_id ? { id: r.lead_id, name: r.lead_name! } : null,
      opportunity: r.opportunity_id ? { id: r.opportunity_id, name: r.opportunity_name! } : null, createdAt: r.created_at, version: r.version,
    }));
  }
  private activityBase(trx: Trx) {
    return trx.selectFrom('sales_activity as a').innerJoin('staff_user as u', 'u.id', 'a.owner_id').innerJoin('staff_user as b', 'b.id', 'a.created_by')
      .leftJoin('company as c', 'c.id', 'a.company_id').leftJoin('sales_lead as l', 'l.id', 'a.lead_id').leftJoin('sales_opportunity as o', 'o.id', 'a.opportunity_id')
      .selectAll('a').select(['u.full_name as owner_name', 'b.full_name as by_name', 'c.name as company_name', 'l.name as lead_name', 'o.name as opportunity_name']);
  }

  // ---------------------------------------------------------------- people

  people() { return this.tdb.tx(async (trx) => ({ items: await salespeople(trx) })); }

  // ---------------------------------------------------------------- leads (20.01)

  leads(query: unknown) {
    const f = parse(LeadList, query);
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx); const who = ownerOf(f.owner);
      const items = await this.leadsWhere(trx, (q) => {
        if (f.status === 'OPEN') q = q.where('l.status', 'in', ['NEW', 'WORKING']); else if (f.status !== 'ALL') q = q.where('l.status', '=', f.status);
        if (who) q = q.where('l.owner_id', '=', who);
        if (f.q) { const like = `%${f.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`; q = q.where((e) => e.or([e('l.name', 'ilike', like), e('l.contact_name', 'ilike', like), e('l.phone', 'ilike', like), e('l.email', 'ilike', like)])); }
        return q;
      }, today);
      return { today, items };
    });
  }

  lead(lid: string) {
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx);
      const [l] = await this.leadsWhere(trx, (q) => q.where('l.id', '=', lid), today);
      if (!l) throw err(404, 'NOT_FOUND', 'Lead not found');
      const activities = await this.activitiesWhere(trx, (q) => q.where('a.lead_id', '=', lid), today, false);
      return { ...l, activities };
    });
  }

  addLead(body: unknown) {
    const i = parse(AddLead, body);
    return this.tdb.tx(async (trx) => {
      const ownerId = i.ownerId ?? me(); await this.salesperson(trx, ownerId);
      await this.property(trx, i.propertyId); await this.company(trx, i.companyId);
      const l = await trx.insertInto('sales_lead').values({
        tenant_id: currentTenant().tenantId, name: i.name, contact_name: i.contactName, phone: i.phone, email: i.email, source: i.source, property_id: i.propertyId ?? null,
        company_id: i.companyId ?? null, owner_id: ownerId, note: i.note, created_by: me(), created_at: new Date(this.clock.now()),
      }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.lead.add', resourceType: 'sales_lead', resourceId: l.id, propertyId: l.property_id ?? undefined, after: { name: l.name, source: l.source, ownerId, companyId: l.company_id } });
      return { id: l.id, status: l.status, version: l.version };
    });
  }

  editLead(lid: string, body: unknown) {
    const i = parse(EditLead, body) as Partial<z.infer<typeof AddLead>> & { version: number };
    return this.tdb.tx(async (trx) => {
      const l = await this.leadRow(trx, lid, true); this.same(l.version, i.version);
      if (l.status === 'QUALIFIED' || l.status === 'DISQUALIFIED') throw err(409, 'LEAD_CLOSED', 'This lead is closed: reopen it first, or work its opportunity');
      if (i.ownerId) await this.salesperson(trx, i.ownerId);
      if (i.propertyId) await this.property(trx, i.propertyId);
      if (i.companyId) await this.company(trx, i.companyId);
      const set: Record<string, unknown> = {};
      const map: Record<string, string> = { name: 'name', contactName: 'contact_name', phone: 'phone', email: 'email', source: 'source', propertyId: 'property_id', companyId: 'company_id', ownerId: 'owner_id', note: 'note' };
      for (const [k, col] of Object.entries(map)) if ((i as Record<string, unknown>)[k] !== undefined) set[col] = (i as Record<string, unknown>)[k] ?? null;
      if (set.name === null || set.source === null || set.owner_id === null) throw err(400, 'VALIDATION_FAILED', 'A lead keeps its name, source and salesperson');
      const n = await trx.updateTable('sales_lead').set({ ...set, ...bump(l.version) }).where('id', '=', lid).returningAll().executeTakeFirstOrThrow();
      if (n.company_id && n.company_id !== l.company_id) await this.toAccount(trx, lid, n.company_id);
      await this.audit.record(trx, { action: 'sales.lead.update', resourceType: 'sales_lead', resourceId: lid, propertyId: n.property_id ?? undefined, before: pick(l, Object.keys(set)), after: pick(n, Object.keys(set)) });
      return { id: lid, status: n.status, version: n.version };
    });
  }

  /** The lead is worth working: it becomes an opportunity for a branch, and the lead is closed as qualified. */
  qualify(lid: string, body: unknown) {
    const i = parse(Qualify, body);
    return this.tdb.tx(async (trx) => {
      const l = await this.leadRow(trx, lid, true); this.same(l.version, i.version);
      if (l.status === 'QUALIFIED' || l.status === 'DISQUALIFIED') throw err(409, 'LEAD_CLOSED', 'This lead is closed already');
      const p = await this.property(trx, i.propertyId ?? l.property_id);
      if (!p) throw err(422, 'VALIDATION_FAILED', 'Say which branch the business is for');
      const companyId = i.companyId === undefined ? l.company_id : i.companyId; await this.company(trx, companyId);
      const o = await trx.insertInto('sales_opportunity').values({
        tenant_id: currentTenant().tenantId, property_id: p.id, name: i.name ?? l.name, company_id: companyId, lead_id: l.id, owner_id: l.owner_id,
        value_minor: Money.parse(i.value, p.currency).minor.toString(), currency: p.currency, expected_on: i.expectedOn, room_nights: i.roomNights ?? null, note: l.note, created_by: me(), created_at: new Date(this.clock.now()),
      }).returningAll().executeTakeFirstOrThrow();
      const n = await trx.updateTable('sales_lead').set({ status: 'QUALIFIED', opportunity_id: o.id, company_id: companyId, property_id: p.id, closed_at: new Date(this.clock.now()), ...bump(l.version) })
        .where('id', '=', lid).returning(['version']).executeTakeFirstOrThrow();
      if (companyId) await this.toAccount(trx, lid, companyId);
      await this.audit.record(trx, { action: 'sales.lead.qualify', resourceType: 'sales_lead', resourceId: lid, propertyId: p.id, after: { opportunityId: o.id, value: i.value, currency: p.currency, expectedOn: i.expectedOn } });
      return { leadId: lid, leadVersion: n.version, opportunityId: o.id };
    });
  }

  disqualify(lid: string, body: unknown) {
    const i = parse(Disqualify, body);
    return this.tdb.tx(async (trx) => {
      const l = await this.leadRow(trx, lid, true); this.same(l.version, i.version);
      if (l.status === 'QUALIFIED' || l.status === 'DISQUALIFIED') throw err(409, 'LEAD_CLOSED', 'This lead is closed already');
      const n = await trx.updateTable('sales_lead').set({ status: 'DISQUALIFIED', closed_reason: i.reason, closed_at: new Date(this.clock.now()), ...bump(l.version) }).where('id', '=', lid).returning(['version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.lead.disqualify', resourceType: 'sales_lead', resourceId: lid, propertyId: l.property_id ?? undefined, note: i.reason });
      return { id: lid, status: 'DISQUALIFIED', version: n.version };
    });
  }

  /** A lead closed as not worth working is worth another look after all. A qualified one is worked as its opportunity. */
  reopen(lid: string, body: unknown) {
    const i = parse(Reopen, body);
    return this.tdb.tx(async (trx) => {
      const l = await this.leadRow(trx, lid, true); this.same(l.version, i.version);
      if (l.status !== 'DISQUALIFIED') throw err(409, 'NOT_DISQUALIFIED', 'Only a lead closed as not worth working can be reopened');
      const n = await trx.updateTable('sales_lead').set({ status: 'WORKING', closed_reason: null, closed_at: null, ...bump(l.version) }).where('id', '=', lid).returning(['version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.lead.reopen', resourceType: 'sales_lead', resourceId: lid, propertyId: l.property_id ?? undefined, before: { closedReason: l.closed_reason } });
      return { id: lid, status: 'WORKING', version: n.version };
    });
  }

  // ---------------------------------------------------------------- opportunities (20.02) and the board (20.09)

  opportunities(query: unknown) {
    const f = parse(OppList, query);
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx, f.propertyId); const who = ownerOf(f.owner);
      const items = await this.oppsWhere(trx, (q) => {
        if (f.stage === 'OPEN') q = q.where('o.stage', 'in', [...OPEN_STAGES]); else if (f.stage !== 'ALL') q = q.where('o.stage', '=', f.stage);
        if (who) q = q.where('o.owner_id', '=', who);
        if (f.propertyId) q = q.where('o.property_id', '=', f.propertyId);
        if (f.q) { const like = `%${f.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`; q = q.where((e) => e.or([e('o.name', 'ilike', like), e('c.name', 'ilike', like)])); }
        return q;
      }, today);
      return { today, items };
    });
  }

  opportunity(oid: string) {
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx);
      const [o] = await this.oppsWhere(trx, (q) => q.where('o.id', '=', oid), today);
      if (!o) throw err(404, 'NOT_FOUND', 'Opportunity not found');
      const activities = await this.activitiesWhere(trx, (q) => q.where((e) => e.or([e('a.opportunity_id', '=', oid), ...(o.lead ? [e('a.lead_id', '=', o.lead.id)] : [])])), today, false);
      return { ...o, activities };
    });
  }

  /** The board: open business by stage, with what each stage is worth, and what was won or lost in the last 90 days. */
  board(query: unknown) {
    const f = parse(Board, query);
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx, f.propertyId); const who = ownerOf(f.owner);
      const items = await this.oppsWhere(trx, (q) => {
        q = q.where((e) => e.or([e('o.stage', 'in', [...OPEN_STAGES]), e('o.closed_at', '>=', sql<Date>`now() - make_interval(days => ${RECENT_DAYS})`)]));
        if (who) q = q.where('o.owner_id', '=', who);
        if (f.propertyId) q = q.where('o.property_id', '=', f.propertyId);
        return q;
      }, today, 1000);
      const stages = STAGES.map((stage) => {
        const here = items.filter((x) => x.stage === stage);
        const sums = new Map<string, bigint>();
        for (const x of here) sums.set(x.value.currency, (sums.get(x.value.currency) ?? 0n) + Money.parse(x.value.amount, x.value.currency).minor);
        return { stage, count: here.length, worth: [...sums].map(([cur, v]) => money(v, cur)), items: here };
      });
      return { today, recentDays: RECENT_DAYS, stages };
    });
  }

  addOpportunity(body: unknown) {
    const i = parse(AddOpportunity, body);
    return this.tdb.tx(async (trx) => {
      const ownerId = i.ownerId ?? me(); await this.salesperson(trx, ownerId);
      const p = (await this.property(trx, i.propertyId))!; await this.company(trx, i.companyId);
      const o = await trx.insertInto('sales_opportunity').values({
        tenant_id: currentTenant().tenantId, property_id: p.id, name: i.name, company_id: i.companyId ?? null, owner_id: ownerId, value_minor: Money.parse(i.value, p.currency).minor.toString(),
        currency: p.currency, expected_on: i.expectedOn, room_nights: i.roomNights ?? null, note: i.note, created_by: me(), created_at: new Date(this.clock.now()),
      }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.opportunity.add', resourceType: 'sales_opportunity', resourceId: o.id, propertyId: p.id, after: { name: o.name, value: i.value, currency: p.currency, expectedOn: i.expectedOn, ownerId } });
      return { id: o.id, stage: o.stage, version: o.version };
    });
  }

  editOpportunity(oid: string, body: unknown) {
    const i = parse(EditOpportunity, body);
    return this.tdb.tx(async (trx) => {
      const o = await this.oppRow(trx, oid, true); this.same(o.version, i.version);
      if (i.ownerId) await this.salesperson(trx, i.ownerId);
      if (i.companyId) await this.company(trx, i.companyId);
      const set: Record<string, unknown> = {};
      if (i.name !== undefined) set.name = i.name;
      if (i.companyId !== undefined) set.company_id = i.companyId;
      if (i.ownerId !== undefined) set.owner_id = i.ownerId;
      if (i.value !== undefined) set.value_minor = Money.parse(i.value, o.currency).minor.toString();
      if (i.expectedOn !== undefined) set.expected_on = i.expectedOn;
      if (i.roomNights !== undefined) set.room_nights = i.roomNights;
      if (i.note !== undefined) set.note = i.note;
      const n = await trx.updateTable('sales_opportunity').set({ ...set, ...bump(o.version) }).where('id', '=', oid).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.opportunity.update', resourceType: 'sales_opportunity', resourceId: oid, propertyId: o.property_id, before: pick(o, Object.keys(set)), after: pick(n, Object.keys(set)) });
      return { id: oid, stage: n.stage, version: n.version };
    });
  }

  /** Along the pipeline, or back: won and lost close it (lost says why); moving it back to an open stage reopens it. */
  moveStage(oid: string, body: unknown) {
    const i = parse(MoveStage, body);
    return this.tdb.tx(async (trx) => {
      const o = await this.oppRow(trx, oid, true); this.same(o.version, i.version);
      if (o.stage === i.stage) throw err(409, 'SAME_STAGE', 'It is at that stage already');
      const closing = i.stage === 'WON' || i.stage === 'LOST';
      const n = await trx.updateTable('sales_opportunity').set({ stage: i.stage, lost_reason: i.stage === 'LOST' ? i.reason! : null, closed_at: closing ? new Date(this.clock.now()) : null, ...bump(o.version) })
        .where('id', '=', oid).returning(['version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: closing ? (i.stage === 'WON' ? 'sales.opportunity.won' : 'sales.opportunity.lost') : 'sales.opportunity.stage', resourceType: 'sales_opportunity', resourceId: oid,
        propertyId: o.property_id, before: { stage: o.stage }, after: { stage: i.stage }, note: i.reason });
      return { id: oid, stage: i.stage, version: n.version };
    });
  }

  // ---------------------------------------------------------------- activities (20.04) and follow-ups (20.05)

  activities(query: unknown) {
    const f = parse(ActivityList, query);
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx, f.propertyId);
      const who = f.companyId || f.leadId || f.opportunityId ? (f.owner === 'me' ? null : ownerOf(f.owner)) : ownerOf(f.owner);   // about one account, lead or opportunity: everybody's, unless asked
      const items = await this.activitiesWhere(trx, (q) => {
        if (f.status !== 'ALL') q = q.where('a.status', '=', f.status);
        if (who) q = q.where('a.owner_id', '=', who);
        if (f.companyId) q = q.where('a.company_id', '=', f.companyId);
        if (f.leadId) q = q.where('a.lead_id', '=', f.leadId);
        if (f.opportunityId) q = q.where('a.opportunity_id', '=', f.opportunityId);
        return q;
      }, today, f.status === 'PLANNED');
      return { today, items };
    });
  }

  addActivity(body: unknown) {
    const i = parse(AddActivity, body);
    return this.tdb.tx(async (trx) => {
      const ownerId = i.ownerId ?? me(); await this.salesperson(trx, ownerId);
      const lead = i.leadId ? await this.leadRow(trx, i.leadId, true) : null;
      const opp = i.opportunityId ? await this.oppRow(trx, i.opportunityId) : null;
      const fromThem = opp?.company_id ?? lead?.company_id ?? null;
      if (i.companyId && fromThem && i.companyId !== fromThem) throw err(422, 'VALIDATION_FAILED', 'That lead or opportunity is with another account');
      const companyId = i.companyId ?? fromThem; await this.company(trx, companyId);
      const leadId = lead?.id ?? opp?.lead_id ?? null;
      const planned = !!i.dueOn;
      const a = await trx.insertInto('sales_activity').values({
        tenant_id: currentTenant().tenantId, kind: i.kind, subject: i.subject, note: i.note, company_id: companyId, lead_id: leadId, opportunity_id: opp?.id ?? null, owner_id: ownerId,
        status: planned ? 'PLANNED' : 'DONE', due_on: i.dueOn ?? null, done_at: planned ? null : new Date(this.clock.now()), outcome: i.outcome, created_by: me(),
      }).returningAll().executeTakeFirstOrThrow();
      if (lead && lead.status === 'NEW') await trx.updateTable('sales_lead').set({ status: 'WORKING', ...bump(lead.version) }).where('id', '=', lead.id).execute();   // somebody is on it
      await this.audit.record(trx, { action: planned ? 'sales.activity.plan' : 'sales.activity.log', resourceType: 'sales_activity', resourceId: a.id, propertyId: opp?.property_id ?? lead?.property_id ?? undefined,
        after: { kind: a.kind, subject: a.subject, ownerId, dueOn: i.dueOn ?? null, companyId, leadId, opportunityId: opp?.id ?? null } });
      return { id: a.id, status: a.status, version: a.version };
    });
  }

  /** A follow-up moved to another day or another salesperson, or reworded. Only one still planned. */
  editActivity(aid: string, body: unknown) {
    const i = parse(EditActivity, body);
    return this.tdb.tx(async (trx) => {
      const a = await this.activityRow(trx, aid); this.same(a.version, i.version);
      if (a.status !== 'PLANNED') throw err(409, 'NOT_PLANNED', 'Only a planned activity can be changed');
      if (i.ownerId) await this.salesperson(trx, i.ownerId);
      const set: Record<string, unknown> = {};
      if (i.subject !== undefined) set.subject = i.subject;
      if (i.note !== undefined) set.note = i.note;
      if (i.dueOn !== undefined) set.due_on = i.dueOn;
      if (i.ownerId !== undefined) set.owner_id = i.ownerId;
      const n = await trx.updateTable('sales_activity').set({ ...set, ...bump(a.version) }).where('id', '=', aid).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.activity.update', resourceType: 'sales_activity', resourceId: aid, before: pick(a, Object.keys(set)), after: pick(n, Object.keys(set)) });
      return { id: aid, status: n.status, version: n.version };
    });
  }

  doneActivity(aid: string, body: unknown) {
    const i = parse(DoneActivity, body);
    return this.tdb.tx(async (trx) => {
      const a = await this.activityRow(trx, aid); this.same(a.version, i.version);
      if (a.status !== 'PLANNED') throw err(409, 'NOT_PLANNED', 'This activity is not waiting to be done');
      const n = await trx.updateTable('sales_activity').set({ status: 'DONE', done_at: new Date(this.clock.now()), outcome: i.outcome, ...bump(a.version) }).where('id', '=', aid).returning(['version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.activity.done', resourceType: 'sales_activity', resourceId: aid, after: { outcome: i.outcome } });
      return { id: aid, status: 'DONE', version: n.version };
    });
  }

  cancelActivity(aid: string, body: unknown) {
    const i = parse(CancelActivity, body);
    return this.tdb.tx(async (trx) => {
      const a = await this.activityRow(trx, aid); this.same(a.version, i.version);
      if (a.status !== 'PLANNED') throw err(409, 'NOT_PLANNED', 'Only a planned activity can be called off');
      const n = await trx.updateTable('sales_activity').set({ status: 'CANCELLED', cancelled_reason: i.reason, ...bump(a.version) }).where('id', '=', aid).returning(['version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.activity.cancel', resourceType: 'sales_activity', resourceId: aid, note: i.reason });
      return { id: aid, status: 'CANCELLED', version: n.version };
    });
  }

  // ---------------------------------------------------------------- one account's sales

  account(cid: string) {
    return this.tdb.tx(async (trx) => {
      const row = await trx.selectFrom('company as co').leftJoin('staff_user as u', (j) => j.onRef('u.tenant_id', '=', 'co.tenant_id').onRef('u.id', '=', 'co.sales_owner_id'))
        .select(['co.id', 'co.name', 'u.id as owner_id', 'u.full_name as owner_name']).where('co.id', '=', cid).executeTakeFirst();
      if (!row) throw err(404, 'NOT_FOUND', 'Account not found');
      const c = { id: row.id, name: row.name, salesOwner: row.owner_id ? { id: row.owner_id, name: row.owner_name } : null };
      const today = await this.today(trx);
      const opportunities = await this.oppsWhere(trx, (q) => q.where('o.company_id', '=', cid), today);
      const leads = await this.leadsWhere(trx, (q) => q.where('l.company_id', '=', cid).where('l.status', 'in', ['NEW', 'WORKING']), today);
      const planned = await this.activitiesWhere(trx, (q) => q.where('a.company_id', '=', cid).where('a.status', '=', 'PLANNED'), today, true);
      const done = await this.activitiesWhere(trx, (q) => q.where('a.company_id', '=', cid).where('a.status', '<>', 'PLANNED'), today, false);
      return { company: c, today, opportunities, leads, planned, activities: done.slice(0, 50) };
    });
  }
}

const pick = (row: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));

@Controller('v1/sales')
export class SalesController {
  constructor(@Inject(SalesService) private readonly svc: SalesService) {}

  @Get('people') @RequirePermission('sales.view', ANY) people() { return this.svc.people(); }

  @Get('leads') @RequirePermission('sales.view', ANY) leads(@Query() q: unknown) { return this.svc.leads(q); }
  @Post('leads') @RequirePermission('sales.manage', ANY) addLead(@Body() b: unknown) { return this.svc.addLead(b); }
  @Get('leads/:id') @RequirePermission('sales.view', ANY) lead(@Param('id', uuid()) id: string) { return this.svc.lead(id); }
  @Patch('leads/:id') @RequirePermission('sales.manage', ANY) editLead(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editLead(id, b); }
  @Post('leads/:id/qualify') @RequirePermission('sales.manage', ANY) qualify(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.qualify(id, b); }
  @Post('leads/:id/disqualify') @RequirePermission('sales.manage', ANY) @HttpCode(200) disqualify(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.disqualify(id, b); }
  @Post('leads/:id/reopen') @RequirePermission('sales.manage', ANY) @HttpCode(200) reopen(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.reopen(id, b); }

  @Get('pipeline') @RequirePermission('sales.view', ANY) board(@Query() q: unknown) { return this.svc.board(q); }
  @Get('opportunities') @RequirePermission('sales.view', ANY) opportunities(@Query() q: unknown) { return this.svc.opportunities(q); }
  @Post('opportunities') @RequirePermission('sales.manage', ANY) addOpportunity(@Body() b: unknown) { return this.svc.addOpportunity(b); }
  @Get('opportunities/:id') @RequirePermission('sales.view', ANY) opportunity(@Param('id', uuid()) id: string) { return this.svc.opportunity(id); }
  @Patch('opportunities/:id') @RequirePermission('sales.manage', ANY) editOpportunity(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editOpportunity(id, b); }
  @Post('opportunities/:id/stage') @RequirePermission('sales.manage', ANY) @HttpCode(200) moveStage(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.moveStage(id, b); }

  @Get('activities') @RequirePermission('sales.view', ANY) activities(@Query() q: unknown) { return this.svc.activities(q); }
  @Post('activities') @RequirePermission('sales.manage', ANY) addActivity(@Body() b: unknown) { return this.svc.addActivity(b); }
  @Patch('activities/:id') @RequirePermission('sales.manage', ANY) editActivity(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editActivity(id, b); }
  @Post('activities/:id/done') @RequirePermission('sales.manage', ANY) @HttpCode(200) done(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.doneActivity(id, b); }
  @Post('activities/:id/cancel') @RequirePermission('sales.manage', ANY) @HttpCode(200) cancel(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.cancelActivity(id, b); }

  @Get('accounts/:companyId') @RequirePermission('sales.view', ANY) account(@Param('companyId', uuid()) id: string) { return this.svc.account(id); }
}
