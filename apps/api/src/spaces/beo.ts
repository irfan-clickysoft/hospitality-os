import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { RequirePermission } from '../authz/decorators.js';
import { type Trx } from '../companies/companies.service.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { uuid as uuidS } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { EventsService } from './events.js';

// Phase 2 F1 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): the banquet event order (21.16). The BEO is the event as each department
// works it, made from the event itself: the functions in the halls, the agenda, the food and drink, the package and what it all comes to, and
// what each department is asked to do. It is issued in numbered revisions, each kept as it was issued with the sections that changed since the
// one before, so the kitchen and the floor see what is new; the client's signature on the latest revision is recorded once.

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const DEPARTMENTS = ['KITCHEN', 'SERVICE', 'SETUP', 'AV', 'DECOR', 'FRONT_DESK', 'HOUSEKEEPING', 'SECURITY', 'ACCOUNTS', 'OTHER'] as const;
/** The parts of the BEO, in the order it prints them; a revision names those that changed since the one before. */
export const SECTIONS = ['event', 'package', 'functions', 'agenda', 'fnb', 'instructions', 'charges'] as const;
type Section = (typeof SECTIONS)[number];

export const AddInstruction = z.object({ department: z.enum(DEPARTMENTS), functionId: uuidS.nullish(), body: z.string().trim().min(2).max(1000) });
export const UpdateInstruction = z.object({ department: z.enum(DEPARTMENTS).optional(), functionId: uuidS.nullish(), body: z.string().trim().min(2).max(1000).optional(), version: z.number().int() });
export const IssueBeo = z.object({ note: z.string().trim().min(1).max(300).nullish() });
export const SignBeo = z.object({ signedBy: z.string().trim().min(2).max(160), signedOn: date });

/** The same value written the same way whatever order its keys come in: a revision comes back from jsonb with its keys reordered. */
export const canon = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
};
type Content = Record<Section, unknown>;
const changedSince = (now: Content, before: Content): Section[] => SECTIONS.filter((k) => canon(now[k]) !== canon(before[k]));

type EventView = Awaited<ReturnType<EventsService['viewIn']>>;
type InstructionRow = { id: string; department: string; space_booking_id: string | null; body: string; version: number; created_at: Date };
const deptOrder = (d: string) => DEPARTMENTS.indexOf(d as (typeof DEPARTMENTS)[number]);

/** The BEO as it stands: only what goes on paper, and nothing that changes as the event is worked (what was served, what was charged). */
export function beoContent(v: EventView, ins: InstructionRow[]): Content {
  const fns = v.functions.filter((f) => f.status !== 'CANCELLED');
  const fname = (id: string | null) => (id ? (v.functions.find((f) => f.id === id)?.eventName ?? null) : null);
  return {
    event: { number: v.number, name: v.name, kind: v.kind, status: v.status, contactName: v.contactName, contactPhone: v.contactPhone, contactEmail: v.contactEmail, company: v.company?.name ?? null,
      firstDate: v.firstDate, lastDate: v.lastDate, expectedGuests: v.expectedGuests, note: v.note, billNo: v.bill.folioNo },
    package: v.package ? { name: v.package.name, guests: v.package.guests, perHead: v.package.perHead, lines: v.package.lines.map((l) => ({ kind: l.kind, name: l.name, price: l.price })) } : null,
    functions: fns.map((f) => ({ date: f.date, startTime: f.startTime, endTime: f.endTime, hall: f.space, hallUr: f.spaceUr, title: f.eventName, setupStyle: f.setupStyle, attendees: f.attendees,
      inPackage: !!f.inPackage, amount: f.amount, note: f.note })),
    agenda: v.agenda.map((a) => ({ date: a.date, startTime: a.startTime, endTime: a.endTime, title: a.title, function: a.function, note: a.note })),
    fnb: v.fnb.filter((l) => l.status !== 'CANCELLED').map((l) => ({ date: l.date, serveAt: l.serveAt, function: l.function, name: l.name, nameUr: l.nameUr, meal: l.meal, courses: l.courses,
      quantity: l.quantity, unitPrice: l.unitPrice, total: l.total, inPackage: l.inPackage, note: l.note })),
    instructions: [...ins].sort((a, b) => deptOrder(a.department) - deptOrder(b.department) || +a.created_at - +b.created_at)
      .map((i) => ({ department: i.department, function: fname(i.space_booking_id), body: i.body })),
    charges: { halls: v.estimate.halls, fnb: v.estimate.fnb, package: v.estimate.package, total: v.estimate.total },
  };
}

