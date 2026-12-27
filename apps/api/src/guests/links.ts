import { Body, Controller, Delete, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D2, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): profile relationships (07.17). A guest works for a company, or two
 * guests are family. One link shows on both sides: on the guest and on the company, or on each of the two guests. A family link's relation says what
 * the other guest is to the one it was added on ("son"): the other side reads it the other way round. Merging two profiles carries their links across.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const ANY = { anyScope: true } as const;
const uuid = z.string().uuid();
const relation = z.string().trim().min(2).max(40).optional();
const NewLink = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('WORKS_FOR'), companyId: uuid, relation }).strict(),
  z.object({ kind: z.literal('FAMILY'), guestId: uuid, relation }).strict(),
]);

/** Carries the links of a merged profile to the one it was merged into, dropping any that would repeat a link the kept profile has or link it to itself. */
export async function moveGuestLinks(trx: Trx, gone: string, keep: string, userId: string) {
  const t = currentTenant().tenantId;
  await sql`UPDATE guest_link l SET removed_at = now(), removed_by = ${userId}
    WHERE l.tenant_id = ${t} AND l.removed_at IS NULL AND (
      (l.kind = 'WORKS_FOR' AND l.guest_id = ${gone} AND EXISTS (SELECT 1 FROM guest_link k WHERE k.tenant_id = l.tenant_id AND k.kind = 'WORKS_FOR' AND k.guest_id = ${keep} AND k.company_id = l.company_id AND k.removed_at IS NULL))
      OR (l.kind = 'FAMILY' AND ((l.guest_id = ${gone} AND l.other_guest_id = ${keep}) OR (l.guest_id = ${keep} AND l.other_guest_id = ${gone})))
      OR (l.kind = 'FAMILY' AND (l.guest_id = ${gone} OR l.other_guest_id = ${gone}) AND EXISTS (SELECT 1 FROM guest_link k WHERE k.tenant_id = l.tenant_id AND k.kind = 'FAMILY' AND k.removed_at IS NULL
        AND ((k.guest_id = ${keep} AND k.other_guest_id = CASE WHEN l.guest_id = ${gone} THEN l.other_guest_id ELSE l.guest_id END) OR (k.other_guest_id = ${keep} AND k.guest_id = CASE WHEN l.guest_id = ${gone} THEN l.other_guest_id ELSE l.guest_id END)))))`.execute(trx);
  const a = await trx.updateTable('guest_link').set({ guest_id: keep }).where('guest_id', '=', gone).where('removed_at', 'is', null).executeTakeFirst();
  const b = await trx.updateTable('guest_link').set({ other_guest_id: keep }).where('other_guest_id', '=', gone).where('removed_at', 'is', null).executeTakeFirst();
  return Number(a.numUpdatedRows ?? 0) + Number(b.numUpdatedRows ?? 0);
}

