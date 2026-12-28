import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { fmt, type Trx } from '../companies/companies.service.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { money } from '../folio/schemas.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { uuid as uuidS } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

// Phase 2 F1 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): catering menus priced per head (21.11), the food and drink an event needs
// (21.12), and events sold as packages at a price per person (21.10), each part of the price charged as its own kind of revenue.

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const d10 = (v: unknown) => String(v instanceof Date ? v.toISOString() : v).slice(0, 10);
const hm = (v: unknown) => (v === null || v === undefined ? null : String(v).slice(0, 5));
export const MEALS = ['BREAKFAST', 'LUNCH', 'DINNER', 'HI_TEA', 'COFFEE_BREAK', 'RECEPTION', 'OTHER'] as const;

const menuFields = {
  name: z.string().trim().min(2).max(80), nameUr: z.string().trim().min(1).max(80).nullish(), meal: z.enum(MEALS),
  courses: z.array(z.string().trim().min(1).max(120)).max(30), pricePerHead: money, minCovers: z.number().int().min(1).max(5000).nullish(),
};
export const CreateMenu = z.object({ ...menuFields, courses: menuFields.courses.default([]) });
export const UpdateMenu = z.object({ name: menuFields.name.optional(), nameUr: menuFields.nameUr, meal: menuFields.meal.optional(), courses: menuFields.courses.optional(), pricePerHead: money.optional(),
  minCovers: menuFields.minCovers, active: z.boolean().optional(), version: z.number().int() });
const Part = z.object({ kind: z.enum(['HALL', 'MENU', 'ITEM']), name: z.string().trim().min(2).max(80).optional(), menuId: uuidS.nullish(), txnCode: z.enum(['FNB', 'MISC']).optional(), price: money })
  .refine((p) => (p.kind === 'MENU') === !!p.menuId, { message: 'A menu part names its menu, and only a menu part does', path: ['menuId'] })
  .refine((p) => p.kind === 'MENU' || !!p.name, { message: 'Name the part', path: ['name'] });
const parts = z.array(Part).min(1).max(12).refine((ps) => ps.filter((p) => p.kind === 'HALL').length <= 1, { message: 'A package has the hall once at most', path: [0] });
export const CreatePackage = z.object({ name: z.string().trim().min(2).max(80), nameUr: z.string().trim().min(1).max(80).nullish(), description: z.string().trim().max(500).nullish(), minGuests: z.number().int().min(1).max(5000).nullish(), parts });
export const UpdatePackage = z.object({ name: z.string().trim().min(2).max(80).optional(), nameUr: z.string().trim().min(1).max(80).nullish(), description: z.string().trim().max(500).nullish(),
  minGuests: z.number().int().min(1).max(5000).nullish(), parts: parts.optional(), active: z.boolean().optional(), version: z.number().int() });
