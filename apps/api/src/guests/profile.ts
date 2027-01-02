import { homeCountry } from '../common/home-country.js';
import { moveOccasions } from './occasions.js';
import { moveGuestLinks } from './links.js';
import { moveMembership } from '../loyalty/loyalty.js';
import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { businessCurrency } from '../companies/companies.service.js';
import { z } from 'zod';
import type { DB, RoomMatch } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { fmt } from '../folio/folio.service.js';
import { NOT_SPEND, SPEND } from './spend.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { sameName } from './match.js';
import { residencyOf } from './schemas.js';

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const ANY = { anyScope: true } as const;
const code = z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{1,29}$/, 'Use capital letters, digits and _');
const name = z.string().trim().min(2).max(60);
export const ROOM_MATCHES = ['HIGH_FLOOR', 'LOW_FLOOR', 'NON_SMOKING', 'SMOKING', 'ACCESSIBLE', 'TWIN', 'DOUBLE', 'CONNECTING'] as const;
export const CATEGORIES = ['PILLOW', 'FLOOR', 'DIET', 'DRINK', 'ROOM', 'PARKING', 'OTHER'] as const;
export const AddOption = z.object({ category: z.enum(CATEGORIES), name, nameUr: z.string().trim().max(60).optional(), roomMatch: z.enum(ROOM_MATCHES).nullish() }).strict();
export const EditOption = z.object({ name: name.optional(), nameUr: z.string().trim().max(60).nullish(), roomMatch: z.enum(ROOM_MATCHES).nullish(), active: z.boolean().optional(), sortOrder: z.number().int().min(0).max(9999).optional() }).strict();
export const AddLevel = z.object({ name, nameUr: z.string().trim().max(60).optional(), rank: z.number().int().min(1).max(9), amenity: z.string().trim().max(200).nullish(), arrivalAlert: z.string().trim().max(300).nullish() }).strict();
export const EditLevel = z.object({ name: name.optional(), nameUr: z.string().trim().max(60).nullish(), rank: z.number().int().min(1).max(9).optional(), amenity: z.string().trim().max(200).nullish(), arrivalAlert: z.string().trim().max(300).nullish(), active: z.boolean().optional() }).strict();
export const SetPreferences = z.object({ items: z.array(z.object({ optionId: z.string().uuid(), note: z.string().trim().max(200).optional() })).max(30) }).strict();
export const SetVip = z.object({ levelId: z.string().uuid().nullable() }).strict();
export const SetConsent = z.object({ channel: z.enum(['WHATSAPP', 'EMAIL', 'SMS']), purpose: z.enum(['SERVICE', 'MARKETING']), granted: z.boolean(), source: z.enum(['ASKED_AT_DESK', 'GUEST_FORM', 'GUEST_REQUEST', 'PHONE']) }).strict();
export const AskMerge = z.object({ keepId: z.string().uuid(), mergeId: z.string().uuid(), reason: z.string().trim().min(3).max(300) }).strict();
export const DecideMerge = z.object({ note: z.string().trim().max(300).optional() }).strict();

export const STANDARD_PREFERENCES: Array<{ category: typeof CATEGORIES[number]; code: string; name: string; nameUr: string; roomMatch: RoomMatch | null; sortOrder: number }> = [
  { category: 'PILLOW', code: 'SOFT_PILLOW', name: 'Soft pillow', nameUr: 'نرم تکیہ', roomMatch: null, sortOrder: 10 }, { category: 'PILLOW', code: 'FIRM_PILLOW', name: 'Firm pillow', nameUr: 'سخت تکیہ', roomMatch: null, sortOrder: 20 },
  { category: 'PILLOW', code: 'EXTRA_PILLOW', name: 'Extra pillow', nameUr: 'اضافی تکیہ', roomMatch: null, sortOrder: 30 },
  { category: 'FLOOR', code: 'HIGH_FLOOR', name: 'High floor', nameUr: 'اوپر کی منزل', roomMatch: 'HIGH_FLOOR', sortOrder: 40 }, { category: 'FLOOR', code: 'LOW_FLOOR', name: 'Low floor', nameUr: 'نیچے کی منزل', roomMatch: 'LOW_FLOOR', sortOrder: 50 },
  { category: 'DIET', code: 'VEGETARIAN', name: 'Vegetarian', nameUr: 'سبزی خور', roomMatch: null, sortOrder: 60 }, { category: 'DIET', code: 'LESS_SPICY', name: 'Less spicy food', nameUr: 'کم مرچ والا کھانا', roomMatch: null, sortOrder: 70 },
  { category: 'DIET', code: 'DIABETIC', name: 'Diabetic (no sugar)', nameUr: 'شوگر کے مریض (بغیر چینی)', roomMatch: null, sortOrder: 80 }, { category: 'DIET', code: 'NUT_ALLERGY', name: 'Nut allergy', nameUr: 'میوے سے الرجی', roomMatch: null, sortOrder: 90 },
  { category: 'ROOM', code: 'NON_SMOKING', name: 'Non-smoking room', nameUr: 'سگریٹ نوشی سے پاک کمرہ', roomMatch: 'NON_SMOKING', sortOrder: 100 }, { category: 'ROOM', code: 'TWIN_BEDS', name: 'Twin beds', nameUr: 'دو الگ بستر', roomMatch: 'TWIN', sortOrder: 110 },
  { category: 'ROOM', code: 'DOUBLE_BED', name: 'Double bed', nameUr: 'ڈبل بیڈ', roomMatch: 'DOUBLE', sortOrder: 120 }, { category: 'ROOM', code: 'ACCESSIBLE', name: 'Accessible room', nameUr: 'معذور افراد کے لیے موزوں کمرہ', roomMatch: 'ACCESSIBLE', sortOrder: 130 },
  { category: 'ROOM', code: 'CONNECTING', name: 'Connecting rooms', nameUr: 'ملحقہ کمرے', roomMatch: 'CONNECTING', sortOrder: 140 }, { category: 'ROOM', code: 'QUIET_ROOM', name: 'Quiet room', nameUr: 'پرسکون کمرہ', roomMatch: null, sortOrder: 150 },
  { category: 'DIET', code: 'FAVOURITE_DISHES', name: 'Favourite dishes', nameUr: 'پسندیدہ کھانے', roomMatch: null, sortOrder: 95 },
  { category: 'DRINK', code: 'WELCOME_BLACK_COFFEE', name: 'Welcome drink: black coffee, no sugar', nameUr: 'خیرمقدمی مشروب: بلیک کافی، بغیر چینی', roomMatch: null, sortOrder: 96 },
  { category: 'DRINK', code: 'WELCOME_TEA', name: 'Welcome drink: tea', nameUr: 'خیرمقدمی مشروب: چائے', roomMatch: null, sortOrder: 97 },
  { category: 'PARKING', code: 'PARKING_INSIDE', name: 'Parking inside the hotel', nameUr: 'ہوٹل کے اندر پارکنگ', roomMatch: null, sortOrder: 160 },
  { category: 'PARKING', code: 'WITH_DRIVER', name: 'Comes with a driver', nameUr: 'ڈرائیور کے ساتھ آتے ہیں', roomMatch: null, sortOrder: 170 },
];
export const STANDARD_VIP_LEVELS = [
  { code: 'REGULAR', name: 'Regular guest', nameUr: 'مستقل مہمان', rank: 1, amenity: 'Welcome note in the room', arrivalAlert: null },
  { code: 'VIP', name: 'VIP', nameUr: 'وی آئی پی', rank: 2, amenity: 'Fruit basket and welcome note', arrivalAlert: 'VIP arriving: tell the duty manager' },
  { code: 'VVIP', name: 'VVIP', nameUr: 'وی وی آئی پی', rank: 3, amenity: 'Flowers, fruit basket and welcome card', arrivalAlert: 'VVIP arriving: the general manager greets the guest' },
];
/** A new business starts with the standard lists; it can change them later. */
export async function seedGuestLists(trx: Trx, tenantId: string) {
  await trx.insertInto('preference_option').values(STANDARD_PREFERENCES.map((p) => ({ tenant_id: tenantId, category: p.category, code: p.code, name: p.name, name_ur: p.nameUr, room_match: p.roomMatch, sort_order: p.sortOrder }))).onConflict((oc) => oc.doNothing()).execute();
  await trx.insertInto('vip_level').values(STANDARD_VIP_LEVELS.map((l) => ({ tenant_id: tenantId, code: l.code, name: l.name, name_ur: l.nameUr, rank: l.rank, amenity: l.amenity, arrival_alert: l.arrivalAlert }))).onConflict((oc) => oc.doNothing()).execute();
}

