import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { fmt, type Trx } from '../companies/companies.service.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { InvoiceService } from '../invoices/invoice.service.js';
import * as IS from '../invoices/schemas.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { uuid as uuidS } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { cateringView } from './catering.js';
import { setupStyle } from './schemas.js';
import { SpacesService, type EventRef } from './spaces.service.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const KINDS = ['WEDDING', 'CONFERENCE', 'MEETING', 'PARTY', 'OTHER'] as const;
const d10 = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);

const Fields = {
  name: z.string().trim().min(2).max(160), kind: z.enum(KINDS), contactName: z.string().trim().min(2).max(160), contactPhone: z.string().trim().max(30).nullish(),
  contactEmail: z.string().trim().toLowerCase().email().max(200).nullish(), companyId: uuidS.nullish(), firstDate: date, lastDate: date,
  expectedGuests: z.number().int().min(1).max(5000).nullish(), note: z.string().trim().max(1000).nullish(),
};
const datesOk = (v: { firstDate?: string; lastDate?: string }) => !v.firstDate || !v.lastDate || (v.lastDate >= v.firstDate && days(v.firstDate, v.lastDate) <= 30);
export const CreateEvent = z.object({ ...Fields, status: z.enum(['TENTATIVE', 'DEFINITE']).default('TENTATIVE'), groupId: uuidS.nullish() })
  .refine(datesOk, { message: 'The last day is on or after the first, and an event runs up to 31 days', path: ['lastDate'] });
export const UpdateEvent = z.object({ name: Fields.name.optional(), kind: Fields.kind.optional(), contactName: Fields.contactName.optional(), contactPhone: Fields.contactPhone, contactEmail: Fields.contactEmail,
  companyId: Fields.companyId, firstDate: date.optional(), lastDate: date.optional(), expectedGuests: Fields.expectedGuests, note: Fields.note, version: z.number().int() });
export const SetEventStatus = z.object({ status: z.enum(['TENTATIVE', 'DEFINITE']) });
export const CancelEvent = z.object({ reason: z.string().trim().min(3).max(300) });
export const AddFunction = z.object({ spaceId: uuidS, title: z.string().trim().min(2).max(160), date, startTime: time, endTime: time, pricing: z.enum(['HOURLY', 'HALF_DAY', 'FULL_DAY']),
  setupStyle: setupStyle.nullish(), attendees: z.number().int().min(1).max(2000).nullish(), note: z.string().trim().max(300).nullish(),
  inPackage: z.boolean().optional() });     // the package pays for the hall; by default, when the event's package includes the hall
export const AddAgenda = z.object({ date, startTime: time, endTime: time.nullish(), title: z.string().trim().min(2).max(160), functionId: uuidS.nullish(), note: z.string().trim().max(300).nullish() })
  .refine((v) => !v.endTime || v.endTime > v.startTime, { message: 'It ends after it starts', path: ['endTime'] });
