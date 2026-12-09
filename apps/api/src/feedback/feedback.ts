import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { Authenticated } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = z.string().uuid();
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
export const KINDS = ['BUG', 'ISSUE', 'QUESTION', 'IDEA'] as const;
export const SEVERITIES = ['LOW', 'NORMAL', 'HIGH', 'BLOCKING'] as const;
export type Status = 'NEW' | 'ACKNOWLEDGED' | 'IN_PROGRESS' | 'NEEDS_INFO' | 'FIXED' | 'CLOSED' | 'WONT_FIX' | 'DUPLICATE' | 'REOPENED';
const OPEN: Status[] = ['NEW', 'ACKNOWLEDGED', 'IN_PROGRESS', 'NEEDS_INFO', 'REOPENED'];
/** What the team may do next from each step. The person who reported it confirms (FIXED → CLOSED) or reopens it. */
export const NEXT: Record<Status, Status[]> = {
  NEW: ['ACKNOWLEDGED', 'IN_PROGRESS', 'NEEDS_INFO', 'FIXED', 'WONT_FIX', 'DUPLICATE'],
  REOPENED: ['ACKNOWLEDGED', 'IN_PROGRESS', 'NEEDS_INFO', 'FIXED', 'WONT_FIX', 'DUPLICATE'],
  ACKNOWLEDGED: ['IN_PROGRESS', 'NEEDS_INFO', 'FIXED', 'WONT_FIX', 'DUPLICATE'],
  IN_PROGRESS: ['NEEDS_INFO', 'FIXED', 'WONT_FIX', 'DUPLICATE'],
  NEEDS_INFO: ['IN_PROGRESS', 'FIXED', 'WONT_FIX', 'DUPLICATE'],
  FIXED: ['IN_PROGRESS', 'CLOSED'],
  WONT_FIX: ['IN_PROGRESS'], DUPLICATE: ['IN_PROGRESS'], CLOSED: [],
};
const Create = z.object({
  kind: z.enum(KINDS), title: text(3, 160), details: text(3, 4000), severity: z.enum(SEVERITIES).default('NORMAL'),
  page: z.string().trim().max(300).optional(), propertyId: uuid.optional(),
  context: z.object({ language: z.string().max(10).optional(), screen: z.string().max(40).optional(), browser: z.string().max(200).optional(), appVersion: z.string().max(40).optional() }).strict().default({}),
}).strict();
const Comment = z.object({ body: text(1, 4000), internal: z.boolean().default(false) }).strict();
const StatusIn = z.object({ status: z.enum(['ACKNOWLEDGED', 'IN_PROGRESS', 'NEEDS_INFO', 'FIXED', 'WONT_FIX', 'DUPLICATE', 'CLOSED']), note: text(1, 2000).optional(), duplicateOf: uuid.optional() }).strict();
const Assign = z.object({ userId: uuid.nullable() }).strict();
const Reopen = z.object({ note: text(3, 2000) }).strict();
const ListQ = z.object({ view: z.enum(['mine', 'open', 'all']).default('mine'), status: z.string().optional() });
const HOURLY = 12;
type Trx = Parameters<Parameters<TenantDb['tx']>[0]>[0];