/** What room choice knows about a room, for the guest's room preferences. */
export interface RoomFacts { floorRank: number | null; floorsTop: number | null; floorsBottom: number | null; smoking: boolean; accessible: boolean; bedConfig: string | null; connecting: boolean; bedType?: string | null }
/** One big bed: a double, queen or king. Two beds: twin. Where a room (or its type) has a bed type from the list (D4, 03.08) it decides; else the words describing the beds. */
const BIG_BED = ['DOUBLE', 'QUEEN', 'KING'];
/** Which of the guest's room rules a room meets. High floor: the top half of the floors; low floor: the bottom half. */
export function matchRoom(r: RoomFacts, wants: RoomMatch[]): RoomMatch[] {
  const bed = (r.bedConfig ?? '').toLowerCase();
  const mid = r.floorsTop !== null && r.floorsBottom !== null ? (r.floorsTop + r.floorsBottom) / 2 : null;
  return wants.filter((w) => {
    switch (w) {
      case 'HIGH_FLOOR': return r.floorRank !== null && mid !== null && r.floorsTop !== r.floorsBottom && r.floorRank > mid;
      case 'LOW_FLOOR': return r.floorRank !== null && mid !== null && r.floorsTop !== r.floorsBottom && r.floorRank < mid;
      case 'NON_SMOKING': return !r.smoking;
      case 'SMOKING': return r.smoking;
      case 'ACCESSIBLE': return r.accessible;
      case 'TWIN': return r.bedType ? r.bedType === 'TWIN' : /twin|2\s*single|two single/.test(bed);
      case 'DOUBLE': return r.bedType ? BIG_BED.includes(r.bedType) : /double|king|queen/.test(bed);
      case 'CONNECTING': return r.connecting;
      default: return false;
    }
  });
}
/** The room rules a guest's preferences carry (merged profiles excluded). */
export async function roomWantsOf(trx: Trx, guestId: string): Promise<Array<{ match: RoomMatch; name: string; nameUr: string | null }>> {
  const rows = await trx.selectFrom('guest_preference as p').innerJoin('preference_option as o', (j) => j.onRef('o.id', '=', 'p.option_id').onRef('o.tenant_id', '=', 'p.tenant_id'))
    .select(['o.room_match', 'o.name', 'o.name_ur']).where('p.guest_id', '=', guestId).where('o.room_match', 'is not', null).execute();
  return rows.map((r) => ({ match: r.room_match!, name: r.name, nameUr: r.name_ur }));
}
/** The facts of each room at a property, for matching. */
export async function roomFactsAt(trx: Trx, propertyId: string): Promise<Map<string, RoomFacts>> {
  const rows = await sql<{ id: string; rank: number | null; smoking: boolean; accessible: boolean; bed_config: string | null; bed_type: string | null; connecting_room_id: string | null }>`
    SELECT r.id, f.sort_order AS rank, r.smoking, r.accessible, coalesce(r.bed_config, t.bed_config) AS bed_config, coalesce(r.bed_type, t.bed_type) AS bed_type, r.connecting_room_id
    FROM room r LEFT JOIN floor f ON f.tenant_id = r.tenant_id AND f.id = r.floor_id JOIN room_type t ON t.tenant_id = r.tenant_id AND t.id = r.room_type_id
    WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId}`.execute(trx);
  const ranks = rows.rows.map((r) => r.rank).filter((x): x is number => x !== null);
  const top = ranks.length ? Math.max(...ranks) : null; const bottom = ranks.length ? Math.min(...ranks) : null;
  return new Map(rows.rows.map((r) => [r.id, { floorRank: r.rank, floorsTop: top, floorsBottom: bottom, smoking: !!r.smoking, accessible: !!r.accessible, bedConfig: r.bed_config, bedType: r.bed_type, connecting: !!r.connecting_room_id }]));
}

