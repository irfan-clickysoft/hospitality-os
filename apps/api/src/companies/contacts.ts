import { Body, Controller, Delete, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D2, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): several contacts per company, each with roles (07.05, 11.12).
 * Bookings, bills and sales: whoever books rooms, whoever settles the statement, and whoever the hotel's sales team talks to. The company's single
 * contact of before became its first contact; its columns stay for what already reads them.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const ANY = { anyScope: true } as const;
export const ROLES = ['BOOKINGS', 'BILLS', 'SALES'] as const;
const text = (max: number) => z.string().trim().max(max);

const Contact = z.object({
  fullName: z.string().trim().min(2).max(120), jobTitle: text(80).nullish(), roles: z.array(z.enum(ROLES)).min(1).max(3),
  phone: text(40).nullish(), email: z.string().trim().email().max(160).nullish(), note: text(300).nullish(),
}).strict();
const NewContact = Contact.refine((v) => !!v.phone || !!v.email, { message: 'Give a phone number or an e-mail address', path: ['phone'] });
const EditContact = Contact.partial().extend({ version: z.number().int().min(1) }).strict();

type Row = { id: string; full_name: string; job_title: string | null; roles: string[]; phone: string | null; email: string | null; note: string | null; version: number };
const view = (r: Row) => ({ id: r.id, fullName: r.full_name, jobTitle: r.job_title, roles: r.roles, phone: r.phone, email: r.email, note: r.note, version: r.version });

/** The contact a company's statements and reminders go to: the first with the bills role and an e-mail address, else the company's own address. */
export async function billsContact(trx: Trx, companyId: string): Promise<{ name: string | null; email: string } | null> {
  const c = await trx.selectFrom('company_contact').select(['full_name', 'email']).where('company_id', '=', companyId).where('archived_at', 'is', null)
    .where(sql<boolean>`'BILLS' = ANY(roles)`).where('email', 'is not', null).orderBy('created_at').executeTakeFirst();
  if (c?.email) return { name: c.full_name, email: c.email };
  const co = await trx.selectFrom('company').select(['contact_name', 'contact_email']).where('id', '=', companyId).executeTakeFirst();
  return co?.contact_email ? { name: co.contact_name, email: co.contact_email } : null;
}

@Injectable()
export class CompanyContactsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async company(trx: Trx, id: string) {
    const c = await trx.selectFrom('company').select(['id', 'status']).where('id', '=', id).executeTakeFirst();
    if (!c) throw fail(404, 'NOT_FOUND', 'Company not found');
    return c;
  }
  async list(companyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx.selectFrom('company_contact').selectAll().where('company_id', '=', companyId).where('archived_at', 'is', null).orderBy('created_at').execute();
      return { items: rows.map(view) };
    });
  }
  async add(companyId: string, body: unknown) {
    const i = parse(NewContact, body);
    return this.tdb.tx(async (trx) => {
      const c = await this.company(trx, companyId);
      if (c.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'This company is archived.');
      const n = await trx.selectFrom('company_contact').select(sql<number>`count(*)::int`.as('n')).where('company_id', '=', companyId).where('archived_at', 'is', null).executeTakeFirstOrThrow();
      if (n.n >= 30) throw fail(422, 'TOO_MANY_CONTACTS', 'A company can have up to 30 contacts.');
      const row = await trx.insertInto('company_contact').values({ tenant_id: currentTenant().tenantId, company_id: companyId, full_name: i.fullName, job_title: i.jobTitle ?? null, roles: [...new Set(i.roles)],
        phone: i.phone ?? null, email: i.email ?? null, note: i.note ?? null, created_by: currentTenant().actorId ?? null }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'company.contact_add', resourceType: 'company', resourceId: companyId, after: view(row) });
      return view(row);
    });
  }
  async edit(companyId: string, id: string, body: unknown) {
    const i = parse(EditContact, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('company_contact').selectAll().where('id', '=', id).where('company_id', '=', companyId).where('archived_at', 'is', null).executeTakeFirst();
      if (!before) throw fail(404, 'NOT_FOUND', 'No such contact');
      const next = { full_name: i.fullName ?? before.full_name, job_title: i.jobTitle !== undefined ? i.jobTitle ?? null : before.job_title, roles: i.roles ? [...new Set(i.roles)] : before.roles,
        phone: i.phone !== undefined ? i.phone ?? null : before.phone, email: i.email !== undefined ? i.email ?? null : before.email, note: i.note !== undefined ? i.note ?? null : before.note };
      if (!next.phone && !next.email) throw fail(400, 'VALIDATION_FAILED', 'Give a phone number or an e-mail address');
      const after = await trx.updateTable('company_contact').set({ ...next, version: sql`version + 1` }).where('id', '=', id).where('version', '=', i.version).returningAll().executeTakeFirst();
      if (!after) throw fail(409, 'STALE', 'Someone changed this contact. Reload and try again.');
      await this.audit.record(trx, { action: 'company.contact_update', resourceType: 'company', resourceId: companyId, before: view(before), after: view(after) });
      return view(after);
    });
  }
  async remove(companyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const row = await trx.updateTable('company_contact').set({ archived_at: sql`now()` }).where('id', '=', id).where('company_id', '=', companyId).where('archived_at', 'is', null).returningAll().executeTakeFirst();
      if (!row) throw fail(404, 'NOT_FOUND', 'No such contact');
      await this.audit.record(trx, { action: 'company.contact_remove', resourceType: 'company', resourceId: companyId, before: view(row) });
      return { removed: true };
    });
  }
}

@Controller('v1/companies/:id/contacts')
export class CompanyContactsController {
  constructor(@Inject(CompanyContactsService) private readonly svc: CompanyContactsService) {}
  @Get() @RequirePermission('company.view', ANY) list(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.list(id); }
  @Post() @RequirePermission('company.manage', ANY) add(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.add(id, b); }
  @Patch(':contactId') @RequirePermission('company.manage', ANY)
  edit(@Param('id', new ParseUUIDPipe()) id: string, @Param('contactId', new ParseUUIDPipe()) cid: string, @Body() b: unknown) { return this.svc.edit(id, cid, b); }
  @Delete(':contactId') @RequirePermission('company.manage', ANY)
  remove(@Param('id', new ParseUUIDPipe()) id: string, @Param('contactId', new ParseUUIDPipe()) cid: string) { return this.svc.remove(id, cid); }
}
