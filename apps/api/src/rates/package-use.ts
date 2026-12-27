import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { partCount, readSnap, type PackageSnap, type UsedOn } from './package-split.js';

/**
 * Phase 2, work package D1, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): package consumption (09.13).
 * What a room is due on a day is worked out from the booking each time: the parts of the packages its rate includes, the parts of a package added to it,
 * and the extras booked for that day. The kitchen or the desk marks what was used (a breakfast served, a transfer made); only that is kept. A report
 * then shows, day by day, what was due, used and not used. Counting is switched off until the owner turns it on.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const STAYED = ['CHECKED_IN', 'CHECKED_OUT'];
const BOOKED = ['CONFIRMED', 'OPTION'];

/** The night a part used on `day` belongs to. */
const nightFor = (day: string, usedOn: UsedOn) => (usedOn === 'NEXT_DAY' ? addDays(day, -1) : day);
/** A stored part's counting rule; parts booked before counting existed are counted when they carry a price. */
export const usedOnOf = (p: { usedOn?: UsedOn; priceMinor: string }): UsedOn => p.usedOn ?? (BigInt(p.priceMinor) > 0n ? 'SAME_DAY' : 'NOT_COUNTED');

export interface Due { key: string; night: string; name: string; group: string; due: number }

/** The counted parts of the packages a booking line's rate includes that fall on one day. Pure, so the night audit's rules and these stay in step. */
export function dueParts(snap: PackageSnap | null, line: { arrival: string; departure: string; adults: number; children: number }, day: string): Due[] {
  if (!snap?.parts.length) return [];
  const out: Due[] = [];
  for (const p of snap.parts) {
    const usedOn = usedOnOf(p);
    if (usedOn === 'NOT_COUNTED') continue;
    const night = nightFor(day, usedOn);
    if (night < line.arrival || night >= line.departure) continue;
    if (p.rhythm === 'ARRIVAL_NIGHT' && night !== line.arrival) continue;
    const n = partCount(p.basis, line.adults, line.children);
    if (n > 0) out.push({ key: `p:${p.partId}:${night}`, night, name: p.name, group: p.packageName, due: n });
  }
  return out;
}

const Mark = z.object({ lineId: uuid, key: z.string().min(3).max(120), date: businessDate, used: z.number().int().min(0).max(999) }).strict();
const DayQ = z.object({ date: businessDate.optional() }).strict();
const RangeQ = z.object({ from: businessDate.optional(), to: businessDate.optional() }).strict();
const Setting = z.object({ on: z.boolean() }).strict();

/** Rooms in number order; a booking without a room yet comes last. */
const byRoom = (a: string | null, b: string | null) => (a === b ? 0 : a === null ? 1 : b === null ? -1 : a.localeCompare(b, undefined, { numeric: true }));

interface Entry extends Due { day: string; lineId: string; reservationId: string }
type PartRef = { partId: string; name: string; usedOn: UsedOn; count: number };