/** When a VIP books: housekeeping gets the level's amenity as a trace on the arrival day, and the desk gets the level's alert at check-in. */
export async function prepareVip(trx: Trx, propertyId: string, reservationId: string, guestId: string, arrival: string, userId: string, skip: { amenity?: boolean; alert?: boolean } = {}) {
  const v = await trx.selectFrom('guest as g').innerJoin('vip_level as l', (j) => j.onRef('l.id', '=', 'g.vip_level_id').onRef('l.tenant_id', '=', 'g.tenant_id'))
    .select(['l.name', 'l.amenity', 'l.arrival_alert', 'l.active']).where('g.id', '=', guestId).executeTakeFirst();
  if (!v || !v.active) return null;
  const tenant = currentTenant().tenantId;
  if (v.amenity && !skip.amenity) await trx.insertInto('trace').values({ tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, department: 'HOUSEKEEPING', due_date: arrival, message: `${v.name}: ${v.amenity}`.slice(0, 500), vip: true, created_by: userId }).execute();
  if (v.arrival_alert && !skip.alert) await trx.insertInto('reservation_alert').values({ tenant_id: tenant, property_id: propertyId, reservation_id: reservationId, moment: 'CHECK_IN', message: v.arrival_alert.slice(0, 500), vip: true, created_by: userId }).execute();
  return v.name;
}
/** A guest's level changed: their bookings that have not arrived take the new level's amenity and alert, in place of the old level's. What staff already did stays done and is not asked for again. */
export async function followVipLevel(trx: Trx, guestId: string, userId: string, now: Date) {
  const rows = await trx.selectFrom('reservation as r').innerJoin('reservation_room as l', (j) => j.onRef('l.reservation_id', '=', 'r.id').onRef('l.tenant_id', '=', 'r.tenant_id'))
    .select(['r.id', 'r.property_id', sql<string>`min(l.arrival)::text`.as('arrival')]).where('r.guest_id', '=', guestId).where('r.status', 'in', ['OPTION', 'CONFIRMED']).where('l.status', 'in', ['OPTION', 'CONFIRMED'])
    .groupBy(['r.id', 'r.property_id']).execute();
  for (const r of rows) {
    const off = { removed_by: userId, removed_at: now };
    await trx.updateTable('trace').set(off).where('reservation_id', '=', r.id).where('vip', '=', true).where('done_at', 'is', null).where('removed_at', 'is', null).execute();
    await trx.updateTable('reservation_alert').set(off).where('reservation_id', '=', r.id).where('vip', '=', true).where('done_at', 'is', null).where('removed_at', 'is', null).execute();
    const amenity = !!(await trx.selectFrom('trace').select('id').where('reservation_id', '=', r.id).where('vip', '=', true).where('done_at', 'is not', null).executeTakeFirst());
    const alert = !!(await trx.selectFrom('reservation_alert').select('id').where('reservation_id', '=', r.id).where('vip', '=', true).where('done_at', 'is not', null).executeTakeFirst());
    await prepareVip(trx, r.property_id, r.id, guestId, r.arrival, userId, { amenity, alert });
  }
}
/** A booking's dates changed: the amenity still to be prepared moves to the new arrival day. */
export async function followVipArrival(trx: Trx, reservationId: string) {
  await sql`UPDATE trace t SET due_date = a.arrival FROM (SELECT min(arrival) AS arrival FROM reservation_room WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${reservationId} AND status IN ('OPTION','CONFIRMED','CHECKED_IN')) a
    WHERE t.tenant_id = ${currentTenant().tenantId} AND t.reservation_id = ${reservationId} AND t.vip AND t.done_at IS NULL AND t.removed_at IS NULL AND a.arrival IS NOT NULL AND t.due_date <> a.arrival`.execute(trx);
}

/** Bookings, bills and records that belong to a guest, by table: all of them move to the profile kept in a merge. */
const OWNED = ['reservation', 'folio', 'quotation', 'case_record', 'damage_case', 'gate_visit', 'lost_found', 'waitlist_entry', 'room_share'] as const;   // room_share: a room they shared (D4)

/** What two profiles of the same name have in common. */
const alike = (a: { phone_norm: string | null; email: string | null }, b: { phone_norm: string | null; email: string | null }): string[] =>
  ['NAME', ...(a.phone_norm && a.phone_norm === b.phone_norm ? ['PHONE'] : []), ...(a.email && a.email.toLowerCase() === b.email?.toLowerCase() ? ['EMAIL'] : [])];

