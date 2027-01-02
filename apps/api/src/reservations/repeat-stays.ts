import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays, diffDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { RatesService } from '../rates/rates.service.js';
import { QuoteRequest } from '../rates/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CANCEL_CODES } from './cancel-reasons.js';
import { ReservationsService } from './reservations.service.js';
import { CreateReservation } from './schemas.js';

/**
 * Front desk extras, J2 (docs/opera-gap-analysis/04-phase-3-plan.md): a booking repeated every so many weeks (register 04.09), for a crew or a company that
 * comes back. The dates are shown first, each with its price and whether the rooms are free; only the ones picked are booked. Each stay is a booking of its
 * own, made by the same path as any other at the prices in force now: no money, discount or room number comes across. The series only says that they belong
 * together, so that the ones still to come can be seen and cancelled from any of them. A date the series already has is never booked a second time.
 */
type Trx = Transaction<DB>;
type Res = Selectable<DB['reservation']>;
type Line = Selectable<DB['reservation_room']>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const pipe = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
export const MAX_REPEATS = 26;
/** Who a repeat comes from: a guest who first came through an OTA, the website or the door is booked again by the hotel itself. */
const KEEPS = ['PHONE', 'WHATSAPP', 'CORPORATE', 'TRAVEL_AGENT', 'CRS', 'OTHER'];

const Pattern = z.object({ everyWeeks: z.number().int().min(1).max(12), times: z.number().int().min(1).max(MAX_REPEATS) }).strict();
const Repeat = z.object({
  /** The dates picked from the preview, each with the total it showed: a price that has changed since is not booked. */
  stays: z.array(z.object({ arrival: businessDate, total: z.string().regex(/^\d{1,12}\.\d{2}$/) }).strict()).min(1).max(MAX_REPEATS),
}).strict();
const CancelSeries = z.object({ reservationIds: z.array(uuid).min(1).max(60), code: z.enum(CANCEL_CODES), reason: z.string().trim().min(3).max(300) }).strict();

interface Source { r: Res; lines: Line[]; first: string; nights: number; currency: string; businessDate: string; memberNo: string | null; agentId: string | null }
interface Problem { code: string; message: string }
interface Priced { arrival: string; departure: string; total: bigint; deposit: bigint; tokens: string[]; problem: Problem | null }