@Injectable()
export class PackageUseService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(FolioService) private readonly folios: FolioService) {}

  private async property(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['business_date', 'count_package_use']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return { bd: String(p.business_date), on: p.count_package_use };
  }

  /**
   * Everything the rooms of a property are due from `from` to `to`. A night counts once the guest has stayed it (checked in or out), or, for a booking not yet
   * checked in, from today on: a booking that never arrived is not due a breakfast.
   */
  async entries(trx: Trx, propertyId: string, from: string, to: string, bd: string, lineId?: string): Promise<Entry[]> {
    let q = trx.selectFrom('reservation_room').select(['id', 'reservation_id', 'status', 'arrival', 'departure', 'adults', 'children', 'package_parts'])
      .where('property_id', '=', propertyId).where('status', 'in', [...STAYED, ...BOOKED] as never).where('arrival', '<=', to).where('departure', '>=', from);
    if (lineId) q = q.where('id', '=', lineId);
    const lines = (await q.execute()).map((l) => ({ ...l, arrival: String(l.arrival), departure: String(l.departure) }));
    if (!lines.length) return [];
    const counts = (l: { status: string }, night: string) => STAYED.includes(l.status) || night >= bd;
    const out: Entry[] = [];
    for (const l of lines) {
      const snap = readSnap(l.package_parts);
      for (let d = from; d <= to; d = addDays(d, 1)) {
        for (const e of dueParts(snap, l, d)) if (counts(l, e.night)) out.push({ ...e, day: d, lineId: l.id, reservationId: l.reservation_id });
      }
    }
    const ids = lines.map((l) => l.id);
    const added = await trx.selectFrom('fixed_charge as f').innerJoin('stay_extra as x', 'x.id', 'f.stay_extra_id').select(['f.id', 'f.package_part', 'x.name']).where('f.reservation_room_id', 'in', ids)
      .where('f.package_part', 'is not', null).execute();
    if (added.length) {
      const refs = new Map(added.map((f) => [f.id, { part: (typeof f.package_part === 'string' ? JSON.parse(f.package_part) : f.package_part) as PartRef, group: f.name }]));
      for (const c of await this.folios.fixedPlan(trx, lines)) {
        const r = refs.get(c.fixedChargeId);
        if (!r || r.part.usedOn === 'NOT_COUNTED' || r.part.count < 1) continue;
        const day = r.part.usedOn === 'NEXT_DAY' ? addDays(c.date, 1) : c.date;
        const l = lines.find((x) => x.id === c.lineId)!;
        if (day >= from && day <= to && counts(l, c.date)) out.push({ key: `f:${c.fixedChargeId}:${c.date}`, night: c.date, name: r.part.name, group: r.group, due: r.part.count, day, lineId: l.id, reservationId: l.reservation_id });
      }
    }
    const extras = await trx.selectFrom('stay_extra').select(['id', 'reservation_room_id', 'reservation_id', 'name', 'quantity', 'service_date']).where('reservation_room_id', 'in', ids)
      .where('cancelled_at', 'is', null).where('kind', '<>', 'PACKAGE').where('service_date', '>=', from).where('service_date', '<=', to).execute();
    for (const x of extras) {
      const l = lines.find((y) => y.id === x.reservation_room_id)!, day = String(x.service_date);
      if (counts(l, day)) out.push({ key: `x:${x.id}`, night: day, name: x.name, group: '', due: x.quantity, day, lineId: l.id, reservationId: x.reservation_id });
    }
    return out;
  }

  private async marks(trx: Trx, propertyId: string, from: string, to: string) {
    const rows = await trx.selectFrom('package_use as u').leftJoin('staff_user as s', 's.id', 'u.marked_by').select(['u.reservation_room_id', 'u.item_key', 'u.used', 'u.marked_at', 's.full_name as by'])
      .where('u.property_id', '=', propertyId).where('u.service_date', '>=', from).where('u.service_date', '<=', to).execute();
    return new Map(rows.map((r) => [`${r.reservation_room_id}|${r.item_key}`, r]));
  }

  /** What the rooms are due on one day (today when not given), with what was marked used. */
  async day(propertyId: string, query: unknown) {
    const i = parse(DayQ, query);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const date = i.date ?? p.bd;
      if (!p.on) return { on: false, date, businessDate: p.bd, items: [] };
      const es = await this.entries(trx, propertyId, date, date, p.bd);
      const m = await this.marks(trx, propertyId, date, date);
      const lineIds = [...new Set(es.map((e) => e.lineId))];
      const info = lineIds.length ? await trx.selectFrom('reservation_room as l').innerJoin('reservation as r', 'r.id', 'l.reservation_id')
        .innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
        .select(['l.id', 'l.status', 'r.confirmation_no', 'g.full_name as guest'])
        .select(sql<string | null>`(SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE a.tenant_id = l.tenant_id AND a.assignment_ref = l.id ORDER BY a.ended_at IS NULL DESC, a.created_at DESC LIMIT 1)`.as('room'))
        .where('l.id', 'in', lineIds).execute() : [];
      const byLine = new Map(info.map((x) => [x.id, x]));
      const items = es.map((e) => {
        const x = byLine.get(e.lineId), u = m.get(`${e.lineId}|${e.key}`);
        return { key: e.key, lineId: e.lineId, reservationId: e.reservationId, confirmationNo: x?.confirmation_no ?? null, guest: x?.guest ?? null, room: x?.room ?? null, stay: x?.status ?? null,
          name: e.name, group: e.group || null, due: e.due, used: u ? Math.min(u.used, e.due) : 0, markedBy: u?.by ?? null, markedAt: u ? new Date(u.marked_at as never).toISOString() : null };
      }).sort((a, b) => a.name.localeCompare(b.name) || byRoom(a.room, b.room) || (a.guest ?? '').localeCompare(b.guest ?? ''));
      return { on: true, date, businessDate: p.bd, items };
    });
  }

  /** Marks how many of something due were used. Today or an earlier day only; changing it again replaces the count. */
  async mark(propertyId: string, body: unknown) {
    const i = parse(Mark, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      if (!p.on) throw fail(409, 'USE_OFF', 'Counting package use is switched off for this branch');
      if (i.date > p.bd) throw fail(422, 'DATE_FUTURE', 'Mark it on the day it is used', { field: 'date' });
      const e = (await this.entries(trx, propertyId, i.date, i.date, p.bd, i.lineId)).find((x) => x.key === i.key);
      if (!e) throw fail(422, 'NOT_DUE_THAT_DAY', 'This room is not due that on that day');
      if (i.used > e.due) throw fail(422, 'VALIDATION_FAILED', `At most ${e.due}`, { field: 'used' });
      const before = await trx.selectFrom('package_use').select(['used']).where('reservation_room_id', '=', i.lineId).where('item_key', '=', i.key).executeTakeFirst();
      await trx.insertInto('package_use').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_room_id: i.lineId, item_key: i.key, service_date: i.date, name: e.name.slice(0, 120),
        due: e.due, used: i.used, marked_by: me() })
        .onConflict((c) => c.columns(['tenant_id', 'reservation_room_id', 'item_key']).doUpdateSet({ used: i.used, due: e.due, marked_by: me(), marked_at: new Date() })).execute();
      await this.audit.record(trx, { action: 'package.use', resourceType: 'reservation', resourceId: e.reservationId, propertyId,
        before: before ? { key: i.key, used: before.used } : null, after: { key: i.key, date: i.date, name: e.name, due: e.due, used: i.used } });
      return { key: i.key, lineId: i.lineId, date: i.date, name: e.name, due: e.due, used: i.used };
    });
  }

  /** Day by day, what was due, used and not used, from `from` to `to` (the last seven days when not given; a month at most). */
  async report(propertyId: string, query: unknown) {
    const i = parse(RangeQ, query);
    return this.tdb.tx(async (trx) => {
      const p = await this.property(trx, propertyId);
      const to = i.to ?? p.bd, from = i.from ?? addDays(to, -6);
      if (to < from || to > addDays(from, 30)) throw fail(422, 'VALIDATION_FAILED', 'Ask for up to a month, ending on or after the first day');
      const es = await this.entries(trx, propertyId, from, to, p.bd);
      const m = await this.marks(trx, propertyId, from, to);
      const days = new Map<string, Map<string, { name: string; due: number; used: number }>>();
      const totals = new Map<string, { name: string; due: number; used: number }>();
      for (const e of es) {
        const u = Math.min(m.get(`${e.lineId}|${e.key}`)?.used ?? 0, e.due);
        const d = days.get(e.day) ?? new Map(); days.set(e.day, d);
        for (const bucket of [d, totals]) { const t = bucket.get(e.name) ?? { name: e.name, due: 0, used: 0 }; t.due += e.due; t.used += u; bucket.set(e.name, t); }
      }
      const rows = (b: Map<string, { name: string; due: number; used: number }>) => [...b.values()].sort((a, c) => a.name.localeCompare(c.name)).map((t) => ({ ...t, unused: t.due - t.used }));
      return { on: p.on, from, to, days: [...days.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, b]) => ({ date, items: rows(b) })), totals: rows(totals) };
    });
  }

  setting(propertyId: string) { return this.tdb.tx(async (trx) => ({ on: (await this.property(trx, propertyId)).on })); }
  setSetting(propertyId: string, body: unknown) {
    const i = parse(Setting, body);
    return this.tdb.tx(async (trx) => {
      const before = (await this.property(trx, propertyId)).on;
      await trx.updateTable('property').set({ count_package_use: i.on } as never).where('id', '=', propertyId).execute();
      await this.audit.record(trx, { action: 'property.count_package_use', resourceType: 'property', resourceId: propertyId, propertyId, before: { on: before }, after: { on: i.on } });
      return { on: i.on };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class PackageUseController {
  constructor(@Inject(PackageUseService) private readonly svc: PackageUseService) {}
  @Get('package-use') @RequirePermission('fnb.order', P) day(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query() q: unknown) { return this.svc.day(pid, q); }
  @Post('package-use') @HttpCode(200) @RequirePermission('fnb.order', P) mark(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.mark(pid, b); }
  @Get('package-use/report') @RequirePermission('report.view', P) report(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query() q: unknown) { return this.svc.report(pid, q); }
  @Get('package-use/setting') @RequirePermission('reservation.view', P) setting(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.setting(pid); }
  @Put('package-use/setting') @RequirePermission('property.manage', P) setSetting(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.setSetting(pid, b); }
}