@Injectable()
export class GuestProfileService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}

  private async guest(trx: Trx, id: string) {
    const g = await trx.selectFrom('guest').selectAll().where('id', '=', id).executeTakeFirst();
    if (!g) throw err(404, 'NOT_FOUND', 'Guest not found'); return g;
  }
  private live = async (trx: Trx, id: string) => { const g = await this.guest(trx, id); if (g.merged_into) throw err(409, 'GUEST_MERGED', 'This profile was merged into another one'); return g; };

  // ───────────── the business's lists ─────────────
  private optionView = (o: { id: string; category: string; code: string; name: string; name_ur: string | null; room_match: string | null; active: boolean; sort_order: number }) => ({ id: o.id, category: o.category, code: o.code, name: o.name, nameUr: o.name_ur, roomMatch: o.room_match, active: o.active, sortOrder: o.sort_order });
  private levelView = (l: { id: string; code: string; name: string; name_ur: string | null; rank: number; amenity: string | null; arrival_alert: string | null; active: boolean }) => ({ id: l.id, code: l.code, name: l.name, nameUr: l.name_ur, rank: l.rank, amenity: l.amenity, arrivalAlert: l.arrival_alert, active: l.active });
  lists() {
    return this.tdb.tx(async (trx) => ({
      preferences: (await trx.selectFrom('preference_option').selectAll().orderBy('sort_order').orderBy('name').execute()).map(this.optionView),
      vipLevels: (await trx.selectFrom('vip_level').selectAll().orderBy('rank').execute()).map(this.levelView),
    }));
  }
  addOption(body: unknown) {
    const i = parse(AddOption, body);
    return this.tdb.tx(async (trx) => {
      const c = i.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'P_$1').slice(0, 30) || 'PREF';
      if (await trx.selectFrom('preference_option').select('id').where((e) => e.or([e('code', '=', c), e(sql`lower(name)`, '=', i.name.toLowerCase())])).executeTakeFirst()) throw err(409, 'PREFERENCE_EXISTS', 'There is already a preference with this name');
      const o = await trx.insertInto('preference_option').values({ tenant_id: currentTenant().tenantId, category: i.category, code: c, name: i.name, name_ur: i.nameUr || null, room_match: i.roomMatch ?? null, sort_order: 500 }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'preference_option.add', resourceType: 'preference_option', resourceId: o.id, after: this.optionView(o) });
      return this.optionView(o);
    });
  }
  editOption(id: string, body: unknown) {
    const i = parse(EditOption, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('preference_option').selectAll().where('id', '=', id).executeTakeFirst(); if (!before) throw err(404, 'NOT_FOUND', 'No such preference');
      const m: Record<string, unknown> = {};
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr || null; if (i.roomMatch !== undefined) m.room_match = i.roomMatch; if (i.active !== undefined) m.active = i.active; if (i.sortOrder !== undefined) m.sort_order = i.sortOrder;
      const o = Object.keys(m).length ? await trx.updateTable('preference_option').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow() : before;
      await this.audit.record(trx, { action: 'preference_option.update', resourceType: 'preference_option', resourceId: id, before: this.optionView(before), after: this.optionView(o) });
      return this.optionView(o);
    });
  }
  addLevel(body: unknown) {
    const i = parse(AddLevel, body);
    return this.tdb.tx(async (trx) => {
      const c = parse(code, i.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'L_$1').slice(0, 30) || 'LEVEL');
      if (await trx.selectFrom('vip_level').select('id').where((e) => e.or([e('code', '=', c), e(sql`lower(name)`, '=', i.name.toLowerCase())])).executeTakeFirst()) throw err(409, 'VIP_LEVEL_EXISTS', 'There is already a level with this name');
      const l = await trx.insertInto('vip_level').values({ tenant_id: currentTenant().tenantId, code: c, name: i.name, name_ur: i.nameUr || null, rank: i.rank, amenity: i.amenity || null, arrival_alert: i.arrivalAlert || null }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'vip_level.add', resourceType: 'vip_level', resourceId: l.id, after: this.levelView(l) });
      return this.levelView(l);
    });
  }
  editLevel(id: string, body: unknown) {
    const i = parse(EditLevel, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('vip_level').selectAll().where('id', '=', id).executeTakeFirst(); if (!before) throw err(404, 'NOT_FOUND', 'No such level');
      const m: Record<string, unknown> = {};
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr || null; if (i.rank !== undefined) m.rank = i.rank; if (i.amenity !== undefined) m.amenity = i.amenity || null; if (i.arrivalAlert !== undefined) m.arrival_alert = i.arrivalAlert || null; if (i.active !== undefined) m.active = i.active;
      const l = Object.keys(m).length ? await trx.updateTable('vip_level').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow() : before;
      await this.audit.record(trx, { action: 'vip_level.update', resourceType: 'vip_level', resourceId: id, before: this.levelView(before), after: this.levelView(l) });
      return this.levelView(l);
    });
  }

  // ───────────── one guest ─────────────
  /** A branch-scoped user sees the stays and the spending at the branches whose bookings and bills they may see; null: every branch. */
  private async seen(permission: string) { const b = await this.authz.allowedBranches(me(), permission); return b.all ? null : b.ids; }
  private async summaryIn(trx: Trx, id: string) {
    const [stayAt, spendAt] = [await this.seen('reservation.view'), await this.seen('folio.view')];
    const only = (col: ReturnType<typeof sql.ref>, ids: string[] | null) => (ids ? sql`AND ${col} = ANY(${ids}::uuid[])` : sql``);
    const st = await sql<{ stays: number; nights: number; first: string | null; last: string | null }>`
      SELECT count(DISTINCT r.id)::int AS stays, coalesce(sum(CASE WHEN l.status = 'CHECKED_OUT' THEN (l.departure - l.arrival) ELSE greatest(0, (SELECT p.business_date FROM property p WHERE p.tenant_id = r.tenant_id AND p.id = r.property_id) - l.arrival) END), 0)::int AS nights,
             min(l.arrival)::text AS first, max(l.arrival)::text AS last
      FROM reservation r JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id
      WHERE r.tenant_id = ${currentTenant().tenantId} AND l.status IN ('CHECKED_IN','CHECKED_OUT') ${only(sql.ref('r.property_id'), stayAt)}
        AND (r.guest_id = ${id} OR EXISTS (SELECT 1 FROM room_share s WHERE s.tenant_id = l.tenant_id AND s.reservation_room_id = l.id AND s.guest_id = ${id}))`.execute(trx);   // a room they shared (D4) is a stay of theirs
    const spend = await sql<{ txn_code: string; currency: string; minor: string }>`
      SELECT fp.txn_code, fp.currency, sum(fp.amount_minor)::text AS minor
      FROM folio_posting fp JOIN folio f ON f.tenant_id = fp.tenant_id AND f.id = fp.folio_id JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
      WHERE fp.tenant_id = ${currentTenant().tenantId}
        AND ((r.guest_id = ${id} AND NOT EXISTS (SELECT 1 FROM room_share s WHERE s.tenant_id = f.tenant_id AND s.folio_id = f.id))      -- a sharer's own bill (D4) is their spend, not the booker's
          OR EXISTS (SELECT 1 FROM room_share s WHERE s.tenant_id = f.tenant_id AND s.folio_id = f.id AND s.guest_id = ${id}))
        AND fp.posting_type IN ('CHARGE','DISCOUNT','ADJUSTMENT','REVERSAL') AND NOT (fp.txn_code = ANY(${NOT_SPEND}::text[])) AND fp.txn_code NOT LIKE 'PAY\\_%'
        ${only(sql.ref('f.property_id'), spendAt)}
      GROUP BY fp.txn_code, fp.currency`.execute(trx);
    const by = new Map<string, bigint>(); let cur = spend.rows[0]?.currency ?? await businessCurrency(trx); let total = 0n;
    for (const s of spend.rows) { const k = SPEND[s.txn_code] ?? 'OTHER'; by.set(k, (by.get(k) ?? 0n) + BigInt(s.minor)); total += BigInt(s.minor); cur = s.currency; }
    const row = st.rows[0]!;
    return { stays: row.stays, nights: row.nights, firstStay: row.first, lastStay: row.last, spend: { total: fmt(total, cur), byType: ['ROOM', 'FOOD', 'LAUNDRY', 'TRANSPORT', 'HALL', 'OTHER'].filter((k) => by.has(k)).map((k) => ({ type: k, amount: fmt(by.get(k)!, cur) })) } , onlyBranches: stayAt !== null || spendAt !== null };
  }
  /** What the guest ate and drank, from the kitchen's orders on their bookings at every branch: what they order most, and the orders of the last stay that had any. Orders are kept by room, so a companion's are among them. */
  private async foodIn(trx: Trx, id: string) {
    const t = currentTenant().tenantId;
    const from = sql`FROM fnb_order o JOIN reservation r ON r.tenant_id = o.tenant_id AND r.id = o.reservation_id JOIN property p ON p.tenant_id = o.tenant_id AND p.id = o.property_id JOIN fnb_order_line l ON l.tenant_id = o.tenant_id AND l.order_id = o.id
      WHERE o.tenant_id = ${t} AND r.guest_id = ${id} AND o.status NOT IN ('CANCELLED','TO_APPROVE')`;
    const most = await sql<{ name: string; quantity: number; orders: number; last: string }>`
      SELECT (array_agg(l.name ORDER BY o.created_at DESC))[1] AS name, sum(l.quantity)::int AS quantity, count(DISTINCT o.id)::int AS orders, max((o.created_at AT TIME ZONE p.timezone)::date)::text AS last
      ${from} GROUP BY lower(btrim(l.name)) ORDER BY orders DESC, quantity DESC, last DESC, name LIMIT 8`.execute(trx);
    if (!most.rows.length) return { most: [], lastStay: null };
    const last = await sql<{ reservation_id: string; branch: string; on: string; name: string; variant_name: string | null; quantity: number; note: string | null; order_note: string | null; modifiers: Array<{ name: string }> | null; removed: string[] }>`
      SELECT o.reservation_id, p.name AS branch, (o.created_at AT TIME ZONE p.timezone)::date::text AS on, l.name, l.variant_name, l.quantity, l.note, o.note AS order_note, l.modifiers, l.removed
      ${from} AND o.reservation_id = (SELECT o.reservation_id ${from} ORDER BY o.created_at DESC LIMIT 1) ORDER BY o.created_at DESC, l.name LIMIT 30`.execute(trx);
    return {
      most: most.rows,
      lastStay: { reservationId: last.rows[0]!.reservation_id, branch: last.rows[0]!.branch,
        items: last.rows.map((x) => ({ on: x.on, name: x.name, variant: x.variant_name, quantity: x.quantity, extras: (x.modifiers ?? []).map((m) => m.name), without: x.removed, note: [x.note, x.order_note].filter(Boolean).join(' · ') || null })) },
    };
  }
  /** Who may be this same person: a name that agrees and the same phone or e-mail. A shared phone alone is a family or an office, a name alone is a namesake. */
  private async duplicatesOf(trx: Trx, g: { id: string; phone_norm: string | null; email: string | null; full_name: string }) {
    if (!g.phone_norm && !g.email) return [];
    const rows = await trx.selectFrom('guest').select(['id', 'full_name', 'phone', 'email', 'phone_norm']).where('id', '<>', g.id).where('merged_into', 'is', null)
      .where((e) => e.or([...(g.phone_norm ? [e('phone_norm', '=', g.phone_norm)] : []), ...(g.email ? [e(sql`lower(email)`, '=', g.email.toLowerCase())] : [])])).orderBy('full_name').execute();
    return rows.filter((d) => sameName(d.full_name, g.full_name)).slice(0, 10).map((d) => ({ id: d.id, fullName: d.full_name, phone: d.phone, email: d.email, reasons: alike(d, g) }));
  }
  profile(id: string) {
    return this.tdb.tx(async (trx) => {
      const g = await this.guest(trx, id);
      const prefs = await trx.selectFrom('guest_preference as p').innerJoin('preference_option as o', (j) => j.onRef('o.id', '=', 'p.option_id').onRef('o.tenant_id', '=', 'p.tenant_id'))
        .select(['o.id', 'o.category', 'o.code', 'o.name', 'o.name_ur', 'o.room_match', 'p.note', 'p.source']).where('p.guest_id', '=', id).orderBy('o.sort_order').execute();
      const level = g.vip_level_id ? await trx.selectFrom('vip_level').selectAll().where('id', '=', g.vip_level_id).executeTakeFirst() : undefined;
      const consent = await trx.selectFrom('guest_consent as c').leftJoin('staff_user as s', 's.id', 'c.recorded_by').select(['c.channel', 'c.purpose', 'c.granted', 'c.source', 'c.recorded_at', 's.full_name as by']).where('c.guest_id', '=', id).execute();
      const merges = await trx.selectFrom('guest_merge as m').innerJoin('guest as a', (j) => j.onRef('a.id', '=', 'm.keep_id').onRef('a.tenant_id', '=', 'm.tenant_id')).innerJoin('guest as b', (j) => j.onRef('b.id', '=', 'm.merge_id').onRef('b.tenant_id', '=', 'm.tenant_id'))
        .leftJoin('staff_user as s', 's.id', 'm.requested_by').select(['m.id', 'm.keep_id', 'm.merge_id', 'a.full_name as keep_name', 'b.full_name as merge_name', 'm.reason', 'm.requested_by', 's.full_name as by', 'm.requested_at'])
        .where('m.status', '=', 'PENDING').where((e) => e.or([e('m.keep_id', '=', id), e('m.merge_id', '=', id)])).execute();
      return {
        guestId: id, mergedInto: g.merged_into,
        vipLevel: level ? this.levelView(level) : null,
        company: g.company_id ? (await trx.selectFrom('company').select(['id', 'name']).where('id', '=', g.company_id).executeTakeFirst()) ?? null : null,
        designation: g.designation,
        food: await this.foodIn(trx, id),
        preferences: prefs.map((p) => ({ optionId: p.id, category: p.category, code: p.code, name: p.name, nameUr: p.name_ur, roomMatch: p.room_match, note: p.note, source: p.source })),
        consent: consent.map((c) => ({ channel: c.channel, purpose: c.purpose, granted: c.granted, source: c.source, at: c.recorded_at, by: c.by })),
        summary: await this.summaryIn(trx, id),
        duplicates: g.merged_into ? [] : await this.duplicatesOf(trx, g),
        pendingMerges: merges.map((m) => ({ id: m.id, keepId: m.keep_id, keepName: m.keep_name, mergeId: m.merge_id, mergeName: m.merge_name, reason: m.reason, by: m.by, at: m.requested_at, mine: m.requested_by === me() })),
      };
    });
  }
  setPreferences(id: string, body: unknown) {
    const i = parse(SetPreferences, body);
    return this.tdb.tx(async (trx) => {
      await this.live(trx, id);
      const ids = [...new Set(i.items.map((x) => x.optionId))];
      if (ids.length) { const found = await trx.selectFrom('preference_option').select('id').where('id', 'in', ids).execute(); if (found.length !== ids.length) throw err(422, 'PREFERENCE_UNKNOWN', 'Choose preferences from the list'); }
      const had = await trx.selectFrom('guest_preference').select(['option_id', 'source', 'added_by', 'added_at']).where('guest_id', '=', id).execute(); const before = had.map((x) => x.option_id);
      await trx.deleteFrom('guest_preference').where('guest_id', '=', id).execute();
      // one kept keeps who added it (the guest, on their booking page, or a member of staff); one added now is the desk's
      if (ids.length) await trx.insertInto('guest_preference').values(ids.map((o) => { const old = had.find((x) => x.option_id === o); return { tenant_id: currentTenant().tenantId, guest_id: id, option_id: o, note: i.items.find((x) => x.optionId === o)?.note || null, ...(old ? { added_by: old.added_by, source: old.source, added_at: old.added_at } : { added_by: me() }) }; }) as never).execute();
      await this.audit.record(trx, { action: 'guest.preferences', resourceType: 'guest', resourceId: id, before: { options: before }, after: { options: ids } });
      return { ok: true };
    }).then(() => this.profile(id));
  }
  setVip(id: string, body: unknown) {
    const i = parse(SetVip, body);
    return this.tdb.tx(async (trx) => {
      const g = await this.live(trx, id);
      if (i.levelId && !(await trx.selectFrom('vip_level').select('id').where('id', '=', i.levelId).where('active', '=', true).executeTakeFirst())) throw err(422, 'VIP_LEVEL_UNKNOWN', 'Choose a level from the list');
      await trx.updateTable('guest').set({ vip_level_id: i.levelId, vip: !!i.levelId, version: sql`version + 1` } as never).where('id', '=', id).execute();
      if (i.levelId !== g.vip_level_id) await followVipLevel(trx, id, me(), new Date(this.clock.now()));
      await this.audit.record(trx, { action: 'guest.vip', resourceType: 'guest', resourceId: id, before: { levelId: g.vip_level_id }, after: { levelId: i.levelId } });
      return { ok: true };
    }).then(() => this.profile(id));
  }
  setConsent(id: string, body: unknown) {
    const i = parse(SetConsent, body);
    return this.tdb.tx(async (trx) => {
      await this.live(trx, id);
      const before = await trx.selectFrom('guest_consent').select(['granted', 'source']).where('guest_id', '=', id).where('channel', '=', i.channel).where('purpose', '=', i.purpose).executeTakeFirst();
      await trx.insertInto('guest_consent').values({ tenant_id: currentTenant().tenantId, guest_id: id, channel: i.channel, purpose: i.purpose, granted: i.granted, source: i.source, recorded_by: me(), recorded_at: new Date(this.clock.now()) })
        .onConflict((oc) => oc.columns(['tenant_id', 'guest_id', 'channel', 'purpose']).doUpdateSet({ granted: i.granted, source: i.source, recorded_by: me(), recorded_at: new Date(this.clock.now()) })).execute();
      await this.audit.record(trx, { action: 'guest.consent', resourceType: 'guest', resourceId: id, before: before ?? null, after: i });
      return { ok: true };
    }).then(() => this.profile(id));
  }

  // ───────────── duplicates and merging ─────────────
  /** Possible duplicates across the whole business: a name that agrees and the same phone or the same e-mail. */
  duplicates() {
    return this.tdb.tx(async (trx) => {
      const rows = (await sql<{ id: string; full_name: string; phone: string | null; phone_norm: string | null; email: string | null }>`
        SELECT id, full_name, phone, phone_norm, email FROM guest g WHERE tenant_id = ${currentTenant().tenantId} AND merged_into IS NULL AND (
          phone_norm IN (SELECT phone_norm FROM guest WHERE tenant_id = ${currentTenant().tenantId} AND merged_into IS NULL AND phone_norm IS NOT NULL GROUP BY 1 HAVING count(*) > 1)
          OR lower(email) IN (SELECT lower(email) FROM guest WHERE tenant_id = ${currentTenant().tenantId} AND merged_into IS NULL AND email IS NOT NULL GROUP BY 1 HAVING count(*) > 1))
        ORDER BY full_name, id`.execute(trx)).rows;
      const no = await trx.selectFrom('guest_merge').select(['keep_id', 'merge_id']).where('status', '=', 'REJECTED').execute();
      const pairOf = (a: string, b: string) => [a, b].sort().join(); const done = new Set(no.map((m) => pairOf(m.keep_id, m.merge_id)));      // turned down once: two people
      const groups = new Map<string, typeof rows>(); for (const r of rows) for (const k of [r.phone_norm && `p${r.phone_norm}`, r.email && `e${r.email.toLowerCase()}`]) if (k) groups.set(k, [...(groups.get(k) ?? []), r]);
      const items: Array<{ a: object; b: object; reasons: string[]; name: string }> = [];
      for (const g of groups.values()) for (const [i, a] of g.entries()) for (const b of g.slice(i + 1)) {
        if (!sameName(a.full_name, b.full_name) || done.has(pairOf(a.id, b.id))) continue;
        done.add(pairOf(a.id, b.id)); const card = (x: typeof a) => ({ id: x.id, fullName: x.full_name, phone: x.phone });
        items.push({ a: card(a), b: card(b), reasons: alike(a, b), name: a.full_name });
      }
      return { items: items.sort((x, y) => x.name.localeCompare(y.name)).slice(0, 200).map(({ name, ...x }) => (void name, x)) };
    });
  }
  private mergeView = async (trx: Trx, id: string) => {
    const m = await trx.selectFrom('guest_merge as m').innerJoin('guest as a', (j) => j.onRef('a.id', '=', 'm.keep_id').onRef('a.tenant_id', '=', 'm.tenant_id')).innerJoin('guest as b', (j) => j.onRef('b.id', '=', 'm.merge_id').onRef('b.tenant_id', '=', 'm.tenant_id'))
      .leftJoin('staff_user as s', 's.id', 'm.requested_by').leftJoin('staff_user as d', 'd.id', 'm.decided_by')
      .select(['m.id', 'm.keep_id', 'm.merge_id', 'a.full_name as keep_name', 'b.full_name as merge_name', 'm.reason', 'm.status', 'm.requested_by', 's.full_name as by', 'm.requested_at', 'd.full_name as decided_by', 'm.decided_at', 'm.decision_note', 'm.moved']).where('m.id', '=', id).executeTakeFirstOrThrow();
    return { id: m.id, keepId: m.keep_id, keepName: m.keep_name, mergeId: m.merge_id, mergeName: m.merge_name, reason: m.reason, status: m.status, by: m.by, at: m.requested_at, mine: m.requested_by === me(), decidedBy: m.decided_by, decidedAt: m.decided_at, note: m.decision_note, moved: m.moved };
  };
  merges(status?: string) {
    return this.tdb.tx(async (trx) => {
      const ids = await trx.selectFrom('guest_merge').select('id').where('status', '=', (status === 'DONE' || status === 'REJECTED' || status === 'WITHDRAWN' ? status : 'PENDING')).orderBy('requested_at', 'desc').limit(100).execute();
      return { items: await Promise.all(ids.map((x) => this.mergeView(trx, x.id))) };
    });
  }
  askMerge(body: unknown) {
    const i = parse(AskMerge, body);
    if (i.keepId === i.mergeId) throw err(422, 'MERGE_SAME_GUEST', 'Choose two different profiles');
    return this.tdb.tx(async (trx) => {
      await this.live(trx, i.keepId); await this.live(trx, i.mergeId);
      if (await trx.selectFrom('guest_merge').select('id').where('status', '=', 'PENDING').where((e) => e.or([e('merge_id', 'in', [i.keepId, i.mergeId]), e('keep_id', 'in', [i.keepId, i.mergeId])])).executeTakeFirst()) throw err(409, 'MERGE_PENDING', 'One of these profiles is already waiting to be merged');
      const m = await trx.insertInto('guest_merge').values({ tenant_id: currentTenant().tenantId, keep_id: i.keepId, merge_id: i.mergeId, reason: i.reason, requested_by: me() }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest.merge.request', resourceType: 'guest', resourceId: i.keepId, after: { mergeId: i.mergeId, requestId: m.id, reason: i.reason } });
      return this.mergeView(trx, m.id);
    });
  }
  /** The second person's check: everything of the merged profile moves to the one kept, which takes any contact detail it lacked, the higher VIP level and a do-not-rent flag; the merged profile stays, pointing to it, and no longer shows in searches. */
  approveMerge(id: string, body: unknown) {
    const i = parse(DecideMerge, body);
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('guest_merge').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw err(404, 'NOT_FOUND', 'No such merge request');
      if (m.status !== 'PENDING') throw err(409, 'MERGE_DECIDED', 'This request has already been decided');
      if (m.requested_by === me()) throw err(403, 'MERGE_SECOND_PERSON', 'Someone other than the person who asked must check and approve a merge');
      const keep = await this.live(trx, m.keep_id); const gone = await this.live(trx, m.merge_id);
      // a merge moves the bookings, bills and records of both profiles at every branch they have any: the approver must be allowed to merge guests at each
      const at = (await sql<{ id: string; name: string }>`SELECT p.id, p.name FROM property p WHERE p.tenant_id = ${currentTenant().tenantId} AND p.id IN (
        ${sql.join(OWNED.map((t) => sql`SELECT property_id FROM ${sql.table(t)} WHERE tenant_id = ${currentTenant().tenantId} AND guest_id IN (${keep.id}, ${gone.id})`), sql` UNION `)}) ORDER BY p.name`.execute(trx)).rows;
      const refused = [];
      for (const b of at) if ((await this.authz.check(me(), { permission: 'guest.merge', scope: { propertyId: b.id } })).effect !== 'ALLOW') refused.push(b.name);
      if (refused.length) throw new HttpException({ code: 'MERGE_NOT_ALLOWED_THERE', message: `These guests have bookings or records at ${refused.join(', ')}, where you may not merge guests. Ask someone who may.`, branches: refused }, 403);
      const moved: Record<string, number> = {}; const ids: Record<string, string[]> = {};
      for (const t of OWNED) {
        const r = await trx.updateTable(t as 'reservation').set({ guest_id: keep.id } as never).where('guest_id', '=', gone.id).returning('id').execute();
        moved[t] = r.length; if (r.length) ids[t] = r.map((x) => x.id);                 // which rows moved, so a mistaken merge can be put right by hand
      }
      const prefs = await trx.selectFrom('guest_preference').selectAll().where('guest_id', '=', gone.id).execute();
      if (prefs.length) await trx.insertInto('guest_preference').values(prefs.map((p) => ({ tenant_id: p.tenant_id, guest_id: keep.id, option_id: p.option_id, note: p.note, added_by: p.added_by, source: p.source, added_at: p.added_at }))).onConflict((oc) => oc.doNothing()).execute();
      await trx.deleteFrom('guest_preference').where('guest_id', '=', gone.id).execute();
      const consents = await trx.selectFrom('guest_consent').selectAll().where('guest_id', '=', gone.id).execute();
      // the guest's latest answer wins, whichever profile it was given on: a newer opt-out is never lost to an older consent
      if (consents.length) await trx.insertInto('guest_consent').values(consents.map((c) => ({ ...c, guest_id: keep.id })))
        .onConflict((oc) => oc.columns(['tenant_id', 'guest_id', 'channel', 'purpose']).doUpdateSet((eb) => ({ granted: eb.ref('excluded.granted'), source: eb.ref('excluded.source'), recorded_by: eb.ref('excluded.recorded_by'), recorded_at: eb.ref('excluded.recorded_at') }))
          .where((eb) => eb('guest_consent.recorded_at', '<', eb.ref('excluded.recorded_at')))).execute();
      const levels = await trx.selectFrom('vip_level').select(['id', 'rank']).where('id', 'in', [keep.vip_level_id, gone.vip_level_id].filter((x): x is string => !!x).concat(['00000000-0000-0000-0000-000000000000'])).execute();
      const top = levels.sort((a, b) => b.rank - a.rank)[0]?.id ?? null;
      await trx.updateTable('guest').set({
        phone: keep.phone ?? gone.phone, phone_norm: keep.phone_norm ?? gone.phone_norm, email: keep.email ?? gone.email, nationality: keep.nationality ?? gone.nationality,
        residency: keep.nationality ? keep.residency : gone.nationality ? residencyOf(gone.nationality, await homeCountry(trx)) : keep.residency,            // set with the nationality, as everywhere else
        company_id: keep.company_id ?? gone.company_id, designation: keep.company_id || !gone.company_id ? keep.designation ?? gone.designation : gone.designation ?? keep.designation,
        ...(['address_line', 'address_city', 'address_region', 'address_postal_code', 'address_country'] as const).some((c) => keep[c]) ? {} : { address_line: gone.address_line, address_city: gone.address_city, address_region: gone.address_region, address_postal_code: gone.address_postal_code, address_country: gone.address_country },
        notes: [keep.notes, gone.notes].filter(Boolean).join('\n').slice(0, 2000) || null, vip_level_id: top, vip: keep.vip || gone.vip || !!top, do_not_rent: keep.do_not_rent || gone.do_not_rent, version: sql`version + 1`,
      } as never).where('id', '=', keep.id).execute();
      if (top !== keep.vip_level_id || top !== gone.vip_level_id) await followVipLevel(trx, keep.id, me(), new Date(this.clock.now()));       // bookings of either profile are prepared for the level kept
      await trx.updateTable('guest').set({ merged_into: keep.id, merged_at: new Date(this.clock.now()), version: sql`version + 1` } as never).where('id', '=', gone.id).execute();
      moved.occasions = await moveOccasions(trx, gone.id, keep.id);                               // D3: their dates follow, unless the kept profile has the same one
      moved.links = await moveGuestLinks(trx, gone.id, keep.id, me());                          // D2: the company they work for and their family follow the kept profile
      moved.loyalty = await moveMembership(trx, gone.id, keep.id, me());                         // D9: the membership and its points follow the kept profile
      await trx.updateTable('guest').set({ merged_into: keep.id } as never).where('merged_into', '=', gone.id).execute();        // profiles merged into this one before now point to the one kept
      await trx.updateTable('guest_merge').set({ status: 'DONE', decided_by: me(), decided_at: new Date(this.clock.now()), decision_note: i.note || null, moved: JSON.stringify({ ...moved, preferences: prefs.length, consents: consents.length }) } as never).where('id', '=', id).execute();
      const card = (g: typeof keep) => ({ id: g.id, fullName: g.full_name, phone: g.phone, email: g.email, nationality: g.nationality, residency: g.residency, companyId: g.company_id, designation: g.designation, vipLevelId: g.vip_level_id, vip: g.vip, doNotRent: g.do_not_rent, notes: g.notes });
      await this.audit.record(trx, { action: 'guest.merge', resourceType: 'guest', resourceId: keep.id, before: { kept: card(keep), merged: card(gone), consents: consents.map((c) => ({ channel: c.channel, purpose: c.purpose, granted: c.granted, at: c.recorded_at })) }, after: { requestId: id, moved, ids } });
      return this.mergeView(trx, id);
    });
  }
  rejectMerge(id: string, body: unknown) {
    const i = parse(DecideMerge, body);
    return this.tdb.tx(async (trx) => {
      const m = await trx.selectFrom('guest_merge').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!m) throw err(404, 'NOT_FOUND', 'No such merge request');
      if (m.status !== 'PENDING') throw err(409, 'MERGE_DECIDED', 'This request has already been decided');
      // the person who asked may withdraw it; anyone else turns it down as a second check
      const mine = m.requested_by === me();
      await trx.updateTable('guest_merge').set({ status: mine ? 'WITHDRAWN' : 'REJECTED', decided_by: mine ? null : me(), decided_at: new Date(this.clock.now()), decision_note: i.note || (mine ? 'Withdrawn' : null) } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: mine ? 'guest.merge.withdraw' : 'guest.merge.reject', resourceType: 'guest', resourceId: m.keep_id, after: { requestId: id, note: i.note ?? null } });
      return this.mergeView(trx, id);
    });
  }
}