@Injectable()
export class RepeatStaysService {
  private readonly log = new Logger('RepeatStays');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(AuditService) private readonly audit: AuditService) {}

  private problem(e: unknown): Problem {
    if (e instanceof HttpException) { const r = e.getResponse() as { code?: string; message?: string }; return { code: r.code ?? 'ERROR', message: r.message ?? 'This stay could not be booked' }; }
    this.log.warn(`repeat failed: ${(e as Error)?.message}`);
    return { code: 'ERROR', message: 'Something went wrong with this date. Try it with a new booking.' };
  }

  private async source(trx: Trx, propertyId: string, id: string): Promise<Source> {
    const r = await trx.selectFrom('reservation').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
    if (!r) throw fail(404, 'NOT_FOUND', 'Reservation not found');
    if (r.group_id) throw fail(409, 'REPEAT_GROUP', 'A booking of a group is repeated with its group');
    const lines = (await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', id).orderBy('line_no').execute()).filter((l) => ['OPTION', 'CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT'].includes(l.status));
    if (!lines.length) throw fail(409, 'NOTHING_TO_REPEAT', 'This booking has no room left to repeat');
    if (lines.some((l) => l.day_use_from)) throw fail(409, 'REPEAT_DAY_USE', 'A day-use booking cannot be repeated');
    const p = await trx.selectFrom('property').select(['business_date', 'currency']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const m = await trx.selectFrom('loyalty_member as m').innerJoin('loyalty_programme as g', 'g.tenant_id', 'm.tenant_id').select('m.member_no').where('m.guest_id', '=', r.guest_id).where('m.status', '=', 'ACTIVE').where('g.active', '=', true).executeTakeFirst();
    const agent = await trx.selectFrom('reservation_agent').select('agent_id').where('reservation_id', '=', id).executeTakeFirst();
    const first = lines.map((l) => String(l.arrival)).sort()[0]!, last = lines.map((l) => String(l.departure)).sort().slice(-1)[0]!;
    return { r, lines, first, nights: diffDays(last, first), currency: p.currency, businessDate: String(p.business_date), memberNo: m?.member_no ?? null, agentId: agent?.agent_id ?? null };
  }
  private comesFrom(r: Res) { return KEEPS.includes(r.source) || r.source.startsWith('DIRECT_') ? { source: r.source, channel: r.channel } : { source: 'PHONE', channel: 'PHONE' }; }

  /** The same rooms from another day, at the prices in force now. */
  private async price(propertyId: string, userId: string, s: Source, arrival: string): Promise<Priced> {
    const by = diffDays(arrival, s.first); const out: Priced = { arrival, departure: addDays(arrival, s.nights), total: 0n, deposit: 0n, tokens: [], problem: null };
    const seen = new Map<string, { want: number; left: number }>();                            // two rooms of one type need two free
    try {
      const quotes = new Map<string, Awaited<ReturnType<RatesService['quote']>>>();
      for (const l of s.lines) {
        const a = addDays(String(l.arrival), by), d = addDays(String(l.departure), by);
        const ask = { arrival: a, departure: d, adults: l.adults, children: l.children, extraBeds: l.extra_beds, channel: this.comesFrom(s.r).channel, residency: s.r.residency, companyId: s.r.company_id, agentId: s.agentId, roomTypeId: l.room_type_id, includeUnavailable: true, ...(s.memberNo ? { memberNo: s.memberNo } : {}) };
        const k = JSON.stringify(ask); const q = quotes.get(k) ?? await this.rates.quote(propertyId, userId, parse(QuoteRequest, ask)); quotes.set(k, q);
        const o = (q.options as unknown as Array<{ plan: { id: string }; roomsLeft: number; reasons: Problem[]; quoteToken: string | null; totalExTax: { amount: string }; depositDue: { amount: string } }>).find((x) => x.plan.id === l.rate_plan_id);
        if (!o) throw fail(409, 'RATE_GONE', 'The rate of this booking is no longer sold for this room');
        if (!o.quoteToken) throw fail(409, o.reasons[0]?.code ?? 'NOT_SELLABLE', o.reasons[0]?.message ?? 'Not for sale on these dates');
        const t = `${l.room_type_id}:${a}:${d}`, n = seen.get(t) ?? { want: 0, left: o.roomsLeft }; n.want += 1; seen.set(t, n);
        if (n.want > n.left) throw fail(409, 'SOLD_OUT', `Only ${n.left} of these rooms ${n.left === 1 ? 'is' : 'are'} free`);
        out.total += minor(o.totalExTax.amount); out.deposit += minor(o.depositDue.amount); out.tokens.push(o.quoteToken);
      }
    } catch (e) { out.problem = this.problem(e); }
    return out;
  }
  /** What the series already has on its dates, leaving out stays that were cancelled: those can be booked again. */
  private async taken(trx: Trx, s: Source) {
    if (!s.r.series_id) return new Map<string, { id: string; no: string }>();
    const rows = await trx.selectFrom('reservation').select(['id', 'confirmation_no', 'series_date']).where('series_id', '=', s.r.series_id).where('status', 'not in', ['CANCELLED', 'NO_SHOW']).execute();
    return new Map(rows.map((r) => [String(r.series_date), { id: r.id, no: r.confirmation_no }]));
  }

  async preview(propertyId: string, id: string, userId: string, body: unknown) {
    const i = parse(Pattern, body); const step = i.everyWeeks * 7;
    const { s, taken } = await this.tdb.tx(async (trx) => { const s = await this.source(trx, propertyId, id); return { s, taken: await this.taken(trx, s) }; });
    if (step < s.nights) throw fail(422, 'REPEAT_OVERLAPS', `This stay is ${s.nights} nights long, so it cannot start again every ${i.everyWeeks === 1 ? 'week' : `${i.everyWeeks} weeks`}`);
    let d = addDays(s.first, step); while (d < s.businessDate) d = addDays(d, step);          // an old booking goes on from today, on its own weekday
    const items = [];
    for (let k = 0; k < i.times; k++, d = addDays(d, step)) {
      const has = taken.get(d);
      if (has) { items.push({ arrival: d, departure: addDays(d, s.nights), booked: { reservationId: has.id, confirmationNo: has.no }, total: null, deposit: null, problem: null }); continue; }
      const q = await this.price(propertyId, userId, s, d);
      items.push({ arrival: d, departure: q.departure, booked: null, total: q.problem ? null : fmt(q.total, s.currency), deposit: q.problem ? null : fmt(q.deposit, s.currency), problem: q.problem });
    }
    return { from: { arrival: s.first, departure: addDays(s.first, s.nights), rooms: s.lines.length, total: fmt(s.lines.reduce((a, l) => a + BigInt(l.total_minor), 0n), s.currency) }, items };
  }

  async repeat(propertyId: string, id: string, userId: string, body: unknown) {
    const i = parse(Repeat, body);
    const s = await this.tdb.tx((trx) => this.source(trx, propertyId, id));
    const dates = [...new Map(i.stays.map((x) => [x.arrival, x])).values()].sort((a, b) => (a.arrival < b.arrival ? -1 : 1));
    for (const x of dates) {
      if (x.arrival < s.businessDate) throw fail(422, 'DATE_IN_PAST', `Arrival cannot be before the business date (${s.businessDate})`);
      if (diffDays(x.arrival, s.first) % 7 !== 0) throw fail(422, 'VALIDATION_FAILED', 'A repeat starts on the same weekday');
    }
    const seriesId = await this.tdb.tx((trx) => this.seriesOf(trx, propertyId, id, s.first, userId));
    const from = this.comesFrom(s.r);
    const results: Array<{ arrival: string; ok: boolean; reservationId?: string; confirmationNo?: string; already?: boolean; code?: string; message?: string }> = [];
    for (const x of dates) {
      try {
        const q = await this.price(propertyId, userId, s, x.arrival);
        const made = await this.tdb.tx(async (trx) => {
          await trx.selectFrom('reservation_series').select('id').where('id', '=', seriesId).forUpdate().execute();      // one at a time: the same date sent twice is booked once
          const has = (await this.taken(trx, { ...s, r: { ...s.r, series_id: seriesId } })).get(x.arrival);
          if (has) return { id: has.id, no: has.no, already: true };
          if (q.problem) throw fail(409, q.problem.code, q.problem.message);
          if (q.total !== minor(x.total)) throw fail(409, 'PRICE_CHANGED', `The price is now ${fmt(q.total, s.currency).amount}. Look at the dates again.`);
          const b = await this.res.createIn(trx, propertyId, userId, parse(CreateReservation, {
            guestId: s.r.guest_id, source: from.source, lines: q.tokens.map((quoteToken) => ({ quoteToken })), companyId: s.r.company_id, ...(s.agentId ? { agentId: s.agentId } : {}), marketSegment: from.source === s.r.source ? s.r.market_segment : null,
            notesInternal: s.r.notes_internal, notesGuest: s.r.notes_guest, specialRequests: s.r.special_requests, ...(s.r.expected_arrival ? { expectedArrival: String(s.r.expected_arrival).slice(0, 5) } : {}),
          })) as unknown as { id: string; confirmationNo: string; lines: Array<{ id: string; lineNo: number }> };
          await trx.updateTable('reservation').set({ series_id: seriesId, series_date: x.arrival }).where('id', '=', b.id).execute();
          for (const [k, l] of s.lines.entries()) if (l.bed_wish) await trx.updateTable('reservation_room').set({ bed_wish: l.bed_wish }).where('reservation_id', '=', b.id).where('line_no', '=', k + 1).execute();
          await this.res.history(trx, propertyId, b.id, { action: 'REPEATED_FROM', details: { reservationId: id, confirmationNo: s.r.confirmation_no } });
          return { id: b.id, no: b.confirmationNo, already: false };
        });
        results.push({ arrival: x.arrival, ok: true, reservationId: made.id, confirmationNo: made.no, ...(made.already ? { already: true } : {}) });
      } catch (e) { results.push({ arrival: x.arrival, ok: false, ...this.problem(e) }); }
    }
    const made = results.filter((x) => x.ok && !x.already);
    if (made.length) await this.tdb.tx(async (trx) => {
      await this.res.history(trx, propertyId, id, { action: 'REPEATED', reason: made.map((x) => x.confirmationNo).join(', ').slice(0, 300), details: { seriesId, made: made.length } });
      await this.audit.record(trx, { action: 'reservation.repeat', resourceType: 'reservation', resourceId: id, propertyId, after: { seriesId, made: made.map((x) => x.confirmationNo), failed: results.length - results.filter((x) => x.ok).length } });
    });
    return { done: made.length, failed: results.filter((x) => !x.ok).length, results, series: (await this.series(propertyId, id)).items };
  }

  /** The booking's series, begun with it if it has none. The booking is locked, so that two people repeating it at once begin one. */
  private async seriesOf(trx: Trx, propertyId: string, id: string, first: string, userId: string) {
    const r = await trx.selectFrom('reservation').select('series_id').where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    if (r.series_id) return r.series_id;
    const s = await trx.insertInto('reservation_series').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, first_id: id, created_by: userId }).returning('id').executeTakeFirstOrThrow();
    await trx.updateTable('reservation').set({ series_id: s.id, series_date: first }).where('id', '=', id).execute();
    return s.id;
  }

  /** Every stay of the series this booking belongs to, oldest first. */
  series(propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select('series_id').where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'Reservation not found');
      if (!r.series_id) return { items: [] };
      const rows = (await sql<{ id: string; no: string; status: string; currency: string; arrival: string; departure: string; total: string }>`SELECT r.id, r.confirmation_no AS no, r.status, r.currency, min(l.arrival)::text AS arrival, max(l.departure)::text AS departure,
          coalesce(sum(l.total_minor) FILTER (WHERE l.status NOT IN ('CANCELLED','NO_SHOW')), 0)::text AS total
        FROM reservation r JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id WHERE r.tenant_id = ${currentTenant().tenantId} AND r.series_id = ${r.series_id} GROUP BY r.id, r.confirmation_no, r.status, r.currency ORDER BY 5, 1`.execute(trx)).rows;
      return { items: rows.map((x) => ({ id: x.id, confirmationNo: x.no, status: x.status, arrival: x.arrival, departure: x.departure, total: fmt(x.total, x.currency), current: x.id === id })) };
    });
  }

  /** Cancels the stays picked, each by its own cancellation terms: a fee is charged or waived on the booking itself. One that cannot be cancelled is listed and the others go ahead. */
  async cancel(propertyId: string, id: string, userId: string, body: unknown) {
    const i = parse(CancelSeries, body); const all = (await this.series(propertyId, id)).items; const results = [];
    for (const rid of [...new Set(i.reservationIds)]) {
      const x = all.find((b) => b.id === rid); const base = { reservationId: rid, confirmationNo: x?.confirmationNo ?? null };
      try {
        if (!x) throw fail(404, 'NOT_IN_SERIES', 'This booking is not one of the series');
        if (x.status !== 'CONFIRMED' && x.status !== 'OPTION') throw fail(409, 'NOT_COMING', 'Only a stay still to come can be cancelled');
        await this.res.cancel(propertyId, rid, userId, { reason: i.reason, code: i.code, waiveFee: false });
        results.push({ ...base, ok: true });
      } catch (e) { results.push({ ...base, ok: false, ...this.problem(e) }); }
    }
    return { done: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results, series: (await this.series(propertyId, id)).items };
  }
}
const minor = (amount: string) => BigInt(amount.replace('.', ''));

@Controller('v1/properties/:propertyId/reservations/:id')
export class RepeatStaysController {
  constructor(@Inject(RepeatStaysService) private readonly svc: RepeatStaysService) {}
  @Get('series') @RequirePermission('reservation.view', P) series(@Param('propertyId', pipe()) pid: string, @Param('id', pipe()) id: string) { return this.svc.series(pid, id); }
  @Post('repeat/preview') @HttpCode(200) @RequirePermission('reservation.create', P) preview(@Param('propertyId', pipe()) pid: string, @Param('id', pipe()) id: string, @Body() b: unknown) { return this.svc.preview(pid, id, me(), b); }
  @Post('repeat') @HttpCode(200) @RequirePermission('reservation.create', P) repeat(@Param('propertyId', pipe()) pid: string, @Param('id', pipe()) id: string, @Body() b: unknown) { return this.svc.repeat(pid, id, me(), b); }
  @Post('series/cancel') @HttpCode(200) @RequirePermission('reservation.cancel', P) cancel(@Param('propertyId', pipe()) pid: string, @Param('id', pipe()) id: string, @Body() b: unknown) { return this.svc.cancel(pid, id, me(), b); }
}
