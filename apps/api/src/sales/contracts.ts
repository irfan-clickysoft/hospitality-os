import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService } from '../media/media.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { dayIn, salespeople } from './sales.js';

/**
 * Contracts with companies (Phase 2 D10 slice 2, docs/opera-gap-analysis/03-phase-2-plan.md#d10, register 20.08). A contract is the agreement
 * with one company account: the dates it is valid between, one branch or every branch, the room nights it commits to and its terms, linked if
 * wanted to the rate proposal and the opportunity it came from.
 *   - It is drafted, sent, then signed: signing records the day, who signed for the company, and a copy of the signed paper (PDF or picture),
 *     kept privately and opened only by people who may see sales.
 *   - A set number of days before it ends (the notice), it is due for renewal: its salesperson sees it in their Inbox and on the Contracts list
 *     until they renew it (a new draft that starts the day after) or end it with a reason (lost, or let lapse).
 *   - Nothing is removed: a contract that ends early says why.
 * Each company account can also have the salesperson who looks after it; the production report counts the stays booked for their accounts.
 */

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
const me = () => currentTenant().actorId!;
const MAX_DAYS = 5 * 366;

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2027-03-15').refine((x) => !Number.isNaN(Date.parse(`${x}T00:00:00Z`)) && new Date(`${x}T00:00:00Z`).toISOString().slice(0, 10) === x, 'Not a real date');
const id = z.string().uuid();
const version = z.number().int().positive();
const terms = z.string().trim().max(4000).nullish().transform((x) => x || null);

const Fields = {
  companyId: id, propertyId: id.nullish(), ownerId: id.optional(), title: text(2, 160), validFrom: day, validTo: day,
  noticeDays: z.number().int().min(0).max(365).default(60), roomNights: z.number().int().min(1).max(100000).nullish(), terms,
  rateProposalId: id.nullish(), opportunityId: id.nullish(),
};
export const AddContract = z.object(Fields).strict();
export const EditContract = z.object({
  propertyId: id.nullish(), ownerId: id.optional(), title: text(2, 160).optional(), validFrom: day.optional(), validTo: day.optional(),
  noticeDays: z.number().int().min(0).max(365).optional(), roomNights: z.number().int().min(1).max(100000).nullish(), terms: terms.optional(),
  rateProposalId: id.nullish(), opportunityId: id.nullish(), version,
}).strict();
export const SendContract = z.object({ version }).strict();
export const Sign = z.object({ signedOn: day, signedBy: text(2, 160), version: z.coerce.number().int().positive() }).strict();
export const Renew = z.object({ title: text(2, 160).optional(), validFrom: day.optional(), validTo: day.optional(), version }).strict();
export const EndContract = z.object({ reason: text(3, 300), version }).strict();
export const ContractList = z.object({
  state: z.enum(['CURRENT', 'RENEWAL', 'ALL']).default('CURRENT'),
  owner: z.union([z.literal('me'), z.literal('all'), id]).default('all'), companyId: id.optional(),
}).strict();
export const AccountOwner = z.object({ ownerId: id.nullable() }).strict();

export const addDays = (d: string, n: number) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const between = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const number = (seq: number) => `CT-${String(seq).padStart(4, '0')}`;

/** A signed contract is due for renewal from its notice day until it is renewed or ended (an expired one stays due until someone decides). */
const due = (today: string) => sql<boolean>`(c.status = 'SIGNED' AND c.valid_to - c.notice_days <= ${today}::date AND NOT EXISTS (
  SELECT 1 FROM sales_contract x WHERE x.tenant_id = c.tenant_id AND x.renewed_from_id = c.id AND x.status <> 'ENDED'))`;