@Controller('v1')
export class GuestProfileController {
  constructor(@Inject(GuestProfileService) private readonly svc: GuestProfileService) {}
  @Get('guest-lists') @RequirePermission('guest.view', ANY) lists() { return this.svc.lists(); }
  @Post('guest-lists/preferences') @RequirePermission('property.manage') addOption(@Body() b: unknown) { return this.svc.addOption(b); }
  @Patch('guest-lists/preferences/:id') @RequirePermission('property.manage') editOption(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editOption(id, b); }
  @Post('guest-lists/vip-levels') @RequirePermission('property.manage') addLevel(@Body() b: unknown) { return this.svc.addLevel(b); }
  @Patch('guest-lists/vip-levels/:id') @RequirePermission('property.manage') editLevel(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editLevel(id, b); }
  @Get('guest-duplicates') @RequirePermission('guest.manage', ANY) duplicates() { return this.svc.duplicates(); }
  @Get('guest-merges') @RequirePermission('guest.manage', ANY) merges(@Query('status') s?: string) { return this.svc.merges(s); }
  @Post('guest-merges') @RequirePermission('guest.manage', ANY) askMerge(@Body() b: unknown) { return this.svc.askMerge(b); }
  @Post('guest-merges/:id/approve') @HttpCode(200) @RequirePermission('guest.merge', ANY) approve(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.approveMerge(id, b); }
  @Post('guest-merges/:id/reject') @HttpCode(200) @RequirePermission('guest.manage', ANY) reject(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.rejectMerge(id, b); }
  @Get('guests/:id/profile') @RequirePermission('guest.view', ANY) profile(@Param('id', uuid()) id: string) { return this.svc.profile(id); }
  @Put('guests/:id/preferences') @RequirePermission('guest.manage', ANY) prefs(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.setPreferences(id, b); }
  @Put('guests/:id/vip-level') @RequirePermission('guest.manage', ANY) vip(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.setVip(id, b); }
  @Put('guests/:id/consent') @RequirePermission('guest.manage', ANY) consent(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.setConsent(id, b); }
}