@Injectable()
export class BeoService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(EventsService) private readonly events: EventsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private instructions(trx: Trx, eventId: string) {
    return trx.selectFrom('event_instruction').select(['id', 'department', 'space_booking_id', 'body', 'version', 'created_at']).where('event_id', '=', eventId).orderBy('created_at').execute();
  }
  private revisions(trx: Trx, eventId: string) {
    return sql<{ revision: number; content: Content; changed: string[]; note: string | null; issued_at: Date; issued_by: string | null; signed_by: string | null; signed_on: string | null;
        sign_recorded_at: Date | null; sign_recorded_by: string | null }>`
      SELECT b.revision, b.content, b.changed, b.note, b.issued_at, i.full_name AS issued_by, b.signed_by, b.signed_on::text, b.sign_recorded_at, r.full_name AS sign_recorded_by
      FROM event_beo b LEFT JOIN staff_user i ON i.tenant_id = b.tenant_id AND i.id = b.issued_by LEFT JOIN staff_user r ON r.tenant_id = b.tenant_id AND r.id = b.sign_recorded_by
      WHERE b.tenant_id = ${currentTenant().tenantId} AND b.event_id = ${eventId} ORDER BY b.revision`.execute(trx).then((x) => x.rows);
  }
  private meta(r: Awaited<ReturnType<BeoService['revisions']>>[number]) {
    return { revision: r.revision, changed: r.changed, note: r.note, issuedAt: r.issued_at, issuedBy: r.issued_by ?? '', signedBy: r.signed_by, signedOn: r.signed_on,
      signRecordedAt: r.sign_recorded_at, signRecordedBy: r.sign_recorded_by };
  }
  private async viewIn(trx: Trx, propertyId: string, eventId: string) {
    const v = await this.events.viewIn(trx, propertyId, eventId);
    const ins = await this.instructions(trx, eventId);
    const content = beoContent(v, ins);
    const revs = await this.revisions(trx, eventId);
    const latest = revs.at(-1);
    return {
      event: { id: v.id, number: v.number, name: v.name, status: v.status },
      current: content,
      // what is new since the latest revision; before the first, everything is
      changed: latest ? changedSince(content, latest.content) : [...SECTIONS],
      latest: latest?.revision ?? null,
      instructions: [...ins].sort((a, b) => deptOrder(a.department) - deptOrder(b.department) || +a.created_at - +b.created_at)
        .map((i) => ({ id: i.id, department: i.department, functionId: i.space_booking_id, function: i.space_booking_id ? (v.functions.find((f) => f.id === i.space_booking_id)?.eventName ?? null) : null, body: i.body, version: i.version })),
      revisions: revs.map((r) => this.meta(r)),
    };
  }
  async view(propertyId: string, eventId: string) { return this.tdb.tx((trx) => this.viewIn(trx, propertyId, eventId)); }

  /** One revision as it was issued. */
  async revision(propertyId: string, eventId: string, n: number) {
    return this.tdb.tx(async (trx) => {
      const v = await this.events.viewIn(trx, propertyId, eventId);
      const r = (await this.revisions(trx, eventId)).find((x) => x.revision === n);
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: `Event ${v.number} has no BEO revision ${n}` });
      return { ...this.meta(r), content: r.content };
    });
  }

  /** Issue the BEO as it stands as the next revision. Refused when nothing changed since the latest, and for an event with nothing to do yet. */
  async issue(propertyId: string, eventId: string, userId: string, i: z.infer<typeof IssueBeo>) {
    return this.tdb.tx(async (trx) => {
      const v = await this.events.viewIn(trx, propertyId, eventId, true);
      if (v.status === 'CANCELLED') throw fail(409, 'EVENT_CANCELLED', 'This event is cancelled');
      const content = beoContent(v, await this.instructions(trx, eventId));
      if (!(content.functions as unknown[]).length && !(content.fnb as unknown[]).length) throw fail(422, 'BEO_EMPTY', 'Add a function or the food and drink before issuing the BEO');
      const latest = (await this.revisions(trx, eventId)).at(-1);
      const changed = latest ? changedSince(content, latest.content) : [];
      if (latest && !changed.length) throw fail(409, 'BEO_UNCHANGED', `Nothing has changed since revision ${latest.revision}`, { revision: latest.revision });
      const revision = (latest?.revision ?? 0) + 1;
      await trx.insertInto('event_beo').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: eventId, revision, content: JSON.stringify(content), changed, note: i.note ?? null, issued_by: userId, issued_at: new Date(this.clock.now()) } as never).execute();
      await this.audit.record(trx, { action: 'event.beo.issue', resourceType: 'event', resourceId: eventId, propertyId, after: { revision, changed, note: i.note ?? null } });
      await this.outbox.publish(trx, { aggregateType: 'event', aggregateId: eventId, eventType: 'EventBeoIssued', propertyId, payload: { eventId, revision, changed } });
      return this.viewIn(trx, propertyId, eventId);
    });
  }

  /** Record that the client signed the latest revision: by whom and on which day. Once per revision. */
  async sign(propertyId: string, eventId: string, n: number, userId: string, i: z.infer<typeof SignBeo>) {
    return this.tdb.tx(async (trx) => {
      await this.events.viewIn(trx, propertyId, eventId, true);
      const r = await trx.selectFrom('event_beo as b').innerJoin('property as p', (j) => j.onRef('p.tenant_id', '=', 'b.tenant_id').onRef('p.id', '=', 'b.property_id'))
        .select(['b.id', 'b.signed_by']).select(sql<string>`(b.issued_at AT TIME ZONE p.timezone)::date::text`.as('issued_on'))
        .where('b.event_id', '=', eventId).where('b.revision', '=', n).forUpdate('b').executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: `There is no BEO revision ${n}` });
      const latest = (await trx.selectFrom('event_beo').select(sql<number>`max(revision)`.as('n')).where('event_id', '=', eventId).executeTakeFirstOrThrow()).n;
      if (n !== latest) throw fail(409, 'BEO_SUPERSEDED', `Revision ${latest} has been issued since; the client signs the latest`, { revision: latest });
      if (r.signed_by) throw fail(409, 'BEO_SIGNED', `Revision ${n} is signed already, by ${r.signed_by}`);
      // today on the calendar at the branch, not its business date: that waits for the night audit, and the client signs on the day they sign
      const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow()).timezone;
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(this.clock.now());
      if (i.signedOn > today) throw fail(422, 'SIGNED_LATER', 'The day it was signed cannot be after today', { date: today });
      if (i.signedOn < r.issued_on) throw fail(422, 'SIGNED_BEFORE_ISSUE', `Revision ${n} was issued on ${r.issued_on}`, { date: r.issued_on });
      await trx.updateTable('event_beo').set({ signed_by: i.signedBy, signed_on: i.signedOn, sign_recorded_by: userId, sign_recorded_at: new Date(this.clock.now()) }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'event.beo.sign', resourceType: 'event', resourceId: eventId, propertyId, after: { revision: n, signedBy: i.signedBy, signedOn: i.signedOn } });
      return this.viewIn(trx, propertyId, eventId);
    });
  }

  // ───────────── what each department is asked to do ─────────────
  private async live(trx: Trx, propertyId: string, eventId: string) {
    const v = await this.events.viewIn(trx, propertyId, eventId, true);
    if (v.status === 'CANCELLED') throw fail(409, 'EVENT_CANCELLED', 'This event is cancelled');
    return v;
  }
  private fn(v: EventView, functionId: string | null | undefined) {
    if (!functionId) return null;
    const f = v.functions.find((x) => x.id === functionId);
    if (!f || f.status === 'CANCELLED') throw fail(422, 'FUNCTION_UNKNOWN', 'That is not one of this event’s functions');
    return functionId;
  }
  async addInstruction(propertyId: string, eventId: string, userId: string, i: z.infer<typeof AddInstruction>) {
    return this.tdb.tx(async (trx) => {
      const v = await this.live(trx, propertyId, eventId);
      const row = await trx.insertInto('event_instruction').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: eventId, space_booking_id: this.fn(v, i.functionId),
        department: i.department, body: i.body, created_by: userId }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'event.instruction.add', resourceType: 'event', resourceId: eventId, propertyId, after: { id: row.id, department: i.department } });
      return this.viewIn(trx, propertyId, eventId);
    });
  }
  private async instruction(trx: Trx, eventId: string, id: string) {
    const r = await trx.selectFrom('event_instruction').selectAll().where('id', '=', id).where('event_id', '=', eventId).forUpdate().executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Instruction not found' });
    return r;
  }
  async updateInstruction(propertyId: string, eventId: string, id: string, userId: string, u: z.infer<typeof UpdateInstruction>) {
    return this.tdb.tx(async (trx) => {
      const v = await this.live(trx, propertyId, eventId);
      const r = await this.instruction(trx, eventId, id);
      if (r.version !== u.version) throw fail(412, 'VERSION_CONFLICT', 'Someone changed this instruction meanwhile; reload it');
      await trx.updateTable('event_instruction').set({
        ...(u.department ? { department: u.department } : {}), ...(u.body ? { body: u.body } : {}), ...(u.functionId !== undefined ? { space_booking_id: this.fn(v, u.functionId) } : {}),
        updated_by: userId, updated_at: new Date(this.clock.now()), version: r.version + 1 }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'event.instruction.update', resourceType: 'event', resourceId: eventId, propertyId, before: { id, department: r.department }, after: { id, department: u.department ?? r.department } });
      return this.viewIn(trx, propertyId, eventId);
    });
  }
  async removeInstruction(propertyId: string, eventId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      await this.live(trx, propertyId, eventId);
      const r = await this.instruction(trx, eventId, id);
      await trx.deleteFrom('event_instruction').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'event.instruction.remove', resourceType: 'event', resourceId: eventId, propertyId, before: { id, department: r.department, body: r.body } });
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