/** A salesperson's contracts due for renewal: the Inbox shows them. */
export async function renewalsDue(trx: Trx, userId: string, today: string): Promise<number> {
  const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM sales_contract c WHERE c.owner_id = ${userId} AND ${due(today)}`.execute(trx);
  return r.rows[0]?.n ?? 0;
}

interface Raw {
  id: string; seq: number; title: string; company_id: string; company_name: string; property_id: string | null; property_name: string | null; owner_id: string; owner_name: string;
  valid_from: string; valid_to: string; notice_days: number; room_nights: number | null; terms: string | null; status: 'DRAFT' | 'SENT' | 'SIGNED' | 'ENDED';
  sent_at: Date | null; signed_on: string | null; signed_by_name: string | null; signed_file_name: string | null; signed_file_type: string | null; signed_file_size: string | null;
  signed_recorded_at: Date | null; signed_recorded_name: string | null; ended_reason: string | null; ended_at: Date | null;
  renewed_from_id: string | null; renewed_from_seq: number | null; renewal_id: string | null; renewal_seq: number | null; renewal_status: string | null;
  rate_proposal_id: string | null; proposal_number: string | null; opportunity_id: string | null; opportunity_name: string | null; version: number; created_at: Date;
  renewal_due: boolean; nights_booked: number;
}

@Injectable()
export class ContractsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(MediaService) private readonly media: MediaService) {}

  private async today(trx: Trx) {
    const p = await trx.selectFrom('property').select('timezone').orderBy('created_at').executeTakeFirst();
    return dayIn(this.clock.now(), p?.timezone ?? 'Asia/Karachi');
  }
  private async salesperson(trx: Trx, userId: string) {
    if (!(await salespeople(trx)).some((x) => x.id === userId)) throw err(422, 'NOT_A_SALESPERSON', 'Only someone who works the sales pipeline can have it');
  }
  /** The links must exist, and a proposal or an opportunity made for another company cannot be put on this one's contract. */
  private async links(trx: Trx, companyId: string, propertyId: string | null | undefined, proposalId: string | null | undefined, oppId: string | null | undefined) {
    const c = await trx.selectFrom('company').select(['id', 'status']).where('id', '=', companyId).executeTakeFirst();
    if (!c) throw err(422, 'REFERENCE_INVALID', 'No such account');
    if (propertyId && !(await trx.selectFrom('property').select('id').where('id', '=', propertyId).executeTakeFirst())) throw err(422, 'REFERENCE_INVALID', 'No such branch');
    if (proposalId) {
      const p = await trx.selectFrom('rate_proposal').select(['company_id']).where('id', '=', proposalId).executeTakeFirst();
      if (!p || (p.company_id && p.company_id !== companyId)) throw err(422, 'REFERENCE_INVALID', 'That rate proposal is not for this company');
    }
    if (oppId) {
      const o = await trx.selectFrom('sales_opportunity').select(['company_id']).where('id', '=', oppId).executeTakeFirst();
      if (!o || (o.company_id && o.company_id !== companyId)) throw err(422, 'REFERENCE_INVALID', 'That opportunity is not for this company');
    }
    return c;
  }
  private dates(from: string, to: string) {
    if (to < from) throw err(400, 'VALIDATION_FAILED', 'The contract cannot end before it starts');
    if (between(from, to) > MAX_DAYS) throw err(400, 'VALIDATION_FAILED', 'A contract can run for at most five years');
  }
  private async row(trx: Trx, cid: string) {
    const c = await trx.selectFrom('sales_contract').selectAll().where('id', '=', cid).forUpdate().executeTakeFirst();
    if (!c) throw err(404, 'NOT_FOUND', 'Contract not found');
    return c;
  }
  private static fresh(c: { version: number }, v: number) { if (c.version !== v) throw err(409, 'VERSION_CONFLICT', 'Someone else changed this contract; open it again'); }

  private async rows(trx: Trx, today: string, where: RawBuilder<unknown>[], order: RawBuilder<unknown>) {
    const r = await sql<Raw>`
      SELECT c.id, c.seq, c.title, c.company_id, co.name AS company_name, c.property_id, p.name AS property_name, c.owner_id, u.full_name AS owner_name,
        c.valid_from::text AS valid_from, c.valid_to::text AS valid_to, c.notice_days, c.room_nights, c.terms, c.status, c.sent_at, c.signed_on::text AS signed_on, c.signed_by_name,
        c.signed_file_name, c.signed_file_type, c.signed_file_size::text AS signed_file_size, c.signed_recorded_at, sr.full_name AS signed_recorded_name, c.ended_reason, c.ended_at,
        c.renewed_from_id, f.seq AS renewed_from_seq, nx.id AS renewal_id, nx.seq AS renewal_seq, nx.status AS renewal_status,
        c.rate_proposal_id, rp.number AS proposal_number, c.opportunity_id, o.name AS opportunity_name, c.version, c.created_at, ${due(today)} AS renewal_due,
        (SELECT count(*)::int FROM stay_night n JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
          WHERE n.tenant_id = c.tenant_id AND r.company_id = c.company_id AND (c.property_id IS NULL OR n.property_id = c.property_id)
            AND n.business_date BETWEEN c.valid_from AND c.valid_to AND l.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')) AS nights_booked
      FROM sales_contract c JOIN company co ON co.tenant_id = c.tenant_id AND co.id = c.company_id
        LEFT JOIN property p ON p.tenant_id = c.tenant_id AND p.id = c.property_id
        JOIN staff_user u ON u.tenant_id = c.tenant_id AND u.id = c.owner_id
        LEFT JOIN staff_user sr ON sr.tenant_id = c.tenant_id AND sr.id = c.signed_recorded_by
        LEFT JOIN sales_contract f ON f.tenant_id = c.tenant_id AND f.id = c.renewed_from_id
        LEFT JOIN LATERAL (SELECT x.id, x.seq, x.status FROM sales_contract x WHERE x.tenant_id = c.tenant_id AND x.renewed_from_id = c.id AND x.status <> 'ENDED' ORDER BY x.created_at DESC LIMIT 1) nx ON true
        LEFT JOIN rate_proposal rp ON rp.tenant_id = c.tenant_id AND rp.id = c.rate_proposal_id
        LEFT JOIN sales_opportunity o ON o.tenant_id = c.tenant_id AND o.id = c.opportunity_id
      WHERE ${sql.join(where.length ? where : [sql`true`], sql` AND `)} ORDER BY ${order} LIMIT 500`.execute(trx);
    return r.rows.map((c) => this.shape(c, today));
  }
  private shape(c: Raw, today: string) {
    const state = c.status !== 'SIGNED' ? c.status : today < c.valid_from ? 'UPCOMING' : today > c.valid_to ? 'EXPIRED' : 'IN_FORCE';
    return {
      id: c.id, number: number(c.seq), title: c.title, company: { id: c.company_id, name: c.company_name }, property: c.property_id ? { id: c.property_id, name: c.property_name } : null,
      owner: { id: c.owner_id, name: c.owner_name }, validFrom: c.valid_from, validTo: c.valid_to, noticeDays: c.notice_days, renewBy: addDays(c.valid_to, -c.notice_days),
      daysLeft: c.status === 'SIGNED' && today <= c.valid_to ? between(today, c.valid_to) : null, roomNights: c.room_nights, nightsBooked: c.nights_booked, terms: c.terms,
      status: c.status, state, renewalDue: c.renewal_due, sentAt: c.sent_at,
      signed: c.signed_on ? { on: c.signed_on, by: c.signed_by_name, fileName: c.signed_file_name, contentType: c.signed_file_type, sizeBytes: Number(c.signed_file_size), recordedBy: c.signed_recorded_name, recordedAt: c.signed_recorded_at } : null,
      ended: c.ended_at ? { reason: c.ended_reason, at: c.ended_at } : null,
      renewedFrom: c.renewed_from_id ? { id: c.renewed_from_id, number: number(c.renewed_from_seq!) } : null,
      renewal: c.renewal_id ? { id: c.renewal_id, number: number(c.renewal_seq!), status: c.renewal_status } : null,
      rateProposal: c.rate_proposal_id ? { id: c.rate_proposal_id, number: c.proposal_number } : null, opportunity: c.opportunity_id ? { id: c.opportunity_id, name: c.opportunity_name } : null,
      version: c.version, createdAt: c.created_at,
    };
  }
  private async one(trx: Trx, cid: string) {
    const [c] = await this.rows(trx, await this.today(trx), [sql`c.id = ${cid}`], sql`c.seq`);
    if (!c) throw err(404, 'NOT_FOUND', 'Contract not found');
    return c;
  }

  list(query: unknown) {
    const q = parse(ContractList, query);
    return this.tdb.tx(async (trx) => {
      const today = await this.today(trx);
      const where: RawBuilder<unknown>[] = [];
      const owner = q.owner === 'me' ? me() : q.owner === 'all' ? null : q.owner;
      if (owner) where.push(sql`c.owner_id = ${owner}`);
      if (q.companyId) where.push(sql`c.company_id = ${q.companyId}`);
      if (q.state === 'RENEWAL') where.push(due(today));
      // current: everything not ended, except a signed contract that has run out and already has its renewal
      if (q.state === 'CURRENT') where.push(sql`c.status <> 'ENDED' AND (c.status <> 'SIGNED' OR c.valid_to >= ${today}::date OR ${due(today)})`);
      const items = await this.rows(trx, today, where, q.state === 'ALL' ? sql`c.valid_to DESC, c.seq DESC` : sql`${due(today)} DESC, c.valid_to, c.seq`);
      return { today, items };
    });
  }
  get(cid: string) { return this.tdb.tx((trx) => this.one(trx, cid)); }

  add(body: unknown) {
    const b = parse(AddContract, body);
    return this.tdb.tx(async (trx) => {
      this.dates(b.validFrom, b.validTo);
      const co = await this.links(trx, b.companyId, b.propertyId, b.rateProposalId, b.opportunityId);
      if (co.status === 'ARCHIVED') throw err(409, 'ACCOUNT_ARCHIVED', 'This account is archived; restore it before making a contract');
      const owner = b.ownerId ?? me(); await this.salesperson(trx, owner);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${currentTenant().tenantId + ':sales_contract'}, 0))`.execute(trx);
      const seq = Number((await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM sales_contract`.execute(trx)).rows[0]!.n);
      const c = await trx.insertInto('sales_contract').values({
        tenant_id: currentTenant().tenantId, seq, company_id: b.companyId, property_id: b.propertyId ?? null, owner_id: owner, title: b.title, valid_from: b.validFrom, valid_to: b.validTo,
        notice_days: b.noticeDays, room_nights: b.roomNights ?? null, terms: b.terms, rate_proposal_id: b.rateProposalId ?? null, opportunity_id: b.opportunityId ?? null, created_by: me(),
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.contract.add', resourceType: 'sales_contract', resourceId: c.id, propertyId: b.propertyId ?? undefined, after: { number: number(seq), companyId: b.companyId, validFrom: b.validFrom, validTo: b.validTo, ownerId: owner } });
      return this.one(trx, c.id);
    });
  }

  /** Before it is signed anything can be changed; once signed only who looks after it and when the renewal reminder starts. */
  edit(cid: string, body: unknown) {
    const b = parse(EditContract, body);
    return this.tdb.tx(async (trx) => {
      const c = await this.row(trx, cid); ContractsService.fresh(c, b.version);
      if (c.status === 'ENDED') throw err(409, 'CONTRACT_ENDED', 'This contract has ended; it can no longer be changed');
      const terms = ['propertyId', 'title', 'validFrom', 'validTo', 'roomNights', 'terms', 'rateProposalId', 'opportunityId'] as const;
      if (c.status === 'SIGNED' && terms.some((k) => b[k] !== undefined)) throw err(409, 'CONTRACT_SIGNED', 'A signed contract cannot be changed; renew it or end it');
      const from = b.validFrom ?? c.valid_from, to = b.validTo ?? c.valid_to; this.dates(from, to);
      await this.links(trx, c.company_id, b.propertyId, b.rateProposalId, b.opportunityId);
      if (b.ownerId) await this.salesperson(trx, b.ownerId);
      const set: Record<string, unknown> = {};
      if (b.propertyId !== undefined) set.property_id = b.propertyId; if (b.ownerId) set.owner_id = b.ownerId; if (b.title) set.title = b.title;
      if (b.validFrom) set.valid_from = b.validFrom; if (b.validTo) set.valid_to = b.validTo; if (b.noticeDays !== undefined) set.notice_days = b.noticeDays;
      if (b.roomNights !== undefined) set.room_nights = b.roomNights; if (b.terms !== undefined) set.terms = b.terms;
      if (b.rateProposalId !== undefined) set.rate_proposal_id = b.rateProposalId; if (b.opportunityId !== undefined) set.opportunity_id = b.opportunityId;
      const before = Object.fromEntries(Object.keys(set).map((k) => [k, (c as Record<string, unknown>)[k]]));
      await trx.updateTable('sales_contract').set({ ...set, version: c.version + 1, updated_at: sql<Date>`now()` as never }).where('id', '=', cid).execute();
      await this.audit.record(trx, { action: 'sales.contract.update', resourceType: 'sales_contract', resourceId: cid, propertyId: c.property_id ?? undefined, before, after: set });
      return this.one(trx, cid);
    });
  }

  send(cid: string, body: unknown) {
    const b = parse(SendContract, body);
    return this.tdb.tx(async (trx) => {
      const c = await this.row(trx, cid); ContractsService.fresh(c, b.version);
      if (c.status !== 'DRAFT') throw err(409, 'NOT_DRAFT', 'Only a draft contract can be marked as sent');
      await trx.updateTable('sales_contract').set({ status: 'SENT', sent_at: new Date(this.clock.now()), version: c.version + 1, updated_at: sql<Date>`now()` as never }).where('id', '=', cid).execute();
      await this.audit.record(trx, { action: 'sales.contract.send', resourceType: 'sales_contract', resourceId: cid, propertyId: c.property_id ?? undefined, after: { status: 'SENT' } });
      return this.one(trx, cid);
    });
  }

  /** Signed: the day, who signed for the company and the signed copy, all at once. The copy is stored before the row changes and removed again if the change fails. */
  async sign(cid: string, fields: Record<string, string>, name: string, data: Buffer) {
    const b = parse(Sign, fields);
    const stored = await this.media.storePrivate(data, 'signed contract');
    try {
      return await this.tdb.tx(async (trx) => {
        const c = await this.row(trx, cid); ContractsService.fresh(c, b.version);
        if (c.status === 'SIGNED') throw err(409, 'ALREADY_SIGNED', 'This contract is already signed');
        if (c.status === 'ENDED') throw err(409, 'CONTRACT_ENDED', 'This contract has ended; it can no longer be changed');
        if (b.signedOn > (await this.today(trx))) throw err(400, 'VALIDATION_FAILED', 'The day it was signed cannot be in the future');
        const original = (name || 'signed').slice(0, 200);
        await trx.updateTable('sales_contract').set({
          status: 'SIGNED', signed_on: b.signedOn, signed_by_name: b.signedBy, signed_file: stored.fileName, signed_file_name: original, signed_file_type: stored.contentType, signed_file_size: stored.size,
          signed_recorded_by: me(), signed_recorded_at: new Date(this.clock.now()), version: c.version + 1, updated_at: sql<Date>`now()` as never,
        }).where('id', '=', cid).execute();
        await this.audit.record(trx, { action: 'sales.contract.sign', resourceType: 'sales_contract', resourceId: cid, propertyId: c.property_id ?? undefined, after: { signedOn: b.signedOn, signedBy: b.signedBy, file: original, size: stored.size } });
        return this.one(trx, cid);
      });
    } catch (e) { await this.media.removePrivate(stored.fileName); throw e; }
  }

  async signedCopy(cid: string) {
    const f = await this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('sales_contract').select(['signed_file', 'signed_file_name', 'property_id']).where('id', '=', cid).executeTakeFirst();
      if (!c?.signed_file) throw err(404, 'NOT_FOUND', 'No signed copy is kept for this contract');
      await this.audit.record(trx, { action: 'sales.contract.open_copy', resourceType: 'sales_contract', resourceId: cid, propertyId: c.property_id ?? undefined });
      return c;
    });
    return { ...(await this.media.openPrivate(f.signed_file!)), name: f.signed_file_name ?? 'signed' };
  }

  /** The next contract: a draft for the same company, branch, salesperson and terms, starting the day after this one ends unless other dates are given. */
  renew(cid: string, body: unknown) {
    const b = parse(Renew, body);
    return this.tdb.tx(async (trx) => {
      const c = await this.row(trx, cid); ContractsService.fresh(c, b.version);
      if (c.status !== 'SIGNED') throw err(409, 'NOT_SIGNED', 'Only a signed contract can be renewed');
      const live = await trx.selectFrom('sales_contract').select('seq').where('renewed_from_id', '=', cid).where('status', '<>', 'ENDED').executeTakeFirst();
      if (live) throw err(409, 'ALREADY_RENEWED', `This contract is already renewed by ${number(live.seq)}`);
      const co = await trx.selectFrom('company').select('status').where('id', '=', c.company_id).executeTakeFirstOrThrow();
      if (co.status === 'ARCHIVED') throw err(409, 'ACCOUNT_ARCHIVED', 'This account is archived; restore it before making a contract');
      const from = b.validFrom ?? addDays(c.valid_to, 1); const to = b.validTo ?? addDays(from, between(c.valid_from, c.valid_to)); this.dates(from, to);
      if (from <= c.valid_from) throw err(400, 'VALIDATION_FAILED', 'A renewal starts after the contract it renews has started');
      const owner = (await salespeople(trx)).some((x) => x.id === c.owner_id) ? c.owner_id : me(); await this.salesperson(trx, owner);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${currentTenant().tenantId + ':sales_contract'}, 0))`.execute(trx);
      const seq = Number((await sql<{ n: number }>`SELECT coalesce(max(seq), 0)::int + 1 AS n FROM sales_contract`.execute(trx)).rows[0]!.n);
      const n = await trx.insertInto('sales_contract').values({
        tenant_id: currentTenant().tenantId, seq, company_id: c.company_id, property_id: c.property_id, owner_id: owner, title: b.title ?? c.title, valid_from: from, valid_to: to,
        notice_days: c.notice_days, room_nights: c.room_nights, terms: c.terms, renewed_from_id: cid, created_by: me(),
      }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'sales.contract.renew', resourceType: 'sales_contract', resourceId: n.id, propertyId: c.property_id ?? undefined, after: { number: number(seq), renews: number(c.seq), validFrom: from, validTo: to } });
      return this.one(trx, n.id);
    });
  }

  end(cid: string, body: unknown) {
    const b = parse(EndContract, body);
    return this.tdb.tx(async (trx) => {
      const c = await this.row(trx, cid); ContractsService.fresh(c, b.version);
      if (c.status === 'ENDED') throw err(409, 'CONTRACT_ENDED', 'This contract has already ended');
      await trx.updateTable('sales_contract').set({ status: 'ENDED', ended_reason: b.reason, ended_at: new Date(this.clock.now()), version: c.version + 1, updated_at: sql<Date>`now()` as never }).where('id', '=', cid).execute();
      await this.audit.record(trx, { action: 'sales.contract.end', resourceType: 'sales_contract', resourceId: cid, propertyId: c.property_id ?? undefined, before: { status: c.status }, after: { status: 'ENDED' }, note: b.reason });
      return this.one(trx, cid);
    });
  }

  /** Who looks after a company account; empty to leave it with nobody. */
  setAccountOwner(companyId: string, body: unknown) {
    const b = parse(AccountOwner, body);
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('company').select(['id', 'sales_owner_id']).where('id', '=', companyId).forUpdate().executeTakeFirst();
      if (!c) throw err(404, 'NOT_FOUND', 'Account not found');
      if (b.ownerId) await this.salesperson(trx, b.ownerId);
      if (c.sales_owner_id === b.ownerId) throw err(409, 'NO_CHANGE', 'That person already looks after this account');
      await trx.updateTable('company').set({ sales_owner_id: b.ownerId }).where('id', '=', companyId).execute();
      await this.audit.record(trx, { action: 'sales.account.owner', resourceType: 'company', resourceId: companyId, before: { salesOwnerId: c.sales_owner_id }, after: { salesOwnerId: b.ownerId } });
      const u = b.ownerId ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', '=', b.ownerId).executeTakeFirst() : null;
      return { companyId, salesOwner: u ? { id: u.id, name: u.full_name } : null };
    });
  }
}