export const CatalogueQuery = z.object({ all: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') });
export const AddFnb = z.object({ date, serveAt: time.nullish(), functionId: uuidS.nullish(), menuId: uuidS.nullish(), name: z.string().trim().min(2).max(120).optional(), unitPrice: money.optional(),
  quantity: z.number().int().min(1).max(5000), note: z.string().trim().max(300).nullish() })
  .refine((v) => (v.menuId ? v.name === undefined && v.unitPrice === undefined : !!v.name && v.unitPrice !== undefined), { message: 'Either a menu, or a name and a price', path: ['menuId'] });
export const UpdateFnb = z.object({ date: date.optional(), functionId: uuidS.nullish(), quantity: z.number().int().min(1).max(5000).optional(), serveAt: time.nullish(), note: z.string().trim().max(300).nullish(), version: z.number().int() });
export const SetPackage = z.object({ packageId: uuidS, guests: z.number().int().min(1).max(5000) });
export const ChargePackage = z.object({ guests: z.number().int().min(1).max(5000).optional() });

type Ev = { id: string; property_id: string; number: string; status: string; folio_id: string; first_date: string; last_date: string; package_id: string | null; package_name: string | null; package_guests: number | null;
  package_billed_guests: number | null; package_charged_at: Date | null };

/** Serves food and drink lines of an event: each is charged to the event's bill as food (unless the package already pays for it), once. */
export async function serveFnb(trx: Trx, folios: FolioService, a: { propertyId: string; event: { id: string; number: string; folio_id: string }; ids?: string[]; functionId?: string; businessDate: string; userId: string }) {
  let q = trx.selectFrom('event_fnb').selectAll().where('event_id', '=', a.event.id).where('status', '=', 'PLANNED');
  if (a.ids) q = q.where('id', 'in', a.ids.length ? a.ids : ['00000000-0000-0000-0000-000000000000']);
  if (a.functionId) q = q.where('space_booking_id', '=', a.functionId);
  const lines = await q.forUpdate().execute();
  if (!lines.length) return [];
  const f = await folios.folioRow(trx, a.propertyId, a.event.folio_id, true);
  if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The event’s bill is closed');
  for (const l of lines) {
    const amount = BigInt(l.unit_price_minor) * BigInt(l.quantity);
    const postingId = l.in_package || amount === 0n ? null : await folios.post(trx, { folioId: f.id, propertyId: a.propertyId, currency: f.currency, type: 'CHARGE', txnCode: 'FNB', amount, quantity: l.quantity, unitPrice: BigInt(l.unit_price_minor),
      businessDate: a.businessDate, sourceType: 'EVENT_FNB', sourceRef: l.id, description: `${a.event.number} · ${l.name} × ${l.quantity}`, idempotencyKey: `event-fnb:${l.id}`, userId: a.userId });
    await trx.updateTable('event_fnb').set({ status: 'SERVED', posting_id: postingId, served_at: new Date(), served_by: a.userId, version: sql`version + 1` } as never).where('id', '=', l.id).execute();
  }
  return lines.map((l) => l.id);
}

/** What the event's food, drink and package come to, for the event's view. */
export async function cateringView(trx: Trx, e: Ev, cur: string, functions: Array<{ id: string; eventName: string; status: string; amount: { amount: string } }>) {
  const [fnb, lines] = await Promise.all([
    trx.selectFrom('event_fnb as f').leftJoin('catering_menu as m', (j) => j.onRef('m.tenant_id', '=', 'f.tenant_id').onRef('m.id', '=', 'f.catering_menu_id'))
      .select(['f.id', 'f.on_date', 'f.serve_at', 'f.space_booking_id', 'f.catering_menu_id', 'f.name', 'f.quantity', 'f.unit_price_minor', 'f.in_package', 'f.note', 'f.status', 'f.posting_id', 'f.version', 'm.courses', 'm.meal', 'm.name_ur'])
      .where('f.event_id', '=', e.id).orderBy('f.on_date').orderBy('f.serve_at').orderBy('f.created_at').execute(),
    e.package_id ? trx.selectFrom('event_package_line').selectAll().where('event_id', '=', e.id).orderBy('sort_order').execute() : Promise.resolve([]),
  ]);
  const live = fnb.filter((l) => l.status !== 'CANCELLED');
  const fnbMinor = live.filter((l) => !l.in_package).reduce((s, l) => s + BigInt(l.unit_price_minor) * BigInt(l.quantity), 0n);
  const perHead = lines.reduce((s, l) => s + BigInt(l.price_minor), 0n);
  const heads = BigInt(e.package_billed_guests ?? e.package_guests ?? 0);
  const halls = functions.filter((f) => f.status !== 'CANCELLED').reduce((s, f) => s + Money.parse(f.amount.amount, cur).minor, 0n);
  return {
    fnb: fnb.map((l) => ({ id: l.id, date: d10(l.on_date), serveAt: hm(l.serve_at), functionId: l.space_booking_id, function: l.space_booking_id ? (functions.find((f) => f.id === l.space_booking_id)?.eventName ?? null) : null,
      menuId: l.catering_menu_id, meal: l.meal ?? null, courses: l.courses ?? [], nameUr: l.name_ur ?? null, name: l.name, quantity: l.quantity, unitPrice: fmt(l.unit_price_minor, cur),
      total: fmt((BigInt(l.unit_price_minor) * BigInt(l.quantity)).toString(), cur), inPackage: l.in_package, note: l.note, status: l.status, charged: !!l.posting_id, version: l.version })),
    package: e.package_id ? { id: e.package_id, name: e.package_name!, guests: e.package_guests!, billedGuests: e.package_billed_guests, chargedAt: e.package_charged_at, perHead: fmt(perHead.toString(), cur),
      total: fmt((perHead * heads).toString(), cur), includesHall: lines.some((l) => l.kind === 'HALL'),
      lines: lines.map((l) => ({ kind: l.kind, name: l.name, txnCode: l.txn_code, price: fmt(l.price_minor, cur), menuId: l.catering_menu_id })) } : null,
    estimate: { halls: fmt(halls.toString(), cur), fnb: fmt(fnbMinor.toString(), cur), package: fmt((perHead * heads).toString(), cur), total: fmt((halls + fnbMinor + perHead * heads).toString(), cur) },
  };
}

@Injectable()
export class CateringService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}
  private minor = (v: string, cur: string) => Money.parse(v, cur).minor;
  private async cur(trx: Trx, propertyId: string) { return (await this.folios.property(trx, propertyId)).currency; }
  private unique(e: unknown, what: string): never {
    if ((e as { code?: string }).code === '23505') throw fail(409, 'NAME_TAKEN', `There is already ${what} with that name`);
    throw e;
  }

  // ───────────── menus ─────────────
  private menuView(m: { id: string; name: string; name_ur: string | null; meal: string; courses: string[]; price_per_head_minor: string; min_covers: number | null; active: boolean; version: number }, cur: string) {
    return { id: m.id, name: m.name, nameUr: m.name_ur, meal: m.meal, courses: m.courses, pricePerHead: fmt(m.price_per_head_minor, cur), minCovers: m.min_covers, active: m.active, version: m.version };
  }
  async menus(propertyId: string, all: boolean) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const rows = await trx.selectFrom('catering_menu').selectAll().where('property_id', '=', propertyId).$if(!all, (q) => q.where('active', '=', true)).orderBy('name').execute();
      return { items: rows.map((m) => this.menuView(m, cur)) };
    });
  }
  async createMenu(propertyId: string, userId: string, i: z.infer<typeof CreateMenu>) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const m = await trx.insertInto('catering_menu').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, name: i.name, name_ur: i.nameUr ?? null, meal: i.meal, courses: i.courses,
        price_per_head_minor: this.minor(i.pricePerHead, cur).toString(), min_covers: i.minCovers ?? null, created_by: userId } as never).returningAll().executeTakeFirstOrThrow().catch((e) => this.unique(e, 'a menu'));
      await this.audit.record(trx, { action: 'catering.menu.create', resourceType: 'catering_menu', resourceId: m.id, propertyId, after: { name: i.name, meal: i.meal, perHead: i.pricePerHead } });
      return this.menuView(m, cur);
    });
  }
  async updateMenu(propertyId: string, id: string, i: z.infer<typeof UpdateMenu>) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const m = await trx.selectFrom('catering_menu').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!m) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Menu not found' });
      if (m.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this menu. Reload and try again.');
      const set: Record<string, unknown> = { version: sql`version + 1`, updated_at: new Date() };
      if (i.name !== undefined) set.name = i.name; if (i.nameUr !== undefined) set.name_ur = i.nameUr; if (i.meal !== undefined) set.meal = i.meal; if (i.courses !== undefined) set.courses = i.courses;
      if (i.pricePerHead !== undefined) set.price_per_head_minor = this.minor(i.pricePerHead, cur).toString(); if (i.minCovers !== undefined) set.min_covers = i.minCovers; if (i.active !== undefined) set.active = i.active;
      const u = await trx.updateTable('catering_menu').set(set as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow().catch((e) => this.unique(e, 'a menu'));
      await this.audit.record(trx, { action: 'catering.menu.update', resourceType: 'catering_menu', resourceId: id, propertyId, before: { name: m.name, perHead: m.price_per_head_minor, active: m.active }, after: { name: u.name, perHead: u.price_per_head_minor, active: u.active } });
      return this.menuView(u, cur);
    });
  }

  // ───────────── packages ─────────────
  private async packageView(trx: Trx, ids: string[], cur: string) {
    if (!ids.length) return [];
    const [ps, pts] = await Promise.all([trx.selectFrom('event_package').selectAll().where('id', 'in', ids).orderBy('name').execute(),
      trx.selectFrom('event_package_part').selectAll().where('package_id', 'in', ids).orderBy('sort_order').execute()]);
    return ps.map((p) => { const own = pts.filter((x) => x.package_id === p.id);
      return { id: p.id, name: p.name, nameUr: p.name_ur, description: p.description, minGuests: p.min_guests, active: p.active, version: p.version,
        perHead: fmt(own.reduce((s, x) => s + BigInt(x.price_minor), 0n).toString(), cur),
        parts: own.map((x) => ({ id: x.id, kind: x.kind, name: x.name, menuId: x.catering_menu_id, txnCode: x.txn_code, price: fmt(x.price_minor, cur) })) }; });
  }
  async packages(propertyId: string, all: boolean) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const ids = (await trx.selectFrom('event_package').select('id').where('property_id', '=', propertyId).$if(!all, (q) => q.where('active', '=', true)).execute()).map((x) => x.id);
      return { items: await this.packageView(trx, ids, cur) };
    });
  }
  private async writeParts(trx: Trx, propertyId: string, packageId: string, list: z.infer<typeof parts>, cur: string) {
    const menuIds = list.filter((p) => p.menuId).map((p) => p.menuId!);
    const menus = menuIds.length ? await trx.selectFrom('catering_menu').select(['id', 'name']).where('id', 'in', menuIds).where('property_id', '=', propertyId).execute() : [];
    for (const id of menuIds) if (!menus.some((m) => m.id === id)) throw fail(422, 'MENU_NOT_FOUND', 'That menu is not one of this branch’s');
    await trx.deleteFrom('event_package_part').where('package_id', '=', packageId).execute();
    let n = 0;
    for (const p of list) {
      await trx.insertInto('event_package_part').values({ tenant_id: currentTenant().tenantId, package_id: packageId, sort_order: n++, kind: p.kind, name: p.name ?? menus.find((m) => m.id === p.menuId)!.name,
        catering_menu_id: p.menuId ?? null, txn_code: p.kind === 'HALL' ? 'HALL' : p.kind === 'MENU' ? 'FNB' : (p.txnCode ?? 'FNB'), price_minor: this.minor(p.price, cur).toString() } as never).execute();
    }
  }
  async createPackage(propertyId: string, userId: string, i: z.infer<typeof CreatePackage>) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const p = await trx.insertInto('event_package').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, name: i.name, name_ur: i.nameUr ?? null, description: i.description ?? null, min_guests: i.minGuests ?? null, created_by: userId } as never)
        .returning('id').executeTakeFirstOrThrow().catch((e) => this.unique(e, 'a package'));
      await this.writeParts(trx, propertyId, p.id, i.parts, cur);
      const [v] = await this.packageView(trx, [p.id], cur);
      await this.audit.record(trx, { action: 'catering.package.create', resourceType: 'event_package', resourceId: p.id, propertyId, after: { name: i.name, perHead: v!.perHead.amount, parts: i.parts.length } });
      return v!;
    });
  }
  async updatePackage(propertyId: string, id: string, i: z.infer<typeof UpdatePackage>) {
    return this.tdb.tx(async (trx) => {
      const cur = await this.cur(trx, propertyId);
      const p = await trx.selectFrom('event_package').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Package not found' });
      if (p.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this package. Reload and try again.');
      const [before] = await this.packageView(trx, [id], cur);
      const set: Record<string, unknown> = { version: sql`version + 1`, updated_at: new Date() };
      if (i.name !== undefined) set.name = i.name; if (i.nameUr !== undefined) set.name_ur = i.nameUr; if (i.description !== undefined) set.description = i.description;
      if (i.minGuests !== undefined) set.min_guests = i.minGuests; if (i.active !== undefined) set.active = i.active;
      await trx.updateTable('event_package').set(set as never).where('id', '=', id).execute().catch((e) => this.unique(e, 'a package'));
      if (i.parts) await this.writeParts(trx, propertyId, id, i.parts, cur);                 // events already sold on it keep the parts they were sold with
      const [v] = await this.packageView(trx, [id], cur);
      await this.audit.record(trx, { action: 'catering.package.update', resourceType: 'event_package', resourceId: id, propertyId, before: { name: before!.name, perHead: before!.perHead.amount, active: before!.active }, after: { name: v!.name, perHead: v!.perHead.amount, active: v!.active } });
      return v!;
    });
  }

  // ───────────── on the event ─────────────
  private async event(trx: Trx, propertyId: string, id: string) {
    const e = await trx.selectFrom('event').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
    if (!e) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Event not found' });
    if (e.status === 'CANCELLED') throw fail(409, 'EVENT_CANCELLED', 'This event is cancelled');
    return { ...e, first_date: d10(e.first_date), last_date: d10(e.last_date) } as typeof e & Ev;
  }
  private async bd(trx: Trx, propertyId: string) { return d10((await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow()).business_date); }

  async addFnb(propertyId: string, eventId: string, userId: string, i: z.infer<typeof AddFnb>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId); const cur = await this.cur(trx, propertyId);
      if (i.date < e.first_date || i.date > e.last_date) throw fail(422, 'OUTSIDE_EVENT_DATES', `The event runs from ${e.first_date} to ${e.last_date}`);
      if (i.functionId) await this.functionOn(trx, propertyId, eventId, i.functionId, i.date);
      let name = i.name, unit = i.unitPrice !== undefined ? this.minor(i.unitPrice, cur) : 0n;
      if (i.menuId) {
        const m = await trx.selectFrom('catering_menu').selectAll().where('id', '=', i.menuId).where('property_id', '=', propertyId).executeTakeFirst();
        if (!m || !m.active) throw fail(422, 'MENU_NOT_FOUND', 'That menu is not offered');
        if (m.min_covers && i.quantity < m.min_covers) throw fail(422, 'BELOW_MINIMUM', `This menu is served for ${m.min_covers} or more`, { minimum: m.min_covers });
        name = m.name; unit = BigInt(m.price_per_head_minor);
      }
      const l = await trx.insertInto('event_fnb').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: eventId, on_date: i.date, serve_at: i.serveAt ?? null, space_booking_id: i.functionId ?? null,
        catering_menu_id: i.menuId ?? null, name: name!, quantity: i.quantity, unit_price_minor: unit.toString(), note: i.note ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'event.fnb.add', resourceType: 'event', resourceId: eventId, propertyId, after: { line: l.id, name, quantity: i.quantity, unit: unit.toString(), date: i.date } });
      return { id: l.id };
    });
  }
  /** A function of this event still to come, on the day given: its food is served at it. */
  private async functionOn(trx: Trx, propertyId: string, eventId: string, functionId: string, day: string) {
    const f = await trx.selectFrom('space_booking').select(['status', 'starts_at']).where('id', '=', functionId).where('event_id', '=', eventId).executeTakeFirst();
    if (!f || f.status !== 'BOOKED') throw fail(422, 'FUNCTION_UNKNOWN', 'That is not one of this event’s functions still to come');
    const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow()).timezone;
    const on = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(f.starts_at);
    if (on !== day) throw fail(422, 'FUNCTION_OTHER_DAY', `That function is on ${on}`, { date: on });
  }
  private async line(trx: Trx, eventId: string, lineId: string) {
    const l = await trx.selectFrom('event_fnb').selectAll().where('id', '=', lineId).where('event_id', '=', eventId).forUpdate().executeTakeFirst();
    if (!l) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Food and drink line not found' });
    if (l.status !== 'PLANNED') throw fail(409, 'LINE_DONE', l.status === 'SERVED' ? 'This has been served already' : 'This was cancelled');
    return l;
  }
  async updateFnb(propertyId: string, eventId: string, lineId: string, i: z.infer<typeof UpdateFnb>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId); const l = await this.line(trx, eventId, lineId);
      if (l.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'Someone else changed this line. Reload and try again.');
      if (l.in_package && i.quantity !== undefined && i.quantity !== l.quantity) throw fail(409, 'IN_PACKAGE', 'The package’s food is for its guests: change the guests on the package');
      if (i.quantity !== undefined && l.catering_menu_id && !l.in_package) {
        const m = await trx.selectFrom('catering_menu').select('min_covers').where('id', '=', l.catering_menu_id).executeTakeFirstOrThrow();
        if (m.min_covers && i.quantity < m.min_covers) throw fail(422, 'BELOW_MINIMUM', `This menu is served for ${m.min_covers} or more`, { minimum: m.min_covers });
      }
      const day = i.date ?? d10(l.on_date), fn = i.functionId !== undefined ? i.functionId : l.space_booking_id;
      if (day < e.first_date || day > e.last_date) throw fail(422, 'OUTSIDE_EVENT_DATES', `The event runs from ${e.first_date} to ${e.last_date}`);
      if (fn && (i.date !== undefined || i.functionId !== undefined)) await this.functionOn(trx, propertyId, eventId, fn, day);
      const set: Record<string, unknown> = { version: sql`version + 1` };
      if (i.quantity !== undefined) set.quantity = i.quantity; if (i.serveAt !== undefined) set.serve_at = i.serveAt; if (i.note !== undefined) set.note = i.note;
      if (i.date !== undefined) set.on_date = i.date; if (i.functionId !== undefined) set.space_booking_id = i.functionId;
      await trx.updateTable('event_fnb').set(set as never).where('id', '=', lineId).execute();
      await this.audit.record(trx, { action: 'event.fnb.change', resourceType: 'event', resourceId: e.id, propertyId, before: { line: lineId, quantity: l.quantity, serveAt: hm(l.serve_at), date: d10(l.on_date), functionId: l.space_booking_id }, after: { quantity: i.quantity, serveAt: i.serveAt, date: i.date, functionId: i.functionId } });
      return { id: lineId };
    });
  }
  async removeFnb(propertyId: string, eventId: string, lineId: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId); const l = await this.line(trx, eventId, lineId);
      if (l.in_package) throw fail(409, 'IN_PACKAGE', 'This food comes with the package: take the package off to remove it');
      await trx.deleteFrom('event_fnb').where('id', '=', lineId).execute();
      await this.audit.record(trx, { action: 'event.fnb.remove', resourceType: 'event', resourceId: e.id, propertyId, before: { line: lineId, name: l.name, quantity: l.quantity, unit: l.unit_price_minor } });
    });
  }
  /** Served: on the event's bill as food, at the covers it was served for. Not before its day. */
  async serveFnb(propertyId: string, eventId: string, lineId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId); const l = await this.line(trx, eventId, lineId); const bd = await this.bd(trx, propertyId);
      if (d10(l.on_date) > bd) throw fail(409, 'NOT_STARTED', `This is for ${d10(l.on_date)}, which has not come yet`);
      await serveFnb(trx, this.folios, { propertyId, event: e, ids: [lineId], businessDate: bd, userId });
      await this.audit.record(trx, { action: 'event.fnb.serve', resourceType: 'event', resourceId: e.id, propertyId, after: { line: lineId, name: l.name, quantity: l.quantity } });
      return { id: lineId };
    });
  }

  /** Sell the event on a package for so many guests, or change the guests. A different package replaces the first, as long as nothing of it has been used. */
  async setPackage(propertyId: string, eventId: string, userId: string, i: z.infer<typeof SetPackage>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId);
      if (e.package_charged_at) throw fail(409, 'PACKAGE_CHARGED', 'The package is on the bill already');
      const p = await trx.selectFrom('event_package').selectAll().where('id', '=', i.packageId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!p || (!p.active && p.id !== e.package_id)) throw fail(422, 'PACKAGE_NOT_FOUND', 'That package is not offered');
      if (p.min_guests && i.guests < p.min_guests) throw fail(422, 'BELOW_MINIMUM', `This package is sold for ${p.min_guests} guests or more`, { minimum: p.min_guests });
      if (e.package_id === p.id) {
        await trx.updateTable('event_fnb').set({ quantity: i.guests, version: sql`version + 1` } as never).where('event_id', '=', eventId).where('in_package', '=', true).where('status', '=', 'PLANNED').execute();
      } else {
        const parts = await trx.selectFrom('event_package_part').selectAll().where('package_id', '=', p.id).orderBy('sort_order').execute();
        if (e.package_id) await this.dropPackage(trx, e, parts.some((x) => x.kind === 'HALL'));
        let n = 0;
        for (const x of parts) {
          await trx.insertInto('event_package_line').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: eventId, sort_order: n++, kind: x.kind, name: x.name, catering_menu_id: x.catering_menu_id, txn_code: x.txn_code, price_minor: x.price_minor } as never).execute();
          if (x.kind === 'MENU') await trx.insertInto('event_fnb').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, event_id: eventId, on_date: e.first_date, catering_menu_id: x.catering_menu_id, name: x.name,
            quantity: i.guests, unit_price_minor: '0', in_package: true, created_by: userId } as never).execute();
        }
      }
      await trx.updateTable('event').set({ package_id: p.id, package_name: p.name, package_guests: i.guests, version: sql`version + 1` } as never).where('id', '=', eventId).execute();
      await this.audit.record(trx, { action: 'event.package', resourceType: 'event', resourceId: eventId, propertyId, before: { package: e.package_name, guests: e.package_guests }, after: { package: p.name, guests: i.guests } });
      return { packageId: p.id };
    });
  }
  /** Takes the sold package off: its lines and its food still planned go. Not once anything of it has been used. */
  private async dropPackage(trx: Trx, e: Ev, nextHasHall = false) {
    const used = await trx.selectFrom('event_fnb').select('id').where('event_id', '=', e.id).where('in_package', '=', true).where('status', '=', 'SERVED').executeTakeFirst();
    const halls = nextHasHall ? undefined : await trx.selectFrom('space_booking').select('number').where('event_id', '=', e.id).where('in_package', '=', true).where('status', '<>', 'CANCELLED').executeTakeFirst();
    if (used || halls) throw fail(409, 'PACKAGE_IN_USE', halls ? `Function ${halls.number} is booked as part of the package` : 'Food from the package has been served');
    await trx.deleteFrom('event_fnb').where('event_id', '=', e.id).where('in_package', '=', true).where('status', '<>', 'SERVED').execute();
    await trx.deleteFrom('event_package_line').where('event_id', '=', e.id).execute();
  }
  async removePackage(propertyId: string, eventId: string) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId);
      if (!e.package_id) throw fail(409, 'NO_PACKAGE', 'The event is not sold on a package');
      if (e.package_charged_at) throw fail(409, 'PACKAGE_CHARGED', 'The package is on the bill already');
      await this.dropPackage(trx, e);
      await trx.updateTable('event').set({ package_id: null, package_name: null, package_guests: null, version: sql`version + 1` } as never).where('id', '=', eventId).execute();
      await this.audit.record(trx, { action: 'event.package.remove', resourceType: 'event', resourceId: eventId, propertyId, before: { package: e.package_name, guests: e.package_guests } });
    });
  }
  /** The package on the bill: each part at its price per person for the guests guaranteed (or more, if more came), as hall, food or other revenue. Once. */
  async chargePackage(propertyId: string, eventId: string, userId: string, i: z.infer<typeof ChargePackage>) {
    return this.tdb.tx(async (trx) => {
      const e = await this.event(trx, propertyId, eventId); const bd = await this.bd(trx, propertyId);
      if (!e.package_id) throw fail(409, 'NO_PACKAGE', 'The event is not sold on a package');
      if (e.package_charged_at) throw fail(409, 'PACKAGE_CHARGED', 'The package is on the bill already');
      if (bd < e.first_date) throw fail(409, 'NOT_STARTED', `The event starts on ${e.first_date}`);
      const f = await this.folios.folioRow(trx, propertyId, e.folio_id, true);
      if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'The event’s bill is closed');
      const heads = Math.max(e.package_guests!, i.guests ?? 0);
      const lines = await trx.selectFrom('event_package_line').selectAll().where('event_id', '=', eventId).orderBy('sort_order').execute();
      for (const l of lines) {
        if (BigInt(l.price_minor) === 0n) continue;
        const postingId = await this.folios.post(trx, { folioId: f.id, propertyId, currency: f.currency, type: 'CHARGE', txnCode: l.txn_code, amount: BigInt(l.price_minor) * BigInt(heads), quantity: heads, unitPrice: BigInt(l.price_minor),
          businessDate: bd, sourceType: 'EVENT_PACKAGE', sourceRef: l.id, description: `${e.number} · ${e.package_name} · ${l.name} × ${heads}`, idempotencyKey: `event-pkg:${l.id}`, userId });
        await trx.updateTable('event_package_line').set({ posting_id: postingId } as never).where('id', '=', l.id).execute();
      }
      await trx.updateTable('event').set({ package_charged_at: new Date(), package_charged_by: userId, package_billed_guests: heads, version: sql`version + 1` } as never).where('id', '=', eventId).execute();
      await this.audit.record(trx, { action: 'event.package.charge', resourceType: 'event', resourceId: eventId, propertyId, after: { package: e.package_name, guests: heads, guaranteed: e.package_guests } });
      await this.outbox.publish(trx, { aggregateType: 'event', aggregateId: eventId, eventType: 'EventPackageCharged', propertyId, businessDate: bd, payload: { eventId, guests: heads } });
      return { guests: heads };
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;

@Controller('v1/properties/:propertyId/catering-menus')
export class CateringMenusController {
  constructor(@Inject(CateringService) private readonly svc: CateringService) {}
  @Get() @RequirePermission('space.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.menus(pid, parse(CatalogueQuery, q).all); }
  @Post() @RequirePermission('space.manage', P)
  create(@Param('propertyId', uuid()) pid: string, @Body() body: unknown) { return this.svc.createMenu(pid, me(), parse(CreateMenu, body)); }
  @Patch(':id') @RequirePermission('space.manage', P)
  update(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.updateMenu(pid, id, parse(UpdateMenu, body)); }
}

@Controller('v1/properties/:propertyId/event-packages')
export class EventPackagesController {
  constructor(@Inject(CateringService) private readonly svc: CateringService) {}
  @Get() @RequirePermission('space.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.packages(pid, parse(CatalogueQuery, q).all); }
  @Post() @RequirePermission('space.manage', P)
  create(@Param('propertyId', uuid()) pid: string, @Body() body: unknown) { return this.svc.createPackage(pid, me(), parse(CreatePackage, body)); }
  @Patch(':id') @RequirePermission('space.manage', P)
  update(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.updatePackage(pid, id, parse(UpdatePackage, body)); }
}

@Controller('v1/properties/:propertyId/events/:id')
export class EventCateringController {
  constructor(@Inject(CateringService) private readonly svc: CateringService) {}
  @Post('fnb') @RequirePermission('space.book', P)
  addFnb(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.addFnb(pid, id, me(), parse(AddFnb, body)); }
  @Patch('fnb/:lineId') @RequirePermission('space.book', P)
  updateFnb(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('lineId', uuid()) lineId: string, @Body() body: unknown) { return this.svc.updateFnb(pid, id, lineId, parse(UpdateFnb, body)); }
  @Delete('fnb/:lineId') @RequirePermission('space.book', P) @HttpCode(204)
  removeFnb(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('lineId', uuid()) lineId: string) { return this.svc.removeFnb(pid, id, lineId); }
  @Post('fnb/:lineId/serve') @RequirePermission('space.book', P) @HttpCode(200)
  serve(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('lineId', uuid()) lineId: string) { return this.svc.serveFnb(pid, id, lineId, me()); }
  @Put('package') @RequirePermission('space.book', P)
  setPackage(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.setPackage(pid, id, me(), parse(SetPackage, body)); }
  @Delete('package') @RequirePermission('space.book', P) @HttpCode(204)
  removePackage(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.removePackage(pid, id); }
  @Post('package/charge') @RequirePermission('space.book', P) @HttpCode(200)
  charge(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() body: unknown) { return this.svc.chargePackage(pid, id, me(), parse(ChargePackage, body ?? {})); }
}
