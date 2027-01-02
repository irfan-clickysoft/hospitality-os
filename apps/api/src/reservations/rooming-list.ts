import { BadRequestException, Body, Controller, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays, nightsOf } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { homeCountry } from '../common/home-country.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { guestsOnFile, matchEarlier, matchOnFile } from '../guests/match.js';
import { normalizePhone, phoneFromSheet } from '../guests/phone.js';
import { GuestsService } from '../guests/guests.service.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { nationalityCode } from '../imports/nationality.js';
import { RatesService } from '../rates/rates.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GroupsService } from './groups.js';
import { ReservationsService } from './reservations.service.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const MAX_ROWS = 200;
const cell = z.union([z.string(), z.number()]).nullish().transform((v) => (v === null || v === undefined ? '' : String(v).trim()));
const Row = z.object({ fullName: cell, phone: cell, email: cell, nationality: cell, roomType: cell, room: cell, arrival: cell, departure: cell, adults: cell, children: cell, notes: cell });
const RoomingImport = z.object({ rows: z.array(Row).min(1).max(MAX_ROWS) });
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** 2026-11-12, or 12/11/2026 and 12-11-2026 as the hotel's country writes them: the month first in the United States, the day first elsewhere. */
export function isoDate(raw: string, country: string): string | null {
  let y: number, m: number, d: number; let x = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(raw);
  if (x) { y = +x[1]!; m = +x[2]!; d = +x[3]!; } else { x = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(raw); if (!x) return null; [d, m] = country === 'US' ? [+x[2]!, +x[1]!] : [+x[1]!, +x[2]!]; y = +x[3]!; }
  const dt = new Date(Date.UTC(y, m - 1, d)); if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
interface Clean { roomId: string | null; roomNumber: string | null; fullName: string; phone: string | null; norm: string | null; email: string | null; nationality: string | null; roomTypeId: string; roomTypeCode: string; arrival: string; departure: string; adults: number; children: number; notes: string | null }
interface Res_ { row: number; status: 'OK' | 'INVALID'; errors: string[]; guest?: 'NEW' | 'EXISTING'; existing?: { id: string; name: string }; /** someone else with this phone or email: this row is not them */ sharedWith?: string;
  fullName?: string; roomType?: string; arrival?: string; departure?: string; clean?: Clean }

/** Fills a group from a rooming list (a sheet of the guests, with room type and dates): checks every row against the group's block, then books each guest from the block in one go — or books nobody. */
@Injectable()
export class RoomingListService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(GroupsService) private readonly groups: GroupsService, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(RatesService) private readonly rates: RatesService, @Inject(GuestsService) private readonly guests: GuestsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService, @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private async classify(trx: Trx, propertyId: string, groupId: string, rows: z.infer<typeof RoomingImport>['rows']): Promise<{ out: Res_[]; group: { company: string | null } }> {
    const g = await trx.selectFrom('reservation_group').selectAll().where('id', '=', groupId).where('property_id', '=', propertyId).executeTakeFirst(); if (!g) throw fail(404, 'NOT_FOUND', 'No such group');
    if (g.status !== 'OPEN') throw fail(409, 'GROUP_CLOSED', 'This group is cancelled');
    const home = await homeCountry(trx); const { country } = await trx.selectFrom('property').select('country').where('id', '=', propertyId).executeTakeFirstOrThrow(); const day = (raw: string) => isoDate(raw, country);
    const types = await trx.selectFrom('room_type').select(['id', 'code']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').execute();
    const blocks = await trx.selectFrom('group_block').selectAll().where('group_id', '=', groupId).where('released_at', 'is', null).orderBy('arrival').orderBy('id').execute();
    const nightRows = blocks.length ? await trx.selectFrom('group_block_night').select(['block_id', 'business_date', 'rooms', 'picked']).where('block_id', 'in', blocks.map((b) => b.id)).execute() : [];
    const sim = blocks.map((b) => ({ id: b.id, typeId: b.room_type_id, arrival: String(b.arrival).slice(0, 10), departure: String(b.departure).slice(0, 10), held: new Map(nightRows.filter((n) => n.block_id === b.id).map((n) => [String(n.business_date).slice(0, 10), n.rooms])), left: new Map(nightRows.filter((n) => n.block_id === b.id).map((n) => [String(n.business_date).slice(0, 10), n.rooms - n.picked])) }));
    const rooms = await trx.selectFrom('room').select(['id', 'number', 'room_type_id', 'status']).where('property_id', '=', propertyId).execute();
    const wantRooms = rows.some((r) => r.room);
    const fromTo = (() => { const ds = rows.flatMap((r) => [day(r.arrival), day(r.departure)]).filter((x): x is string => !!x).concat(blocks.flatMap((b) => [String(b.arrival).slice(0, 10), String(b.departure).slice(0, 10)])); return ds.length ? [ds.sort()[0]!, ds.sort().reverse()[0]!] as const : null; })();
    const taken = wantRooms && fromTo ? await sql<{ room_id: string; a: string; d: string }>`SELECT room_id, lower(stay_range)::text AS a, upper(stay_range)::text AS d FROM room_assignment WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId} AND status IN ('ASSIGNED','IN_HOUSE') AND stay_range && daterange(${fromTo[0]}::date, ${fromTo[1]}::date, '[]')`.execute(trx) : { rows: [] };
    const outOfOrder = wantRooms && fromTo ? await trx.selectFrom('room_block').select(['room_id', 'start_date', 'end_date']).where('property_id', '=', propertyId).where('cancelled_at', 'is', null).where('start_date', '<=', fromTo[1]).where('end_date', '>', fromTo[0]).execute() : [];
    const claimed: Array<{ roomId: string; a: string; d: string; row: number }> = [];
    const norms = new Set<string>(), emails = new Set<string>();
    const parsed = rows.map((r, i) => {
      const errors: string[] = []; const name = r.fullName.replace(/\s+/g, ' ');
      if (name.length < 2) errors.push('NAME_REQUIRED'); else if (name.length > 160) errors.push('NAME_TOO_LONG');
      const phoneRaw = r.phone ? phoneFromSheet(r.phone, home) : ''; const norm = phoneRaw ? normalizePhone(phoneRaw, home) : null; if (phoneRaw && !norm) errors.push('PHONE_INVALID');
      const email = r.email.toLowerCase(); if (email && (!EMAIL.test(email) || email.length > 254)) errors.push('EMAIL_INVALID');
      const nat = nationalityCode(r.nationality); if (nat === null) errors.push('NATIONALITY_UNKNOWN');
      const typeIds = [...new Set(blocks.map((b) => b.room_type_id))];
      const room = r.room ? rooms.find((x) => x.number.toLowerCase() === r.room.toLowerCase()) : undefined;
      if (r.room && (!room || room.status !== 'ACTIVE')) errors.push('ROOM_UNKNOWN');
      let type = r.roomType ? types.find((t) => t.code.toLowerCase() === r.roomType.toLowerCase()) : room && room.status === 'ACTIVE' ? types.find((t) => t.id === room.room_type_id) : typeIds.length === 1 ? types.find((t) => t.id === typeIds[0]) : undefined;
      if (!type) errors.push(r.roomType ? 'ROOM_TYPE_UNKNOWN' : 'ROOM_TYPE_REQUIRED'); else if (room && room.room_type_id !== type.id) errors.push('ROOM_WRONG_TYPE');
      const mine = type ? sim.filter((b) => b.typeId === type!.id) : [];
      let arrival = r.arrival ? day(r.arrival) : mine.length === 1 ? mine[0]!.arrival : null; let departure = r.departure ? day(r.departure) : mine.length === 1 ? mine[0]!.departure : null;
      if (type) { if (!arrival) errors.push(r.arrival ? 'DATE_INVALID' : 'DATES_REQUIRED'); if (!departure) errors.push(r.departure ? 'DATE_INVALID' : 'DATES_REQUIRED'); }
      if (arrival && departure && departure <= arrival) errors.push('DEPARTURE_BEFORE_ARRIVAL');
      const adults = r.adults ? Number(r.adults) : 2; const children = r.children ? Number(r.children) : 0;
      if (!Number.isInteger(adults) || adults < 1 || adults > 20) errors.push('ADULTS_INVALID'); if (!Number.isInteger(children) || children < 0 || children > 20) errors.push('CHILDREN_INVALID');
      if (r.notes.length > 2000) errors.push('NOTES_TOO_LONG');
      if (norm) norms.add(norm); if (email) emails.add(email);
      return { i, room: room && room.status === 'ACTIVE' ? room : undefined, errors: [...new Set(errors)], name, phone: phoneRaw || null, norm, email: email || null, nat: nat ?? null, type, arrival, departure, adults, children, notes: r.notes || null };
    });
    const existing = await guestsOnFile(trx, norms, emails);
    const out: Res_[] = []; const seen: Array<{ name: string; norm: string | null; email: string | null }> = [];
    for (const p of parsed) {
      const errors = [...p.errors];
      if (!errors.length && p.room && p.arrival && p.departure) {                            // the room asked for must be free for these nights: not out of order, not on another stay, not given to an earlier row
        const a = p.arrival, d = p.departure; const overlap = (x: string, y: string) => x < d && y > a;
        if (outOfOrder.some((b) => b.room_id === p.room!.id && overlap(String(b.start_date).slice(0, 10), String(b.end_date).slice(0, 10)))) errors.push('ROOM_BLOCKED');
        else if (taken.rows.some((t) => t.room_id === p.room!.id && overlap(t.a.slice(0, 10), t.d.slice(0, 10)))) errors.push('ROOM_NOT_FREE');
        else if (claimed.some((c) => c.roomId === p.room!.id && overlap(c.a, c.d))) errors.push('ROOM_DUPLICATE_IN_FILE');
      }
      if (!errors.length && p.type && p.arrival && p.departure) {                                  // take a room the way booking will: each night from the first block of this type with a room left that night
        const nights = nightsOf(p.arrival, p.departure); const mine = sim.filter((b) => b.typeId === p.type!.id);
        const hits = nights.map((d) => mine.find((b) => (b.left.get(d) ?? 0) >= 1));
        if (hits.every(Boolean)) nights.forEach((d, k) => hits[k]!.left.set(d, hits[k]!.left.get(d)! - 1));
        else errors.push(!mine.length ? 'ROOM_TYPE_NOT_IN_BLOCK' : nights.every((d) => mine.some((b) => (b.held.get(d) ?? 0) > 0)) ? 'BLOCK_FULL' : 'DATES_OUTSIDE_BLOCK');
      }
      if (!errors.length && p.room && p.arrival && p.departure) claimed.push({ roomId: p.room.id, a: p.arrival, d: p.departure, row: p.i + 1 });          // a room is only held for later rows once this row is good
      if (errors.length) { out.push({ row: p.i + 1, status: 'INVALID', errors }); continue; }
      // the same person only when the name agrees as well as the phone or email: a wedding party gives one number for the whole family
      const { same: ex, other } = matchOnFile(existing, p); const { same: again, other: otherRow } = matchEarlier(seen, p); seen.push({ name: p.name, norm: p.norm, email: p.email });
      const sharedWith = ex || again ? undefined : other?.full_name ?? otherRow?.name;
      out.push({ row: p.i + 1, status: 'OK', errors: [], guest: ex || again ? 'EXISTING' : 'NEW', ...(ex ? { existing: { id: ex.id, name: ex.full_name } } : {}), ...(sharedWith ? { sharedWith } : {}),
        fullName: p.name, roomType: p.type!.code, arrival: p.arrival!, departure: p.departure!,
        clean: { roomId: p.room?.id ?? null, roomNumber: p.room?.number ?? null, fullName: p.name, phone: p.phone, norm: p.norm, email: p.email, nationality: p.nat, roomTypeId: p.type!.id, roomTypeCode: p.type!.code, arrival: p.arrival!, departure: p.departure!, adults: p.adults, children: p.children, notes: p.notes } });
    }
    return { out, group: { company: g.company_id } };
  }
  private summary(rs: Res_[]) {
    const ok = rs.filter((r) => r.status === 'OK'); const nights = ok.reduce((s, r) => s + nightsOf(r.clean!.arrival, r.clean!.departure).length, 0);
    return { roomsAssigned: ok.filter((r) => r.clean!.roomId).length, total: rs.length, ok: ok.length, invalid: rs.length - ok.length, newGuests: ok.filter((r) => r.guest === 'NEW').length, existingGuests: ok.filter((r) => r.guest === 'EXISTING').length, roomNights: nights };
  }
  async preview(propertyId: string, groupId: string, i: z.infer<typeof RoomingImport>) {
    return this.tdb.tx(async (trx) => { const { out } = await this.classify(trx, propertyId, groupId, i.rows); return { summary: this.summary(out), rows: out.map(({ clean, ...r }) => (void clean, r)) }; });
  }

  async commit(propertyId: string, groupId: string, userId: string, key: string, i: z.infer<typeof RoomingImport>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/groups/${groupId}/rooming-list`, i);
    if (!/^[A-Za-z0-9._:-]{8,200}$/.test(key)) throw fail(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 8-200 URL-safe characters');
    const done = await this.tdb.tx((trx) => trx.selectFrom('idempotency_key').select(['request_hash', 'status_code', 'response']).where('key', '=', key).executeTakeFirst());      // a retry of a finished import answers from what it did
    if (done && done.request_hash === hash && done.status_code !== null) return { ...(done.response as object), replayed: true };
    // 1. every row must pass the checks and have a price: nobody is booked if any row fails
    const first = await this.tdb.tx((trx) => this.classify(trx, propertyId, groupId, i.rows));
    const bad = first.out.filter((r) => r.status === 'INVALID'); if (bad.length) throw fail(422, 'ROOMING_LIST_HAS_ERRORS', `${bad.length} row(s) need fixing before anyone can be booked`, { rows: first.out.map(({ clean, ...r }) => (void clean, r)) });
    const tokens = new Map<number, string>(); const noRate: Res_[] = [];
    for (const r of first.out) {
      const c = r.clean!; const q = await this.rates.quote(propertyId, userId, { arrival: c.arrival, departure: c.departure, adults: c.adults, children: c.children, extraBeds: 0, channel: 'PHONE', residency: 'RESIDENT', roomTypeId: c.roomTypeId, groupId, discountPct: 0, nightDiscounts: [], includeUnavailable: false } as never);
      const opt = (q.options as Array<{ quoteToken: string | null }>).find((o) => o.quoteToken); if (opt) tokens.set(r.row, opt.quoteToken!); else noRate.push({ row: r.row, status: 'INVALID', errors: ['NO_RATE_AVAILABLE'] });
    }
    if (noRate.length) throw fail(422, 'ROOMING_LIST_HAS_ERRORS', `${noRate.length} row(s) have no rate that can be booked for their dates`, { rows: noRate });
    // 2. one transaction: check again, create the guests, book every room from the block
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.commitIn(trx, propertyId, groupId, userId, i, tokens) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  private async commitIn(trx: Trx, propertyId: string, groupId: string, userId: string, i: z.infer<typeof RoomingImport>, tokens: Map<number, string>) {
    const { out } = await this.classify(trx, propertyId, groupId, i.rows);                  // never trust the earlier check: classify again, inside this transaction
    if (out.some((r) => r.status === 'INVALID')) throw fail(409, 'ROOMING_LIST_CHANGED', 'The group changed while the list was being read. Check the list again.', { rows: out.map(({ clean, ...r }) => (void clean, r)) });
    const made: Array<{ name: string; norm: string | null; email: string | null; id: string }> = []; const booked: Array<{ row: number; guest: string; reservationId: string; confirmationNo: string; room: string | null }> = [];
    for (const r of out) {
      const c = r.clean!; const who = { name: c.fullName, norm: c.norm, email: c.email };
      let guestId = r.existing?.id ?? matchEarlier(made, who).same?.id;
      if (!guestId) { const g = await this.guests.createIn(trx, { fullName: c.fullName, phone: c.phone, email: c.email, nationality: c.nationality, vip: false, notes: null, allowDuplicate: true }); guestId = g.id as string; made.push({ ...who, id: guestId }); }
      const token = tokens.get(r.row); if (!token) throw fail(409, 'ROOMING_LIST_CHANGED', 'Prices changed while the list was being read. Check the list again.');
      const res = await this.groups.bookIn(trx, propertyId, userId, groupId, { guestId, source: 'PHONE', lines: [{ quoteToken: token }], ...(c.notes ? { specialRequests: c.notes } : {}) } as never) as { id: string; confirmationNo?: string; lines: Array<{ id: string }> };
      if (c.roomId) { const lineId = res.lines[0]!.id; await this.res.assignIn(trx, propertyId, { id: lineId, room_type_id: c.roomTypeId, arrival: c.arrival, departure: c.departure }, c.roomId, 'ASSIGN'); await this.res.history(trx, propertyId, res.id, { lineId, action: 'ROOM_ASSIGNED', details: { from: null, to: c.roomNumber } }); }
      booked.push({ row: r.row, guest: c.fullName, reservationId: res.id, confirmationNo: res.confirmationNo ?? '', room: c.roomNumber });
    }
    const summary = this.summary(out);
    await this.audit.record(trx, { action: 'group.rooming_list', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { ...summary }, note: `${booked.length} bookings from a rooming list` });
    return { summary, booked };
  }
}

@Controller('v1/properties/:propertyId/groups/:id/rooming-list')
export class RoomingListController {
  constructor(@Inject(RoomingListService) private readonly svc: RoomingListService) {}
  @Post('preview') @RequirePermission('reservation.create', P) @HttpCode(200)
  preview(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.preview(pid, id, parse(RoomingImport, b)); }
  @Post() @RequirePermission('reservation.create', P)
  async commit(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!key) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header (8–200 characters) with every import' });
    const r = await this.svc.commit(pid, id, me(), key, parse(RoomingImport, b)) as { replayed?: boolean }; reply.status(r.replayed ? 200 : 201); return r;
  }
}
