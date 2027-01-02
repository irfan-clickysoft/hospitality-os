import { Body, Controller, Delete, ForbiddenException, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { Authenticated, RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { bookingsByPhone, callbackToBooking, tail } from '../reservations/call-log.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { ConnectionsService, SCOPES } from './connections.service.js';
import { mcpUrl } from './mcp.controller.js';

const uuid = () => new ParseUUIDPipe();
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);

const CreateKey = z.object({ name: z.string().trim().min(2).max(80), propertyIds: z.array(z.string().uuid()).min(1).max(50), scopes: z.array(z.enum(SCOPES as [string, ...string[]])).min(1).default(['guest_info.read', 'callback.write']) }).strict();
const FaqInput = z.object({
  propertyId: z.string().uuid().nullable().default(null), questionEn: z.string().trim().min(3).max(300), answerEn: z.string().trim().min(2).max(1500),
  questionUr: z.string().trim().max(300).nullish(), answerUr: z.string().trim().max(1500).nullish(), tags: z.array(z.string().trim().min(1).max(30)).max(12).default([]), sortOrder: z.number().int().min(0).max(1000).default(0), active: z.boolean().default(true),
}).strict();
const Done = z.object({ outcome: z.string().trim().max(500).optional(), /** The booking the call was about: it then shows among that booking's calls. */ confirmationNo: z.string().trim().min(3).max(30).optional() }).strict();
const Cancelled = Done.omit({ confirmationNo: true });

/** Answers to common guest questions, for the voice agent (and later the website). A whole-business answer needs the right at every branch. */
@Injectable()
export class FaqService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(AuditService) private readonly audit: AuditService) {}
  private async may(userId: string, propertyId: string | null) {
    const ids = propertyId ? [propertyId] : (await this.tdb.tx((trx) => trx.selectFrom('property').select('id').execute())).map((p) => p.id);
    for (const id of ids) if ((await this.authz.check(userId, { permission: 'property.manage', scope: { propertyId: id } })).effect !== 'ALLOW') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: propertyId ? 'You may not edit answers for this branch' : 'Answers for every branch need the right at every branch' });
  }
  list() {
    return this.tdb.tx(async (trx) => ({ items: (await trx.selectFrom('faq_entry').selectAll().orderBy('sort_order').orderBy('question_en').execute()).map((r) => ({ id: r.id, propertyId: r.property_id, questionEn: r.question_en, answerEn: r.answer_en, questionUr: r.question_ur, answerUr: r.answer_ur, tags: r.tags, sortOrder: r.sort_order, active: r.active, updatedAt: r.updated_at })) }));
  }
  async save(userId: string, id: string | null, i: z.infer<typeof FaqInput>) {
    await this.may(userId, i.propertyId);
    return this.tdb.tx(async (trx) => {
      const row = { property_id: i.propertyId, question_en: i.questionEn, answer_en: i.answerEn, question_ur: i.questionUr || null, answer_ur: i.answerUr || null, tags: i.tags.map((t) => t.toLowerCase()), sort_order: i.sortOrder, active: i.active, updated_by: userId, updated_at: sql`now()` as never };
      let saved;
      if (id) {
        const cur = await trx.selectFrom('faq_entry').select(['property_id']).where('id', '=', id).executeTakeFirst();
        if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Answer not found' });
        await this.may(userId, cur.property_id);
        saved = await trx.updateTable('faq_entry').set(row).where('id', '=', id).returning('id').executeTakeFirstOrThrow();
      } else saved = await trx.insertInto('faq_entry').values({ tenant_id: currentTenant().tenantId, ...row }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: id ? 'faq.update' : 'faq.create', resourceType: 'faq_entry', resourceId: saved.id, propertyId: i.propertyId ?? undefined, after: { question: i.questionEn } });
      return { id: saved.id };
    });
  }
  async remove(userId: string, id: string) {
    const cur = await this.tdb.tx((trx) => trx.selectFrom('faq_entry').select(['property_id', 'question_en']).where('id', '=', id).executeTakeFirst());
    if (!cur) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Answer not found' });
    await this.may(userId, cur.property_id);
    return this.tdb.tx(async (trx) => { await trx.deleteFrom('faq_entry').where('id', '=', id).execute(); await this.audit.record(trx, { action: 'faq.delete', resourceType: 'faq_entry', resourceId: id, before: { question: cur.question_en } }); return { deleted: true }; });
  }
}