@Injectable()
export class FeedbackService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(AuditService) private readonly audit: AuditService) {}

  private async manager(userId: string) { return this.authz.holdsAnywhere(userId, 'feedback.manage'); }
  private number(seq: number) { return `FB-${String(seq).padStart(4, '0')}`; }

  private async load(trx: Trx, id: string) {
    const r = await trx.selectFrom('feedback_ticket as f').innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'f.reporter_id').onRef('u.tenant_id', '=', 'f.tenant_id'))
      .leftJoin('staff_user as a', (j) => j.onRef('a.id', '=', 'f.assignee_id').onRef('a.tenant_id', '=', 'f.tenant_id')).leftJoin('property as p', (j) => j.onRef('p.id', '=', 'f.property_id').onRef('p.tenant_id', '=', 'f.tenant_id'))
      .select(['f.id', 'f.seq', 'f.kind', 'f.title', 'f.details', 'f.severity', 'f.status', 'f.property_id', 'p.name as property', 'f.page', 'f.context', 'f.reporter_id', 'u.full_name as reporter', 'f.assignee_id', 'a.full_name as assignee', 'f.resolution', 'f.duplicate_of', 'f.created_at', 'f.updated_at', 'f.resolved_at', 'f.closed_at'])
      .where('f.id', '=', id).executeTakeFirst();
    if (!r) throw err(404, 'NOT_FOUND', 'Report not found');
    return r;
  }
  private view(r: Awaited<ReturnType<FeedbackService['load']>>, mgr: boolean) {
    return { id: r.id, number: this.number(r.seq), kind: r.kind, title: r.title, details: r.details, severity: r.severity, status: r.status, next: NEXT[r.status as Status], propertyId: r.property_id, property: r.property, page: r.page, context: mgr ? r.context : undefined,
      reporterId: r.reporter_id, reporter: r.reporter, assigneeId: r.assignee_id, assignee: r.assignee, resolution: r.resolution, duplicateOf: r.duplicate_of, createdAt: new Date(r.created_at as never).toISOString(), updatedAt: new Date(r.updated_at as never).toISOString(),
      resolvedAt: r.resolved_at ? new Date(r.resolved_at as never).toISOString() : null, closedAt: r.closed_at ? new Date(r.closed_at as never).toISOString() : null };
  }
  private async event(trx: Trx, ticketId: string, actor: string, e: { kind: 'CREATED' | 'COMMENT' | 'NOTE' | 'STATUS' | 'ASSIGN'; body?: string | null; from?: string | null; to?: string | null; internal?: boolean }) {
    await trx.insertInto('feedback_event').values({ tenant_id: currentTenant().tenantId, ticket_id: ticketId, kind: e.kind, actor_id: actor, body: e.body ?? null, from_status: e.from ?? null, to_status: e.to ?? null, internal: e.internal ?? false }).execute();
  }
  private async touch(trx: Trx, id: string, set: Record<string, unknown> = {}) { await trx.updateTable('feedback_ticket').set({ ...set, updated_at: sql`now()` } as never).where('id', '=', id).execute(); }

  async create(userId: string, i: z.infer<typeof Create>) {
    const mine = await this.tdb.tx(async (trx) => {
      const n = Number((await sql<{ n: string }>`SELECT count(*)::text AS n FROM feedback_ticket WHERE tenant_id = ${currentTenant().tenantId} AND reporter_id = ${userId} AND created_at > now() - interval '1 hour'`.execute(trx)).rows[0]!.n);
      if (n >= HOURLY) throw err(429, 'TOO_MANY_REPORTS', 'You have sent several reports in the last hour. Please wait a little, or add to an existing report.');
      if (i.propertyId && !(await trx.selectFrom('property').select('id').where('id', '=', i.propertyId).executeTakeFirst())) throw err(404, 'NOT_FOUND', 'Property not found');
      const seq = Number((await sql<{ n: number }>`SELECT coalesce(max(seq), 0) + 1 AS n FROM feedback_ticket WHERE tenant_id = ${currentTenant().tenantId}`.execute(trx)).rows[0]!.n);
      const row = await trx.insertInto('feedback_ticket').values({ tenant_id: currentTenant().tenantId, seq, kind: i.kind, title: i.title, details: i.details, severity: i.severity, property_id: i.propertyId ?? null, page: i.page ?? null, context: JSON.stringify(i.context) as never, reporter_id: userId }).returning(['id', 'seq']).executeTakeFirstOrThrow();
      await this.event(trx, row.id, userId, { kind: 'CREATED', body: 'Report sent', to: 'NEW' });
      await this.audit.record(trx, { action: 'feedback.create', resourceType: 'feedback_ticket', resourceId: row.id, after: { kind: i.kind, severity: i.severity } });
      return row;
    });
    return { id: mine.id, number: this.number(mine.seq), status: 'NEW' as const };
  }

  async list(userId: string, q: z.infer<typeof ListQ>) {
    const mgr = await this.manager(userId);
    if (q.view !== 'mine' && !mgr) throw err(403, 'PERMISSION_DENIED', 'Only the people who look after reports can see everyone\'s reports');
    return this.tdb.tx(async (trx) => {
      let qb = trx.selectFrom('feedback_ticket as f').innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'f.reporter_id').onRef('u.tenant_id', '=', 'f.tenant_id')).leftJoin('staff_user as a', (j) => j.onRef('a.id', '=', 'f.assignee_id').onRef('a.tenant_id', '=', 'f.tenant_id'))
        .select(['f.id', 'f.seq', 'f.kind', 'f.title', 'f.severity', 'f.status', 'u.full_name as reporter', 'f.assignee_id', 'a.full_name as assignee', 'f.created_at', 'f.updated_at']);
      if (q.view === 'mine') qb = qb.where('f.reporter_id', '=', userId);
      if (q.view === 'open') qb = qb.where('f.status', 'in', OPEN);
      if (q.status) qb = qb.where('f.status', 'in', q.status.split(',').filter((x) => /^[A-Z_]+$/.test(x)) as never);
      const rows = await qb.orderBy('f.seq', 'desc').limit(300).execute();
      const sevRank: Record<string, number> = { BLOCKING: 0, HIGH: 1, NORMAL: 2, LOW: 3 };
      const items = rows.map((r) => ({ id: r.id, number: this.number(r.seq), kind: r.kind, title: r.title, severity: r.severity, status: r.status, reporter: r.reporter, assigneeId: r.assignee_id, assignee: r.assignee, createdAt: new Date(r.created_at as never).toISOString(), updatedAt: new Date(r.updated_at as never).toISOString() }));
      if (q.view === 'open') items.sort((a, b) => (sevRank[a.severity]! - sevRank[b.severity]!) || a.createdAt.localeCompare(b.createdAt));
      const counts = mgr ? Object.fromEntries((await sql<{ status: string; n: number }>`SELECT status, count(*)::int AS n FROM feedback_ticket WHERE tenant_id = ${currentTenant().tenantId} GROUP BY status`.execute(trx)).rows.map((r) => [r.status, r.n])) : undefined;
      return { items, counts, manager: mgr };
    });
  }

  async get(userId: string, id: string) {
    const mgr = await this.manager(userId);
    return this.tdb.tx(async (trx) => {
      const r = await this.load(trx, id);
      if (r.reporter_id !== userId && !mgr) throw err(404, 'NOT_FOUND', 'Report not found');
      let ev = trx.selectFrom('feedback_event as e').innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'e.actor_id').onRef('u.tenant_id', '=', 'e.tenant_id')).select(['e.id', 'e.kind', 'e.body', 'e.from_status', 'e.to_status', 'e.internal', 'e.created_at', 'e.actor_id', 'u.full_name as actor']).where('e.ticket_id', '=', id);
      if (!mgr) ev = ev.where('e.internal', '=', false);
      const events = (await ev.orderBy('e.created_at').orderBy('e.id').execute()).map((e) => ({ id: e.id, kind: e.kind, body: e.body, from: e.from_status, to: e.to_status, internal: e.internal, actor: e.actor, mine: e.actor_id === userId, at: new Date(e.created_at as never).toISOString() }));
      const v = this.view(r, mgr);
      return { ...v, events, canManage: mgr, canConfirm: r.reporter_id === userId && r.status === 'FIXED', canReopen: (r.reporter_id === userId || mgr) && ['FIXED', 'CLOSED', 'WONT_FIX', 'DUPLICATE'].includes(r.status), canComment: r.status !== 'CLOSED' };
    });
  }

  async comment(userId: string, id: string, i: z.infer<typeof Comment>) {
    const mgr = await this.manager(userId);
    if (i.internal && !mgr) throw err(403, 'PERMISSION_DENIED', 'Only the team can leave a private note');
    await this.tdb.tx(async (trx) => {
      const r = await this.load(trx, id);
      if (r.reporter_id !== userId && !mgr) throw err(404, 'NOT_FOUND', 'Report not found');
      if (r.status === 'CLOSED') throw err(409, 'FEEDBACK_CLOSED', 'This report is closed. Use Reopen if the problem is back.');
      await this.event(trx, id, userId, { kind: i.internal ? 'NOTE' : 'COMMENT', body: i.body, internal: i.internal });
      // an answer from the reporter puts a "needs more information" report back in the team's hands
      if (r.reporter_id === userId && r.status === 'NEEDS_INFO') { await this.event(trx, id, userId, { kind: 'STATUS', from: 'NEEDS_INFO', to: 'ACKNOWLEDGED' }); await this.touch(trx, id, { status: 'ACKNOWLEDGED' }); } else await this.touch(trx, id);
    });
    return this.get(userId, id);
  }

  async setStatus(userId: string, id: string, i: z.infer<typeof StatusIn>) {
    if (!(await this.manager(userId))) throw err(403, 'PERMISSION_DENIED', 'Only the people who look after reports can change their step');
    await this.tdb.tx(async (trx) => {
      const r = await this.load(trx, id); const from = r.status as Status;
      if (!NEXT[from].includes(i.status as Status) || (i.status === 'CLOSED' && from !== 'FIXED')) throw err(409, 'FEEDBACK_STEP_NOT_ALLOWED', `A report that is "${from}" cannot move to "${i.status}"`);
      if ((i.status === 'FIXED' || i.status === 'WONT_FIX') && !i.note) throw err(422, 'FEEDBACK_NOTE_REQUIRED', 'Say what was done (or why it will not be), so the person who reported it can read it');
      if (i.status === 'NEEDS_INFO' && !i.note) throw err(422, 'FEEDBACK_NOTE_REQUIRED', 'Say what you need to know');
      if (i.status === 'DUPLICATE') {
        if (!i.duplicateOf || i.duplicateOf === id) throw err(422, 'FEEDBACK_DUPLICATE_OF', 'Choose the report this repeats');
        await this.load(trx, i.duplicateOf);
      }
      const set: Record<string, unknown> = { status: i.status };
      if (i.status === 'FIXED' || i.status === 'WONT_FIX') { set.resolution = i.note; set.resolved_at = sql`now()`; }
      if (i.status === 'DUPLICATE') set.duplicate_of = i.duplicateOf;
      if (i.status === 'CLOSED') set.closed_at = sql`now()`;
      if (i.status === 'IN_PROGRESS' && !r.assignee_id) set.assignee_id = userId;
      await this.event(trx, id, userId, { kind: 'STATUS', from, to: i.status, body: i.note ?? null });
      await this.touch(trx, id, set);
      await this.audit.record(trx, { action: 'feedback.status', resourceType: 'feedback_ticket', resourceId: id, before: { status: from }, after: { status: i.status } });
    });
    return this.get(userId, id);
  }

  async assign(userId: string, id: string, i: z.infer<typeof Assign>) {
    if (!(await this.manager(userId))) throw err(403, 'PERMISSION_DENIED', 'Only the people who look after reports can assign them');
    await this.tdb.tx(async (trx) => {
      await this.load(trx, id);
      let who: string | null = null;
      if (i.userId) { const u = await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', '=', i.userId).where('status', '=', 'ACTIVE').executeTakeFirst(); if (!u) throw err(404, 'NOT_FOUND', 'Person not found'); who = u.full_name; }
      await this.event(trx, id, userId, { kind: 'ASSIGN', body: who ? `Assigned to ${who}` : 'Taken off the assignee' }); await this.touch(trx, id, { assignee_id: i.userId });
    });
    return this.get(userId, id);
  }

  /** The reporter says it works now. */
  async confirm(userId: string, id: string) {
    await this.tdb.tx(async (trx) => {
      const r = await this.load(trx, id);
      if (r.reporter_id !== userId) throw err(404, 'NOT_FOUND', 'Report not found');
      if (r.status !== 'FIXED') throw err(409, 'FEEDBACK_STEP_NOT_ALLOWED', 'Only a report marked as fixed can be confirmed');
      await this.event(trx, id, userId, { kind: 'STATUS', from: 'FIXED', to: 'CLOSED', body: 'Confirmed by the person who reported it' }); await this.touch(trx, id, { status: 'CLOSED', closed_at: sql`now()` });
    });
    return this.get(userId, id);
  }

  /** The problem is back, or the answer did not help. */
  async reopen(userId: string, id: string, i: z.infer<typeof Reopen>) {
    const mgr = await this.manager(userId);
    await this.tdb.tx(async (trx) => {
      const r = await this.load(trx, id);
      if (r.reporter_id !== userId && !mgr) throw err(404, 'NOT_FOUND', 'Report not found');
      if (!['FIXED', 'CLOSED', 'WONT_FIX', 'DUPLICATE'].includes(r.status)) throw err(409, 'FEEDBACK_STEP_NOT_ALLOWED', 'This report is still open');
      await this.event(trx, id, userId, { kind: 'STATUS', from: r.status, to: 'REOPENED', body: i.note }); await this.touch(trx, id, { status: 'REOPENED', resolved_at: null, closed_at: null });
      await this.audit.record(trx, { action: 'feedback.reopen', resourceType: 'feedback_ticket', resourceId: id, before: { status: r.status } });
    });
    return this.get(userId, id);
  }

  /** People who can be given a report. */
  async team(userId: string) {
    if (!(await this.manager(userId))) throw err(403, 'PERMISSION_DENIED', 'Only the people who look after reports can see this');
    return this.tdb.tx(async (trx) => ({ items: (await sql<{ id: string; name: string }>`
      SELECT DISTINCT u.id, u.full_name AS name FROM staff_user u JOIN role_assignment a ON a.tenant_id = u.tenant_id AND a.user_id = u.id JOIN role_permission rp ON rp.tenant_id = a.tenant_id AND rp.role_id = a.role_id
      WHERE u.status = 'ACTIVE' AND rp.permission_key = 'feedback.manage' AND (a.valid_to IS NULL OR a.valid_to > now()) ORDER BY u.full_name`.execute(trx)).rows }));
  }
}