@Controller('v1/properties/:propertyId/events/:id')
export class EventBeoController {
  constructor(@Inject(BeoService) private readonly svc: BeoService) {}
  @Get('beo') @RequirePermission('space.view', P)
  view(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.view(pid, id); }
  @Get('beo/revisions/:revision') @RequirePermission('space.view', P)
  revision(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('revision', ParseIntPipe) n: number) { return this.svc.revision(pid, id, n); }
  @Post('beo/issue') @RequirePermission('space.book', P) @HttpCode(200)
  issue(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.issue(pid, id, me(), parse(IssueBeo, body ?? {})); }
  @Post('beo/revisions/:revision/sign') @RequirePermission('space.book', P) @HttpCode(200)
  sign(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('revision', ParseIntPipe) n: number, @Body() body: unknown) { return this.svc.sign(pid, id, n, me(), parse(SignBeo, body)); }
  @Post('instructions') @RequirePermission('space.book', P)
  add(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.addInstruction(pid, id, me(), parse(AddInstruction, body)); }
  @Patch('instructions/:instructionId') @RequirePermission('space.book', P)
  update(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('instructionId', uuid()) iid: string, @Body() body: unknown) {
    return this.svc.updateInstruction(pid, id, iid, me(), parse(UpdateInstruction, body));
  }
  @Delete('instructions/:instructionId') @RequirePermission('space.book', P) @HttpCode(204)
  remove(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('instructionId', uuid()) iid: string) { return this.svc.removeInstruction(pid, id, iid); }
}