/** Guests who asked the voice agent for a call back, for the team to work through. */
@Injectable()
export class CallbacksService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}
  list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('callback_request as c').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'c.done_by').onRef('u.tenant_id', '=', 'c.tenant_id')).leftJoin('reservation as r', (j) => j.onRef('r.id', '=', 'c.reservation_id').onRef('r.tenant_id', '=', 'c.tenant_id'))
        .select(['c.id', 'c.name', 'c.phone', 'c.phone_source', 'c.topic', 'c.preferred_time', 'c.arrival', 'c.departure', 'c.guests', 'c.language', 'c.status', 'c.outcome', 'c.created_at', 'c.done_at', 'u.full_name as doneBy', 'c.reservation_id', 'r.confirmation_no'])
        .where('c.property_id', '=', propertyId).where((eb) => eb.or([eb('c.status', '=', 'NEW'), eb('c.created_at', '>', sql<Date>`now() - interval '14 days'`)])).orderBy('c.created_at', 'desc').limit(200).execute();
      const about = await bookingsByPhone(trx, propertyId, rows.filter((r) => !r.reservation_id && r.status !== 'CANCELLED').map((r) => r.phone));
      return { items: rows.map((r) => ({ id: r.id, reference: r.id.slice(0, 8).toUpperCase(), name: r.name, phone: r.phone, phoneSource: r.phone_source, topic: r.topic, preferredTime: r.preferred_time, arrival: r.arrival, departure: r.departure, guests: r.guests, language: r.language, status: r.status, outcome: r.outcome, createdAt: r.created_at, doneAt: r.done_at, doneBy: r.doneBy,
        booking: r.reservation_id ? { reservationId: r.reservation_id, confirmationNo: r.confirmation_no } : null, maybe: r.reservation_id || r.status === 'CANCELLED' ? [] : about.get(tail(r.phone)) ?? [] })) };
    });
  }
  async close(userId: string, propertyId: string, id: string, status: 'DONE' | 'CANCELLED', outcome?: string, confirmationNo?: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.updateTable('callback_request').set({ status, outcome: outcome || null, done_by: userId, done_at: sql`now()` as never }).where('id', '=', id).where('property_id', '=', propertyId).where('status', '=', 'NEW').returning('id').executeTakeFirst();
      if (!r) throw fail(409, 'NOT_OPEN', 'This request is already closed');
      await this.audit.record(trx, { action: status === 'DONE' ? 'callback.done' : 'callback.cancel', resourceType: 'callback_request', resourceId: id, propertyId, note: outcome });
      return { status, booking: confirmationNo ? await callbackToBooking(trx, this.audit, propertyId, id, confirmationNo, new Date()) : null };
    });
  }
}

@Controller('v1')
export class IntegrationsAdminController {
  constructor(@Inject(ConnectionsService) private readonly connections: ConnectionsService, @Inject(FaqService) private readonly faq: FaqService, @Inject(CallbacksService) private readonly callbacks: CallbacksService) {}
  @Get('integrations') @RequirePermission('integration.manage', { anyScope: true })
  async list() { return { ...(await this.connections.list()), enabled: process.env.MCP_ENABLED === '1', mcpUrl: mcpUrl() }; }
  @Post('integrations/keys') @RequirePermission('integration.manage', { anyScope: true })
  createKey(@Body() b: unknown) { return this.connections.createKey(me(), parse(CreateKey, b) as never); }
  @Post('integrations/:id/disconnect') @RequirePermission('integration.manage', { anyScope: true }) @HttpCode(200)
  revoke(@Param('id', uuid()) id: string) { return this.connections.revoke(me(), id); }

  @Get('faq') @Authenticated()
  faqList() { return this.faq.list(); }
  @Post('faq') @RequirePermission('property.manage', { anyScope: true })
  faqCreate(@Body() b: unknown) { return this.faq.save(me(), null, parse(FaqInput, b)); }
  @Patch('faq/:id') @RequirePermission('property.manage', { anyScope: true })
  faqUpdate(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.faq.save(me(), id, parse(FaqInput, b)); }
  @Delete('faq/:id') @RequirePermission('property.manage', { anyScope: true }) @HttpCode(200)
  faqDelete(@Param('id', uuid()) id: string) { return this.faq.remove(me(), id); }

  @Get('properties/:propertyId/callbacks') @RequirePermission('reservation.view', P)
  cbList(@Param('propertyId', uuid()) pid: string) { return this.callbacks.list(pid); }
  @Post('properties/:propertyId/callbacks/:id/done') @RequirePermission('reservation.create', P) @HttpCode(200)
  cbDone(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { const i = parse(Done, b ?? {}); return this.callbacks.close(me(), pid, id, 'DONE', i.outcome, i.confirmationNo); }
  @Post('properties/:propertyId/callbacks/:id/cancel') @RequirePermission('reservation.create', P) @HttpCode(200)
  cbCancel(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.callbacks.close(me(), pid, id, 'CANCELLED', parse(Cancelled, b ?? {}).outcome); }
}