const upload = async (req: FastifyRequest) => {
  if (!req.isMultipart()) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the signed copy as an upload' });
  const part = await req.file(); if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'No file was sent' });
  const fields: Record<string, string> = {}; for (const [k, v] of Object.entries(part.fields ?? {})) { const x = v as { value?: unknown }; if (x && typeof x.value === 'string' && k !== 'file') fields[k] = x.value; }
  return { name: part.filename, data: await part.toBuffer(), fields };
};

@Controller('v1/sales')
export class ContractsController {
  constructor(@Inject(ContractsService) private readonly svc: ContractsService) {}
  @Get('contracts') @RequirePermission('sales.view', ANY) list(@Query() q: unknown) { return this.svc.list(q); }
  @Post('contracts') @RequirePermission('sales.manage', ANY) add(@Body() b: unknown) { return this.svc.add(b); }
  @Get('contracts/:id') @RequirePermission('sales.view', ANY) get(@Param('id', uuid()) id: string) { return this.svc.get(id); }
  @Patch('contracts/:id') @RequirePermission('sales.manage', ANY) edit(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.edit(id, b); }
  @Post('contracts/:id/send') @HttpCode(200) @RequirePermission('sales.manage', ANY) send(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.send(id, b); }
  @Post('contracts/:id/sign') @HttpCode(200) @RequirePermission('sales.manage', ANY) async sign(@Param('id', uuid()) id: string, @Req() req: FastifyRequest) { const f = await upload(req); return this.svc.sign(id, f.fields, f.name, f.data); }
  @Get('contracts/:id/signed-copy') @RequirePermission('sales.view', ANY) async copy(@Param('id', uuid()) id: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const f = await this.svc.signedCopy(id);
    reply.header('Content-Type', f.type).header('Content-Disposition', `inline; filename="${f.name.replace(/[^A-Za-z0-9._-]/g, '_')}"`).header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(f.stream());
  }
  @Post('contracts/:id/renew') @RequirePermission('sales.manage', ANY) renew(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.renew(id, b); }
  @Post('contracts/:id/end') @HttpCode(200) @RequirePermission('sales.manage', ANY) end(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.end(id, b); }
  @Put('accounts/:companyId/owner') @RequirePermission('sales.manage', ANY) owner(@Param('companyId', uuid()) cid: string, @Body() b: unknown) { return this.svc.setAccountOwner(cid, b); }
}