export const LinkGroup = z.object({ groupId: uuidS });
export const EventsQuery = z.object({ past: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
type EventRow = { id: string; property_id: string; number: string; name: string; kind: string; status: string; contact_name: string; contact_phone: string | null; contact_email: string | null; company_id: string | null; group_id: string | null;
  folio_id: string; first_date: string; last_date: string; expected_guests: number | null; note: string | null; cancel_reason: string | null; status_changed_at: Date | null; created_at: Date; version: number;
  package_id: string | null; package_name: string | null; package_guests: number | null; package_billed_guests: number | null; package_charged_at: Date | null };

/** Events: a wedding, a conference, any occasion as one record. Its functions are hall hires on the event's one bill; its guests' rooms are a
 *  group whose bill is that same bill; its agenda says what happens when. */
@Injectable()
export class EventsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(SpacesService) private readonly spaces: SpacesService,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  private async row(trx: Trx, propertyId: string, id: string, lock = false) {
    let q = trx.selectFrom('event').selectAll().where('id', '=', id).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const e = await q.executeTakeFirst();
    if (!e) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Event not found' });
    return { ...e, first_date: d10(e.first_date), last_date: d10(e.last_date) } as EventRow;
  }
  private live(e: EventRow) { if (e.status === 'CANCELLED') throw fail(409, 'EVENT_CANCELLED', 'This event is cancelled'); }
  private async company(trx: Trx, id: string | null | undefined) {
    if (!id) return;
    const c = await trx.selectFrom('company').select('status').where('id', '=', id).executeTakeFirst();
    if (!c) throw fail(422, 'COMPANY_NOT_FOUND', 'Company not found'); if (c.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'That company is archived');
  }
  private async newBill(trx: Trx, propertyId: string, groupId: string | null, companyId: string | null) {
    const p = await this.folios.property(trx, propertyId);
    const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'folio', 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
    return (await trx.insertInto('folio').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, folio_no: `${p.code}-F${seq.padStart(6, '0')}`, folio_type: 'MASTER', group_id: groupId, company_id: companyId, currency: p.currency } as never)
      .returning('id').executeTakeFirstOrThrow()).id;
  }
  /** A group the event's guests stay in: open, not lost, at this branch, and not another event's. */
  private async groupFor(trx: Trx, propertyId: string, groupId: string, eventId: string | null) {
    const g = await trx.selectFrom('reservation_group as g').leftJoin('group_block_status as s', (j) => j.onRef('s.tenant_id', '=', 'g.tenant_id').onRef('s.id', '=', 'g.block_status_id'))
      .select(['g.id', 'g.status', 'g.company_id', 's.lost']).where('g.id', '=', groupId).where('g.property_id', '=', propertyId).executeTakeFirst();
    if (!g) throw fail(422, 'GROUP_NOT_FOUND', 'Group not found at this branch');
    if (g.status !== 'OPEN' || g.lost) throw fail(409, 'GROUP_CLOSED', 'That group is cancelled or lost');
    const other = await trx.selectFrom('event').select('number').where('group_id', '=', groupId).$if(!!eventId, (q) => q.where('id', '<>', eventId!)).executeTakeFirst();
    if (other) throw fail(409, 'GROUP_HAS_EVENT', `That group's rooms are already part of event ${other.number}`);
    const master = await trx.selectFrom('folio').select(['id', 'status']).where('group_id', '=', groupId).where('status', '<>', 'VOID').executeTakeFirst();
    return { g, master };
  }

  // ───────────── reading ─────────────
  private async view(trx: Trx, e: EventRow) {
    const p = await this.folios.property(trx, e.property_id);
    const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', e.property_id).executeTakeFirstOrThrow()).timezone;
    const [bill, company, fns, agenda] = await Promise.all([
      trx.selectFrom('folio').select(['folio_no', 'balance_minor', 'status', 'group_id']).where('id', '=', e.folio_id).executeTakeFirstOrThrow(),
      e.company_id ? trx.selectFrom('company').select('name').where('id', '=', e.company_id).executeTakeFirst() : undefined,
      trx.selectFrom('space_booking').selectAll().where('event_id', '=', e.id).orderBy('starts_at').execute(),
      trx.selectFrom('event_agenda_item').selectAll().where('event_id', '=', e.id).orderBy('on_date').orderBy('starts_at').execute(),
    ]);
    const functions: Array<Awaited<ReturnType<SpacesService['bookingView']>>> = []; for (const b of fns) functions.push(await this.spaces.bookingView(trx, b, tz));
    const invoices = await trx.selectFrom('invoice').select(['id', 'number', 'doc_type', 'total_minor', 'currency']).where('folio_id', '=', e.folio_id).orderBy('issued_at').orderBy('number').execute();
    let group = null;
    if (e.group_id) {
      const g = await trx.selectFrom('reservation_group as g').leftJoin('group_block_status as s', (j) => j.onRef('s.tenant_id', '=', 'g.tenant_id').onRef('s.id', '=', 'g.block_status_id'))
        .select(['g.id', 'g.seq', 'g.name', 'g.status', 'g.cutoff_date', 's.name as stage', 'g.holds_rooms']).where('g.id', '=', e.group_id).executeTakeFirstOrThrow();
      const n = (await sql<{ asked: string; picked: string; bookings: string }>`SELECT coalesce(sum(n.rooms),0)::text AS asked, coalesce(sum(n.picked),0)::text AS picked,
          (SELECT count(*) FROM reservation r WHERE r.tenant_id = ${currentTenant().tenantId} AND r.group_id = ${e.group_id} AND r.status <> 'CANCELLED')::text AS bookings
        FROM group_block b JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id WHERE b.tenant_id = ${currentTenant().tenantId} AND b.group_id = ${e.group_id} AND b.released_at IS NULL`.execute(trx)).rows[0]!;
      group = { id: g.id, code: `GRP-${String(g.seq).padStart(4, '0')}`, name: g.name, status: g.status, stage: g.stage, holdsRooms: g.holds_rooms, cutoffDate: d10(g.cutoff_date), roomNights: Number(n.asked), pickedUp: Number(n.picked), bookings: Number(n.bookings) };
    }
    const live = fns.filter((b) => b.status !== 'CANCELLED');
    const catering = await cateringView(trx, e, p.currency, functions);
    const beo = await trx.selectFrom('event_beo').select(['revision', 'issued_at', 'signed_by', 'signed_on']).where('event_id', '=', e.id).orderBy('revision', 'desc').limit(1).executeTakeFirst();
    return { id: e.id, number: e.number, name: e.name, kind: e.kind, status: e.status, contactName: e.contact_name, contactPhone: e.contact_phone, contactEmail: e.contact_email,
      company: e.company_id ? { id: e.company_id, name: company?.name ?? '' } : null, firstDate: e.first_date, lastDate: e.last_date, expectedGuests: e.expected_guests, note: e.note, cancelReason: e.cancel_reason,
      statusChangedAt: e.status_changed_at, version: e.version,
      bill: { folioId: e.folio_id, folioNo: bill.folio_no, balance: fmt(bill.balance_minor, p.currency), status: bill.status, withGroup: !!bill.group_id },
      hallTotal: fmt(live.reduce((a, b) => a + BigInt(b.amount_minor), 0n).toString(), p.currency),
      group, functions, ...catering,
      beo: beo ? { revision: beo.revision, issuedAt: beo.issued_at, signedBy: beo.signed_by, signedOn: beo.signed_on ? d10(beo.signed_on) : null } : null,
      agenda: agenda.map((a) => ({ id: a.id, date: d10(a.on_date), startTime: String(a.starts_at).slice(0, 5), endTime: a.ends_at ? String(a.ends_at).slice(0, 5) : null, title: a.title, functionId: a.space_booking_id, note: a.note,
        function: a.space_booking_id ? (functions.find((f) => f.id === a.space_booking_id)?.eventName ?? null) : null })),
      invoices: invoices.map((x) => ({ id: x.id, number: x.number, docType: x.doc_type, total: fmt(x.total_minor, x.currency) })) };
  }
  async get(propertyId: string, id: string) { return this.tdb.tx(async (trx) => this.view(trx, await this.row(trx, propertyId, id))); }
  /** The event as its view shows it, in the caller's transaction: the banquet event order is made from it. */
  async viewIn(trx: Trx, propertyId: string, id: string, lock = false) { return this.view(trx, await this.row(trx, propertyId, id, lock)); }

  async list(propertyId: string, q: z.infer<typeof EventsQuery>) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['business_date', 'currency']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      const rows = await sql<{ id: string; number: string; name: string; kind: string; status: string; first_date: string; last_date: string; contact_name: string; company: string | null; expected_guests: number | null;
          functions: string; seq: number | null; balance_minor: string }>`
        SELECT e.id, e.number, e.name, e.kind, e.status, e.first_date::text, e.last_date::text, e.contact_name, c.name AS company, e.expected_guests, g.seq, f.balance_minor::text,
          (SELECT count(*) FROM space_booking b WHERE b.tenant_id = e.tenant_id AND b.event_id = e.id AND b.status <> 'CANCELLED')::text AS functions
        FROM event e JOIN folio f ON f.tenant_id = e.tenant_id AND f.id = e.folio_id LEFT JOIN company c ON c.tenant_id = e.tenant_id AND c.id = e.company_id
          LEFT JOIN reservation_group g ON g.tenant_id = e.tenant_id AND g.id = e.group_id
        WHERE e.tenant_id = ${currentTenant().tenantId} AND e.property_id = ${propertyId} ${q.past ? sql`` : sql`AND e.last_date >= ${p.business_date}::date`}
        ORDER BY ${q.past ? sql`e.first_date DESC` : sql`e.first_date`}, e.number LIMIT 300`.execute(trx);
      return { items: rows.rows.map((r) => ({ id: r.id, number: r.number, name: r.name, kind: r.kind, status: r.status, firstDate: r.first_date, lastDate: r.last_date, contactName: r.contact_name, company: r.company,
        expectedGuests: r.expected_guests, functions: Number(r.functions), group: r.seq ? `GRP-${String(r.seq).padStart(4, '0')}` : null, balance: fmt(r.balance_minor, p.currency) })) };
    });
  }

  // ───────────── the event ─────────────
  async create(propertyId: string, userId: string, i: z.infer<typeof CreateEvent>) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['code', 'business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      if (i.firstDate < d10(p.business_date)) throw fail(422, 'DATE_IN_PAST', 'That date has already passed');
      await this.company(trx, i.companyId);
      let folioId: string;
      if (i.groupId) {
        const { g, master } = await this.groupFor(trx, propertyId, i.groupId, null);
        folioId = master?.id ?? await this.newBill(trx, propertyId, g.id, i.companyId ?? g.company_id);       // the group's bill is the event's bill
      } else folioId = await this.newBill(trx, propertyId, null, i.companyId ?? null);
      const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'event', 1)
        ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
      const e = await trx.insertInto('event').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, number: `${p.code}-EV${seq.padStart(5, '0')}`, name: i.name, kind: i.kind, status: i.status,
        contact_name: i.contactName, contact_phone: i.contactPhone ?? null, contact_email: i.contactEmail ?? null, company_id: i.companyId ?? null, group_id: i.groupId ?? null, folio_id: folioId,
        first_date: i.firstDate, last_date: i.lastDate, expected_guests: i.expectedGuests ?? null, note: i.note ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'event.create', resourceType: 'event', resourceId: e.id, propertyId, after: { name: i.name, kind: i.kind, status: i.status, from: i.firstDate, to: i.lastDate, groupId: i.groupId ?? null } });
      await this.outbox.publish(trx, { aggregateType: 'event', aggregateId: e.id, eventType: 'EventCreated', propertyId, businessDate: d10(p.business_date), payload: { eventId: e.id } });
      return this.view(trx, await this.row(trx, propertyId, e.id));
    });
  }

  async update(propertyId: string, id: string, i: z.infer<typeof UpdateEvent>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id, true); this.live(e);
      if (e.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this event. Reload and try again.');
      const first = i.firstDate ?? e.first_date, last = i.lastDate ?? e.last_date;
      if (!datesOk({ firstDate: first, lastDate: last })) throw fail(422, 'DATES_INVALID', 'The last day is on or after the first, and an event runs up to 31 days');
      if (first !== e.first_date || last !== e.last_date) {
        const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow()).timezone;
        const out = (await trx.selectFrom('space_booking').select(['number', 'event_name', 'starts_at']).where('event_id', '=', id).where('status', '<>', 'CANCELLED').execute())
          .map((b) => ({ ...b, day: new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(b.starts_at) })).filter((b) => b.day < first || b.day > last);
        const lines = await trx.selectFrom('event_agenda_item').select(['title', 'on_date']).where('event_id', '=', id).execute();
        const outLines = lines.filter((a) => d10(a.on_date) < first || d10(a.on_date) > last);
        const outFood = (await trx.selectFrom('event_fnb').select(['name', 'on_date']).where('event_id', '=', id).where('status', '=', 'PLANNED').execute()).filter((x) => d10(x.on_date) < first || d10(x.on_date) > last);
        if (out.length || outLines.length || outFood.length) throw fail(409, 'OUTSIDE_EVENT_DATES', 'Some functions, agenda lines or food fall outside the new dates. Move or cancel them first.',
          { functions: out.map((b) => ({ number: b.number, title: b.event_name, date: b.day })), agenda: outLines.map((a) => ({ title: a.title, date: d10(a.on_date) })), fnb: outFood.map((x) => ({ name: x.name, date: d10(x.on_date) })) });
      }
      if (i.companyId !== undefined && i.companyId !== e.company_id) await this.company(trx, i.companyId);
      const m: Record<string, unknown> = {};
      if (i.name !== undefined) m.name = i.name; if (i.kind !== undefined) m.kind = i.kind; if (i.contactName !== undefined) m.contact_name = i.contactName; if (i.contactPhone !== undefined) m.contact_phone = i.contactPhone;
      if (i.contactEmail !== undefined) m.contact_email = i.contactEmail; if (i.companyId !== undefined) m.company_id = i.companyId; if (i.firstDate !== undefined) m.first_date = i.firstDate; if (i.lastDate !== undefined) m.last_date = i.lastDate;
      if (i.expectedGuests !== undefined) m.expected_guests = i.expectedGuests; if (i.note !== undefined) m.note = i.note;
      await trx.updateTable('event').set({ ...m, version: sql`version + 1` } as never).where('id', '=', id).execute();
      if (i.companyId !== undefined) await trx.updateTable('folio').set({ company_id: i.companyId ?? null } as never).where('id', '=', e.folio_id).where('group_id', 'is', null).execute();   // a group's bill keeps the group's payer
      await this.audit.record(trx, { action: 'event.update', resourceType: 'event', resourceId: id, propertyId, before: { name: e.name, from: e.first_date, to: e.last_date, companyId: e.company_id, guests: e.expected_guests }, after: m });
      return this.view(trx, await this.row(trx, propertyId, id));
    });
  }

  async setStatus(propertyId: string, id: string, userId: string, status: 'TENTATIVE' | 'DEFINITE') {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id, true); this.live(e);
      if (e.status === status) throw fail(409, 'NO_CHANGE', `The event is already ${status.toLowerCase()}`);
      await trx.updateTable('event').set({ status, status_changed_at: new Date(), status_changed_by: userId, version: sql`version + 1` } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'event.status', resourceType: 'event', resourceId: id, propertyId, before: { status: e.status }, after: { status } });
      return this.view(trx, await this.row(trx, propertyId, id));
    });
  }

  /** Cancels the event and the functions still to come. Not while a function is already on the bill, or money is on the bill: those are put right on the bill first. The group stays: its bookings are the group's to cancel. */
  async cancel(propertyId: string, id: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id, true); this.live(e);
      const done = await trx.selectFrom('space_booking').select('number').where('event_id', '=', id).where('status', '=', 'COMPLETED').execute();
      if (done.length) throw fail(409, 'EVENT_HAS_CHARGES', `${done.map((b) => b.number).join(', ')} already on the bill. Reverse the charge on the bill first.`);
      const served = await trx.selectFrom('event_fnb').select('name').where('event_id', '=', id).where('posting_id', 'is not', null).execute();
      if (served.length || e.package_charged_at) throw fail(409, 'EVENT_HAS_CHARGES', `${[...(e.package_charged_at ? [e.package_name!] : []), ...served.map((x) => x.name)].join(', ')} already on the bill. Reverse the charge on the bill first.`);
      const f = await this.folios.folioRow(trx, propertyId, e.folio_id, true);
      const own = !f.group_id;
      const posted = await trx.selectFrom('folio_posting').select('id').where('folio_id', '=', f.id).limit(1).executeTakeFirst();
      if (own && posted) throw fail(409, 'BILL_HAS_PAYMENTS', 'Money has been taken on this event’s bill. Refund it first, then cancel.');
      const fns = await trx.selectFrom('space_booking').select(['id', 'number']).where('event_id', '=', id).where('status', '=', 'BOOKED').execute();
      for (const b of fns) {
        await trx.updateTable('space_booking').set({ status: 'CANCELLED', cancel_reason: `Event cancelled: ${reason}`.slice(0, 300), cancelled_by: userId, version: sql`version + 1` } as never).where('id', '=', b.id).execute();
        await this.audit.record(trx, { action: 'space.cancel', resourceType: 'space_booking', resourceId: b.id, propertyId, before: { status: 'BOOKED' }, after: { status: 'CANCELLED' }, note: `Event ${e.number} cancelled` });
      }
      await trx.updateTable('event_fnb').set({ status: 'CANCELLED', version: sql`version + 1` } as never).where('event_id', '=', id).where('status', '=', 'PLANNED').execute();
      if (own) await trx.updateTable('folio').set({ status: 'VOID', closed_at: new Date() } as never).where('id', '=', f.id).execute();   // a group's bill stays the group's
      await trx.updateTable('event').set({ status: 'CANCELLED', cancel_reason: reason, status_changed_at: new Date(), status_changed_by: userId, version: sql`version + 1` } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'event.cancel', resourceType: 'event', resourceId: id, propertyId, before: { status: e.status }, after: { status: 'CANCELLED', functionsCancelled: fns.map((b) => b.number) }, note: reason });
      return this.view(trx, await this.row(trx, propertyId, id));
    });
  }

  /** The rooms: the event's guests stay in this group, and the group's bill and the event's bill become one. If the group already has a bill,
   *  the event moves onto it, as long as nothing is on the event's own bill yet. */
  async linkGroup(propertyId: string, id: string, groupId: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id, true); this.live(e);
      if (e.group_id) throw fail(409, e.group_id === groupId ? 'NO_CHANGE' : 'EVENT_HAS_GROUP', 'The event already has its group');
      const { g, master } = await this.groupFor(trx, propertyId, groupId, id);
      const bill = await this.folios.folioRow(trx, propertyId, e.folio_id, true);
      let folioId = e.folio_id;
      if (master && master.id !== bill.id) {
        const posted = await trx.selectFrom('folio_posting').select('id').where('folio_id', '=', bill.id).limit(1).executeTakeFirst();
        if (posted) throw fail(409, 'BOTH_HAVE_BILLS', 'The group already has its own bill, and the event’s bill has charges or money on it. Settle one of them first.');
        await trx.updateTable('folio').set({ status: 'VOID', closed_at: new Date() } as never).where('id', '=', bill.id).execute();
        await trx.updateTable('space_booking').set({ folio_id: master.id } as never).where('event_id', '=', id).where('status', '=', 'BOOKED').execute();
        folioId = master.id;
      } else if (!master) await trx.updateTable('folio').set({ group_id: g.id } as never).where('id', '=', bill.id).execute();
      await trx.updateTable('event').set({ group_id: groupId, folio_id: folioId, version: sql`version + 1` } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'event.group', resourceType: 'event', resourceId: id, propertyId, after: { groupId, folioId, tookGroupBill: folioId !== e.folio_id } });
      return this.view(trx, await this.row(trx, propertyId, id));
    });
  }

  // ───────────── functions and agenda ─────────────
  async addFunction(propertyId: string, id: string, userId: string, i: z.infer<typeof AddFunction>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id, true); this.live(e);
      const bill = await trx.selectFrom('folio').select('status').where('id', '=', e.folio_id).executeTakeFirstOrThrow();
      if (bill.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The event’s bill is closed');
      const hallInPackage = !!e.package_id && !!(await trx.selectFrom('event_package_line').select('id').where('event_id', '=', id).where('kind', '=', 'HALL').executeTakeFirst());
      if (i.inPackage && !hallInPackage) throw fail(422, 'NO_HALL_IN_PACKAGE', 'The event’s package does not include the hall');
      const ev: EventRef = { id, folioId: e.folio_id, companyId: e.company_id, firstDate: e.first_date, lastDate: e.last_date, inPackage: i.inPackage ?? hallInPackage };
      const f = await this.spaces.bookIn(trx, propertyId, userId, { spaceId: i.spaceId, eventName: i.title, hostName: e.contact_name, hostPhone: e.contact_phone, attendees: i.attendees ?? null, date: i.date,
        startTime: i.startTime, endTime: i.endTime, pricing: i.pricing, billTo: 'EVENT', setupStyle: i.setupStyle ?? null, note: i.note ?? null }, ev);
      await this.audit.record(trx, { action: 'event.function', resourceType: 'event', resourceId: id, propertyId, after: { function: f.number, title: i.title, date: i.date, inPackage: ev.inPackage } });
      return f;
    });
  }
  async addAgenda(propertyId: string, id: string, userId: string, i: z.infer<typeof AddAgenda>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id); this.live(e);
      if (i.date < e.first_date || i.date > e.last_date) throw fail(422, 'OUTSIDE_EVENT_DATES', `The event runs from ${e.first_date} to ${e.last_date}`);
      if (i.functionId) {
        const f = await trx.selectFrom('space_booking').select(['status']).where('id', '=', i.functionId).where('event_id', '=', id).executeTakeFirst();
        if (!f || f.status === 'CANCELLED') throw fail(422, 'FUNCTION_UNKNOWN', 'That is not one of this event’s functions');
      }
      const a = await trx.insertInto('event_agenda_item').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: id, on_date: i.date, starts_at: i.startTime, ends_at: i.endTime ?? null, title: i.title,
        space_booking_id: i.functionId ?? null, note: i.note ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'event.agenda.add', resourceType: 'event', resourceId: id, propertyId, after: { date: i.date, at: i.startTime, title: i.title } });
      return { id: a.id };
    });
  }
  async removeAgenda(propertyId: string, id: string, itemId: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.row(trx, propertyId, id); this.live(e);
      const a = await trx.deleteFrom('event_agenda_item').where('id', '=', itemId).where('event_id', '=', id).returning(['title', 'on_date', 'starts_at']).executeTakeFirst();
      if (!a) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Agenda line not found' });
      await this.audit.record(trx, { action: 'event.agenda.remove', resourceType: 'event', resourceId: id, propertyId, before: { title: a.title, date: d10(a.on_date), at: String(a.starts_at).slice(0, 5) } });
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

@Controller('v1/properties/:propertyId/events')
export class EventsController {
  constructor(@Inject(EventsService) private readonly svc: EventsService, @Inject(InvoiceService) private readonly invoices: InvoiceService) {}
  @Get() @RequirePermission('space.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.list(pid, parse(EventsQuery, q)); }
  @Post() @RequirePermission('space.book', P)
  create(@Param('propertyId', uuid()) pid: string, @Body() body: unknown) { return this.svc.create(pid, me(), parse(CreateEvent, body)); }
  @Get(':id') @RequirePermission('space.view', P)
  get(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.get(pid, id); }
  @Patch(':id') @RequirePermission('space.book', P)
  update(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.update(pid, id, parse(UpdateEvent, body)); }
  @Put(':id/status') @RequirePermission('space.book', P)
  status(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.setStatus(pid, id, me(), parse(SetEventStatus, body).status); }
  @Post(':id/cancel') @RequirePermission('space.book', P) @HttpCode(200)
  cancel(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.cancel(pid, id, me(), parse(CancelEvent, body).reason); }
  @Put(':id/group') @RequirePermission('space.book', P)
  group(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.linkGroup(pid, id, parse(LinkGroup, body).groupId); }
  @Post(':id/functions') @RequirePermission('space.book', P)
  addFunction(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.addFunction(pid, id, me(), parse(AddFunction, body)); }
  @Post(':id/agenda') @RequirePermission('space.book', P)
  addAgenda(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.addAgenda(pid, id, me(), parse(AddAgenda, body)); }
  @Delete(':id/agenda/:itemId') @RequirePermission('space.book', P) @HttpCode(204)
  removeAgenda(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('itemId', uuid()) itemId: string) { return this.svc.removeAgenda(pid, id, itemId); }
  /** Tax invoice for what is on the event's bill (its halls) and not invoiced yet; the guests' rooms are on the group's invoice. */
  @Post(':id/invoices') @RequirePermission('invoice.issue', P)
  invoice(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.invoices.issueForEvent(pid, id, me(), parse(IS.IssueInvoice, body ?? {})); }
}