@Injectable()
export class GuestLinksService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async guest(trx: Trx, id: string) {
    const g = await trx.selectFrom('guest').select(['id', 'full_name', 'merged_into']).where('id', '=', id).executeTakeFirst();
    if (!g) throw fail(404, 'NOT_FOUND', 'Guest not found');
    return g;
  }
  private async linksIn(trx: Trx, id: string) {
    const works = await trx.selectFrom('guest_link as l').innerJoin('company as c', 'c.id', 'l.company_id').select(['l.id', 'l.relation', 'c.id as company_id', 'c.name', 'c.status'])
      .where('l.guest_id', '=', id).where('l.kind', '=', 'WORKS_FOR').where('l.removed_at', 'is', null).orderBy('c.name').execute();
    const fam = await trx.selectFrom('guest_link as l').innerJoin('guest as g', (j) => j.on(sql`g.id = CASE WHEN l.guest_id = ${id} THEN l.other_guest_id ELSE l.guest_id END`))
      .select(['l.id', 'l.relation', 'l.guest_id', 'g.id as gid', 'g.full_name', 'g.phone', 'g.vip']).where('l.kind', '=', 'FAMILY').where('l.removed_at', 'is', null)
      .where((eb) => eb.or([eb('l.guest_id', '=', id), eb('l.other_guest_id', '=', id)])).orderBy('g.full_name').execute();
    return {
      worksFor: works.map((w) => ({ linkId: w.id, relation: w.relation, company: { id: w.company_id, name: w.name, status: w.status } })),
      // "THEIRS": the relation says what the other guest is to this one; "THIS": what this guest is to the other (the link was added on the other side)
      family: fam.map((f) => ({ linkId: f.id, relation: f.relation, reads: f.guest_id === id ? 'THEIRS' as const : 'THIS' as const, guest: { id: f.gid, fullName: f.full_name, phone: f.phone, vip: f.vip } })),
    };
  }
  async list(id: string) {
    return this.tdb.tx(async (trx) => { await this.guest(trx, id); return this.linksIn(trx, id); });
  }
  async add(id: string, body: unknown) {
    const i = parse(NewLink, body);
    return this.tdb.tx(async (trx) => {
      const g = await this.guest(trx, id);
      if (g.merged_into) throw fail(409, 'GUEST_MERGED', 'This profile was merged into another one. Add the link there.');
      let after: Record<string, unknown>;
      try {
        if (i.kind === 'WORKS_FOR') {
          const c = await trx.selectFrom('company').select(['id', 'name', 'status']).where('id', '=', i.companyId).executeTakeFirst();
          if (!c) throw fail(422, 'COMPANY_NOT_FOUND', 'That company does not exist');
          if (c.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'This company is archived.');
          const row = await trx.insertInto('guest_link').values({ tenant_id: currentTenant().tenantId, guest_id: id, kind: 'WORKS_FOR', company_id: c.id, relation: i.relation ?? null, created_by: currentTenant().actorId ?? null }).returning('id').executeTakeFirstOrThrow();
          after = { linkId: row.id, kind: 'WORKS_FOR', company: c.name, relation: i.relation ?? null };
        } else {
          if (i.guestId === id) throw fail(400, 'VALIDATION_FAILED', 'A guest cannot be linked to themselves.');
          const o = await this.guest(trx, i.guestId);
          if (o.merged_into) throw fail(409, 'GUEST_MERGED', 'That profile was merged into another one. Link that one instead.');
          const row = await trx.insertInto('guest_link').values({ tenant_id: currentTenant().tenantId, guest_id: id, kind: 'FAMILY', other_guest_id: o.id, relation: i.relation ?? null, created_by: currentTenant().actorId ?? null }).returning('id').executeTakeFirstOrThrow();
          after = { linkId: row.id, kind: 'FAMILY', guest: o.full_name, relation: i.relation ?? null };
          await this.audit.record(trx, { action: 'guest.link_add', resourceType: 'guest', resourceId: o.id, after: { ...after, guest: g.full_name } });
        }
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw fail(409, 'LINK_EXISTS', 'These profiles are linked already.');
        throw e;
      }
      await this.audit.record(trx, { action: 'guest.link_add', resourceType: 'guest', resourceId: id, after });
      return this.linksIn(trx, id);
    });
  }
  async remove(id: string, linkId: string) {
    return this.tdb.tx(async (trx) => {
      const row = await trx.updateTable('guest_link').set({ removed_at: sql`now()`, removed_by: currentTenant().actorId! }).where('id', '=', linkId).where('removed_at', 'is', null)
        .where((eb) => eb.or([eb('guest_id', '=', id), eb('other_guest_id', '=', id)])).returningAll().executeTakeFirst();
      if (!row) throw fail(404, 'NOT_FOUND', 'No such link on this guest');
      await this.audit.record(trx, { action: 'guest.link_remove', resourceType: 'guest', resourceId: id, before: { linkId, kind: row.kind, companyId: row.company_id, otherGuestId: row.other_guest_id, relation: row.relation } });
      return this.linksIn(trx, id);
    });
  }
  /** The guests who work for a company: the other side of their links. */
  async people(companyId: string) {
    return this.tdb.tx(async (trx) => {
      if (!(await trx.selectFrom('company').select('id').where('id', '=', companyId).executeTakeFirst())) throw fail(404, 'NOT_FOUND', 'Company not found');
      const rows = await trx.selectFrom('guest_link as l').innerJoin('guest as g', 'g.id', 'l.guest_id').select(['l.id', 'l.relation', 'g.id as gid', 'g.full_name', 'g.phone', 'g.vip'])
        .where('l.company_id', '=', companyId).where('l.kind', '=', 'WORKS_FOR').where('l.removed_at', 'is', null).orderBy('g.full_name').execute();
      return { items: rows.map((r) => ({ linkId: r.id, relation: r.relation, guest: { id: r.gid, fullName: r.full_name, phone: r.phone, vip: r.vip } })) };
    });
  }
}

@Controller('v1')
export class GuestLinksController {
  constructor(@Inject(GuestLinksService) private readonly svc: GuestLinksService) {}
  @Get('guests/:id/links') @RequirePermission('guest.view', ANY) list(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.list(id); }
  @Post('guests/:id/links') @RequirePermission('guest.manage', ANY) add(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.add(id, b); }
  @Delete('guests/:id/links/:linkId') @RequirePermission('guest.manage', ANY)
  remove(@Param('id', new ParseUUIDPipe()) id: string, @Param('linkId', new ParseUUIDPipe()) lid: string) { return this.svc.remove(id, lid); }
  @Get('companies/:id/people') @RequirePermission('company.view', ANY) people(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.people(id); }
}