const me = () => currentTenant().actorId!;
@Controller('v1/feedback')
export class FeedbackController {
  constructor(@Inject(FeedbackService) private readonly svc: FeedbackService) {}
  @Authenticated() @Post() create(@Body() b: unknown) { return this.svc.create(me(), parse(Create, b)); }
  @Authenticated() @Get() list(@Query() q: unknown) { return this.svc.list(me(), parse(ListQ, q)); }
  @Authenticated() @Get('team') team() { return this.svc.team(me()); }
  @Authenticated() @Get(':id') get(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.get(me(), id); }
  @Authenticated() @HttpCode(200) @Post(':id/comments') comment(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.comment(me(), id, parse(Comment, b)); }
  @Authenticated() @HttpCode(200) @Post(':id/status') status(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.setStatus(me(), id, parse(StatusIn, b)); }
  @Authenticated() @HttpCode(200) @Post(':id/assign') assign(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.assign(me(), id, parse(Assign, b)); }
  @Authenticated() @HttpCode(200) @Post(':id/confirm') confirm(@Param('id', new ParseUUIDPipe()) id: string) { return this.svc.confirm(me(), id); }
  @Authenticated() @HttpCode(200) @Post(':id/reopen') reopen(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.reopen(me(), id, parse(Reopen, b)); }
}
