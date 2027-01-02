import { oversoldWaiting } from '../reservations/oversold.js';
import { dayIn, followUpsDue } from '../sales/sales.js';
import { renewalsDue } from '../sales/contracts.js';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { Money, addDays, civilDateIn } from '@hos/domain-types';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { loadBillCorrections } from '../folio/bill-correction-view.js';
import { FolioService } from '../folio/folio.service.js';
import { arrivalDay } from '../folio/leaving-date.js';
import { autoState } from '../night-audit/automatic-window.js';
import { openRejections } from '../folio/open-rejections.js';
import { otherSales } from '../folio/other-sales.js';
import { requestNeeded } from '../guest-portal/request-needed.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { notReady } from '../housekeeping/status.js';
import { incomeAuditWaiting } from '../night-audit/income-audit.js';
import { orderBills, orderNo as purchaseNo } from '../finance/purchase-match.js';
import { JUMP_DAYS, daysBetween, dueState, steps as utilitySteps } from '../maintenance/utilities.js';

export type Level = 'BLOCKER' | 'ACTION' | 'INFO';
export interface Blocker { code: string; level: Level; amount?: { amount: string; currency: string } }
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
const RANK: Record<Level, number> = { BLOCKER: 0, ACTION: 1, INFO: 2 };
type Trx = Transaction<DB>;
/** Tonight's night audit is due from this hour on the business day (local time); it can be run from 20:00. */
const AUDIT_DUE_HOUR = 23;
const AUDIT_STALL_MS = 5 * 60_000;

export interface InboxItem { id: string; kind: string; level: Level; at: string | null; reservationId?: string; /** the room of the booking it is about, when it is about one */ lineId?: string; roomNumber?: string; guest?: string; amount?: { amount: string; currency: string }; count?: number; title?: string }

/**
 * The day's work for the front desk, and the shared inbox. Everything here is *derived* from records that already exist, so nothing can go out of step: a blocker disappears the moment
 * the thing it describes is fixed. Blockers are decided on the server so the screen can show them before anyone starts a long workflow.
 */
@Injectable()
export class WorkdayService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(CLOCK) private readonly clock: ClockLike) {}

  private async can(userId: string, permission: string, propertyId: string) { return (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW'; }

  /**
   * Where closing the business day stands, by the branch's own clock: the days the night audit has been missed (the business date is behind the calendar),
   * whether tonight's audit is due (from 23:00 on the business day), and whether a started audit has stopped (failed, or stalled for five minutes).
   */
  private async closing(trx: Trx, propertyId: string, bd: string) {
    const p = await trx.selectFrom('property').select(['timezone', 'status']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const now = this.clock.now();
    const localDate = civilDateIn(p.timezone, now);
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: p.timezone, hour: '2-digit', hour12: false }).format(new Date(now))) % 24;
    const daysBehind = localDate > bd ? Math.round((Date.parse(`${localDate}T00:00:00Z`) - Date.parse(`${bd}T00:00:00Z`)) / 86_400_000) : 0;
    const run = await trx.selectFrom('night_audit_run').select(['status', 'updated_at']).where('property_id', '=', propertyId).where('business_date', '=', bd).where('status', 'in', ['RUNNING', 'FAILED']).orderBy('started_at', 'desc').limit(1).executeTakeFirst();
    const stopped = !!run && (run.status === 'FAILED' || now - new Date(run.updated_at).getTime() > AUDIT_STALL_MS);
    const live = p.status === 'LIVE';
    // where the night audit runs by itself, nobody needs to run it: until its hour, and while it keeps trying, they need to clear its way
    const auto = live && daysBehind <= 1 ? await autoState(trx, propertyId, bd, p.timezone, now) : null;
    return { automatic: auto && auto.phase !== 'OVER' && (daysBehind === 1 || (localDate === bd && hour >= AUDIT_DUE_HOUR)) ? { time: auto.time, until: auto.until, trying: auto.phase === 'TRYING', waitingFor: auto.attempt?.status === 'WAITING' ? auto.attempt.reasons.map((r) => r.kind) : [] } : null, localDate, daysBehind: live ? daysBehind : 0, due: live && !run && daysBehind === 0 && localDate === bd && hour >= AUDIT_DUE_HOUR, stopped: live && stopped, running: !!run && !stopped };
  }

  /** What the branch has sold and taken for one business day (today by default): room nights, food and other charges, and cancellation and no-show charges on their own, then the money received by how it was paid.
   *  Room nights are the nights in house for that date at the prices on the bookings, so the figure is there during the day, before the night audit posts them. A charge taken back (a waived fee, a wrong line) comes off on the day it is taken back. Before tax. */
  async salesSummary(propertyId: string, date?: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const bd = date ?? p.business_date; const t = currentTenant().tenantId; const cur = p.currency;
      const one = async (q: ReturnType<typeof sql>) => ((await q.execute(trx)).rows[0] ?? {}) as Record<string, string>;
      const rooms = await one(sql`SELECT coalesce(sum(n.total_minor), 0)::text AS v, count(*)::int AS nights FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id
        WHERE n.tenant_id = ${t} AND n.property_id = ${propertyId} AND n.business_date = ${bd}::date AND l.status IN ('CHECKED_IN','CHECKED_OUT')`);
      const other = await one(otherSales(t, propertyId, bd));
      const pay = await sql<{ method: string; v: string; n: number }>`SELECT method::text AS method, coalesce(sum(amount_minor), 0)::text AS v, count(*)::int AS n FROM payment
        WHERE tenant_id = ${t} AND property_id = ${propertyId} AND business_date = ${bd}::date AND status = 'CAPTURED' AND kind <> 'REFUND' GROUP BY method`.execute(trx);
      const refunds = await one(sql`SELECT coalesce(sum(amount_minor), 0)::text AS v FROM payment WHERE tenant_id = ${t} AND property_id = ${propertyId} AND business_date = ${bd}::date AND status = 'CAPTURED' AND kind = 'REFUND'`);
      const pending = await one(sql`SELECT coalesce(sum(amount_minor), 0)::text AS v, count(*)::int AS n FROM payment WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'PENDING_VERIFICATION'`);
      const credit = await one(sql`SELECT coalesce(sum(amount_minor), 0)::text AS v, count(*)::int AS n FROM ar_item WHERE tenant_id = ${t} AND property_id = ${propertyId} AND item_date = ${bd}::date`);
      const by = (m: string) => BigInt(pay.rows.find((x) => x.method === m)?.v ?? '0');
      const collected = pay.rows.reduce((a, x) => a + BigInt(x.v), 0n);
      // the room nights are at their booked prices, which already hold what the rate includes (breakfast, a transfer): those parts are not counted again
      const roomsV = BigInt(rooms.v ?? '0'), otherV = BigInt(other.other ?? '0') - BigInt(other.in_room ?? '0'), feesV = BigInt(other.fees ?? '0');
      return { date: bd, businessDate: p.business_date, currency: cur, nights: Number(rooms.nights ?? 0),
        sales: { rooms: fmt(roomsV, cur), other: fmt(otherV, cur), fees: fmt(feesV, cur), total: fmt(roomsV + otherV + feesV, cur) },
        collected: { cash: fmt(by('CASH'), cur), card: fmt(by('CARD_SLIP'), cur), bankTransfer: fmt(by('BANK_TRANSFER'), cur), wallet: fmt(by('WALLET'), cur), total: fmt(collected, cur), refunds: fmt(BigInt(refunds.v ?? '0'), cur), net: fmt(collected - BigInt(refunds.v ?? '0'), cur) },
        billedToCompany: { amount: fmt(BigInt(credit.v ?? '0'), cur), count: Number(credit.n ?? 0) },
        waitingForVerification: { amount: fmt(BigInt(pending.v ?? '0'), cur), count: Number(pending.n ?? 0) } };
    });
  }

  /** One day at a branch, today or any day before: who arrived and left, who was in house, no-shows, cancellations, new bookings taken, and the day's sales and money. */
  async dayReview(propertyId: string, date: string) {
    const sales = await this.salesSummary(propertyId, date);
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const t = currentTenant().tenantId; const cur = p.currency;
      const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow()).timezone;
      if (date > p.business_date) throw new HttpException({ code: 'FUTURE_DATE', message: `Pick ${p.business_date} or an earlier day` }, 422);
      const room = sql`(SELECT rm.number FROM room_assignment a JOIN room rm ON rm.id = a.room_id WHERE a.assignment_ref = l.id ORDER BY a.created_at DESC LIMIT 1)`;
      const base = sql`FROM reservation_room l JOIN reservation r ON r.id = l.reservation_id AND r.tenant_id = l.tenant_id JOIN guest g ON g.id = r.guest_id AND g.tenant_id = r.tenant_id JOIN room_type rt ON rt.id = l.room_type_id`;
      type Line = { reservation_id: string; confirmation_no: string; guest: string; room_type: string; room: string | null; arrival: string; departure: string; source: string; original_departure: string | null };
      const cols = sql`l.reservation_id, r.confirmation_no, g.full_name AS guest, rt.name AS room_type, ${room} AS room, l.arrival::text, l.departure::text, r.source, l.original_departure::text`;
      const arrived = (await sql<Line>`SELECT ${cols} ${base} WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.checked_in_business_date = ${date}::date ORDER BY l.checked_in_at LIMIT 200`.execute(trx)).rows;
      const left = (await sql<Line>`SELECT ${cols} ${base} WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.checked_out_business_date = ${date}::date ORDER BY l.checked_out_at LIMIT 200`.execute(trx)).rows;
      const noShows = (await sql<Line>`SELECT ${cols} ${base} WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.status = 'NO_SHOW' AND l.arrival = ${date}::date ORDER BY g.full_name LIMIT 200`.execute(trx)).rows;
      // the rooms cancelled on that business day, by booking: one room of a party is that room, not the whole booking
      const cancelled = (await sql<{ reservation_id: string; confirmation_no: string; guest: string; arrival: string; departure: string; rooms: number; of_rooms: number; reason: string | null; penalty: string; waived: string }>`
        SELECT r.id AS reservation_id, r.confirmation_no, g.full_name AS guest, min(l.arrival)::text AS arrival, max(l.departure)::text AS departure, count(*)::int AS rooms,
          (SELECT count(*)::int FROM reservation_room x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id) AS of_rooms,
          coalesce((array_agg(h.reason ORDER BY h.occurred_at DESC) FILTER (WHERE h.reason IS NOT NULL))[1], r.cancel_reason) AS reason, (r.penalty_minor - r.penalty_waived_minor)::text AS penalty, r.penalty_waived_minor::text AS waived
        FROM reservation_room l JOIN reservation r ON r.id = l.reservation_id AND r.tenant_id = l.tenant_id JOIN guest g ON g.id = r.guest_id AND g.tenant_id = r.tenant_id
          LEFT JOIN LATERAL (SELECT hh.reason, hh.occurred_at FROM reservation_history hh WHERE hh.tenant_id = l.tenant_id AND hh.reservation_room_id = l.id AND hh.to_status = 'CANCELLED' ORDER BY hh.occurred_at DESC LIMIT 1) h ON true
        WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.status = 'CANCELLED' AND l.cancelled_business_date = ${date}::date
        GROUP BY r.id, r.tenant_id, r.confirmation_no, g.full_name, r.cancel_reason, r.penalty_minor, r.penalty_waived_minor ORDER BY max(h.occurred_at) NULLS LAST LIMIT 200`.execute(trx)).rows;
      const booked = (await sql<{ n: number; rooms: number; nights: number; value: string; source: string }>`
        SELECT count(DISTINCT r.id)::int AS n, count(l.id)::int AS rooms, coalesce(sum(l.departure - l.arrival), 0)::int AS nights, coalesce(sum(l.total_minor), 0)::text AS value, r.source
        FROM reservation r JOIN reservation_room l ON l.reservation_id = r.id AND l.tenant_id = r.tenant_id
        WHERE r.tenant_id = ${t} AND r.property_id = ${propertyId} AND (r.created_at AT TIME ZONE ${tz})::date = ${date}::date GROUP BY r.source ORDER BY 1 DESC`.execute(trx)).rows;
      const occ = (await sql<{ sold: number; rooms: number; blocked: number }>`SELECT
        (SELECT count(*)::int FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id WHERE n.tenant_id = ${t} AND n.property_id = ${propertyId} AND n.business_date = ${date}::date AND l.status IN ('CHECKED_IN','CHECKED_OUT')) AS sold,
        (SELECT count(*)::int FROM room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'ACTIVE') AS rooms,
        (SELECT count(DISTINCT room_id)::int FROM room_block WHERE tenant_id = ${t} AND property_id = ${propertyId} AND cancelled_at IS NULL AND start_date <= ${date}::date AND end_date > ${date}::date) AS blocked`.execute(trx)).rows[0]!;
      const sellable = Math.max(0, occ.rooms - occ.blocked);
      const line = (x: Line) => ({ reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, roomType: x.room_type, room: x.room, arrival: x.arrival, departure: x.departure, source: x.source });
      return {
        date, businessDate: p.business_date, closed: date < p.business_date, currency: cur,
        counts: { arrived: arrived.length, left: left.length, inHouse: occ.sold, sellable, occupancyPct: sellable ? Math.round((occ.sold * 1000) / sellable) / 10 : 0, noShows: noShows.length, cancelled: cancelled.length, booked: booked.reduce((a, b) => a + b.n, 0) },
        arrived: arrived.map(line), left: left.map((x) => ({ ...line(x), early: !!x.original_departure && x.original_departure > date })), noShows: noShows.map(line),
        cancelled: cancelled.map((x) => ({ reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, arrival: x.arrival, departure: x.departure, rooms: x.rooms, ofRooms: x.of_rooms, reason: x.reason, penalty: fmt(x.penalty, cur), waived: fmt(x.waived, cur) })),
        booked: { bookings: booked.reduce((a, b) => a + b.n, 0), rooms: booked.reduce((a, b) => a + b.rooms, 0), nights: booked.reduce((a, b) => a + b.nights, 0), value: fmt(booked.reduce((a, b) => a + BigInt(b.value), 0n), cur), bySource: booked.map((b) => ({ source: b.source, bookings: b.n, value: fmt(b.value, cur) })) },
        sales: sales.sales, collected: sales.collected, billedToCompany: sales.billedToCompany, waitingForVerification: date === p.business_date ? sales.waitingForVerification : null,
      };
    });
  }

  async today(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const bd = p.business_date; const t = currentTenant().tenantId; const cur = p.currency;
      // while last night's audit is late, the guests of today are listed too: they can be checked in (from today) and out
      const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow()).timezone;
      const day = arrivalDay({ businessDate: bd, timezone: tz, now: this.clock.now() });
      const arr = await sql<{ reservation_id: string; line_id: string; confirmation_no: string; status: string; guest: string; vip: boolean; do_not_rent: boolean; residency: string; source: string; at_risk: boolean; special: string | null; eta: string | null;
        type_code: string; type_name: string; arrival: string; departure: string; adults: number; children: number; room_id: string | null; room_no: string | null; hk: string | null; blocked: boolean; deposit_paid: string; deposit_required: string; pre_checkin: boolean; held_late: boolean; du_from: string | null; du_to: string | null }>`
        SELECT r.id AS reservation_id, l.id AS line_id, r.confirmation_no, l.status, g.full_name AS guest, g.vip, g.do_not_rent, r.residency, r.source, r.at_risk, r.special_requests AS special, to_char(r.expected_arrival, 'HH24:MI') AS eta,
          rt.code AS type_code, rt.name AS type_name, l.arrival::text, l.departure::text, l.adults, l.children, rm.id AS room_id, rm.number AS room_no, rm.hk_status AS hk,
          to_char(l.day_use_from, 'HH24:MI') AS du_from, to_char(l.day_use_to, 'HH24:MI') AS du_to,
          (rm.id IS NOT NULL AND EXISTS (SELECT 1 FROM room_block b WHERE b.tenant_id = rm.tenant_id AND b.room_id = rm.id AND b.cancelled_at IS NULL AND b.start_date <= GREATEST(l.arrival, ${bd}::date) AND b.end_date > GREATEST(l.arrival, ${bd}::date))) AS blocked,
          r.deposit_paid_minor::text AS deposit_paid, r.deposit_required_minor::text AS deposit_required,
          EXISTS (SELECT 1 FROM pre_checkin pc WHERE pc.tenant_id = r.tenant_id AND pc.reservation_id = r.id) AS pre_checkin,
          EXISTS (SELECT 1 FROM late_arrival_hold h WHERE h.tenant_id = l.tenant_id AND h.reservation_room_id = l.id AND h.business_date = ${addDays(bd, -1)}::date AND h.outcome IN ('HELD','ARRIVED')) AS held_late
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN room_type rt ON rt.id = l.room_type_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND a.status IN ('ASSIGNED','IN_HOUSE') LEFT JOIN room rm ON rm.id = a.room_id
        WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.status IN ('CONFIRMED','CHECKED_IN')
          AND (l.arrival BETWEEN ${bd}::date AND ${day}::date                                  -- and late arrivals the night audit kept the room for last night
            OR EXISTS (SELECT 1 FROM late_arrival_hold h WHERE h.tenant_id = l.tenant_id AND h.reservation_room_id = l.id AND h.business_date = ${addDays(bd, -1)}::date AND h.outcome IN ('HELD','ARRIVED')))
        ORDER BY l.status DESC, g.full_name`.execute(trx);
      const dep = await sql<{ reservation_id: string; line_id: string; confirmation_no: string; status: string; guest: string; vip: boolean; type_code: string; arrival: string; departure: string; room_no: string | null; balance: string | null; owed: string | null; credit: string | null; folio_status: string | null; others_stay: boolean; du_from: string | null; du_to: string | null }>`
        SELECT r.id AS reservation_id, l.id AS line_id, r.confirmation_no, l.status, g.full_name AS guest, g.vip, rt.code AS type_code, l.arrival::text, l.departure::text, rm.number AS room_no, b.balance, b.owed, b.credit, f.status AS folio_status,
          to_char(l.day_use_from, 'HH24:MI') AS du_from, to_char(l.day_use_to, 'HH24:MI') AS du_to,
          EXISTS (SELECT 1 FROM reservation_room o WHERE o.tenant_id = l.tenant_id AND o.reservation_id = l.reservation_id AND o.id <> l.id AND o.status = 'CHECKED_IN' AND o.departure > ${day}::date) AS others_stay
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN room_type rt ON rt.id = l.room_type_id
        LEFT JOIN room_assignment a ON a.assignment_ref = l.id AND ((l.status = 'CHECKED_IN' AND a.status = 'IN_HOUSE') OR (l.status = 'CHECKED_OUT' AND a.status = 'ENDED' AND a.end_reason = 'CHECK_OUT')) LEFT JOIN room rm ON rm.id = a.room_id
        LEFT JOIN folio f ON f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND f.folio_type = 'GUEST' AND f.status <> 'VOID'
        -- every window of the stay: the guest leaves only once each is settled, so what one owes is owed even when the room is billed to another
        LEFT JOIN LATERAL (SELECT sum(w.balance_minor)::text AS balance, sum(w.balance_minor) FILTER (WHERE w.balance_minor > 0)::text AS owed, (-sum(w.balance_minor) FILTER (WHERE w.balance_minor < 0))::text AS credit
          FROM folio w WHERE w.tenant_id = r.tenant_id AND w.reservation_id = r.id AND w.folio_type IN ('GUEST','WINDOW') AND w.status <> 'VOID') b ON true
        WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND ((l.status = 'CHECKED_IN' AND (l.departure <= ${day}::date OR (l.day_use_from IS NOT NULL AND l.arrival <= ${day}::date))) OR   -- a day use (D4) leaves the day it came
          (l.status = 'CHECKED_OUT' AND l.checked_out_business_date >= ${bd}::date))
        ORDER BY l.status DESC, l.departure, g.full_name`.execute(trx);
      const inHouse = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'CHECKED_IN'`.execute(trx)).rows[0]!.n;
      const noShows = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM reservation_room l WHERE l.tenant_id = ${t} AND l.property_id = ${propertyId} AND l.status = 'CONFIRMED' AND l.arrival < ${bd}::date
        AND NOT EXISTS (SELECT 1 FROM late_arrival_hold h WHERE h.tenant_id = l.tenant_id AND h.reservation_room_id = l.id AND h.business_date = ${addDays(bd, -1)}::date AND h.outcome = 'HELD')`.execute(trx)).rows[0]!.n;

      const arrivals = arr.rows.map((a) => {
        const blockers: Blocker[] = [];
        if (a.status === 'CONFIRMED') {
          if (a.do_not_rent) blockers.push({ code: 'GUEST_FLAGGED', level: 'BLOCKER' });
          if (!a.room_id) blockers.push({ code: 'NO_ROOM', level: 'ACTION' });
          else if (a.blocked) blockers.push({ code: 'ROOM_OUT_OF_SERVICE', level: 'BLOCKER' });
          else if (notReady(a.hk)) blockers.push({ code: 'ROOM_NOT_READY', level: 'BLOCKER' });
          if (a.at_risk) blockers.push({ code: 'AT_RISK', level: 'ACTION' });
          if (a.residency === 'NON_RESIDENT') blockers.push({ code: 'PASSPORT_NEEDED', level: 'INFO' });
          if (a.special) blockers.push({ code: 'SPECIAL_REQUEST', level: 'INFO' });
          if (a.pre_checkin) blockers.push({ code: 'PRE_CHECKED_IN', level: 'INFO' });          // the guest sent their details and ID before arriving
          if (a.held_late) blockers.push({ code: 'LATE_ARRIVAL_HELD', level: 'INFO' });          // the room was kept last night and that night is already on the bill
        }
        blockers.sort((x, y) => RANK[x.level] - RANK[y.level]);
        return { reservationId: a.reservation_id, lineId: a.line_id, confirmationNo: a.confirmation_no, status: a.status, guest: { name: a.guest, vip: a.vip }, roomType: { code: a.type_code, name: a.type_name }, adults: a.adults, children: a.children, dayUse: a.du_from ? { from: a.du_from, to: a.du_to } : null,
          room: a.room_id ? { id: a.room_id, number: a.room_no!, hkStatus: a.hk! } : null, specialRequests: a.special, expectedArrival: a.eta, source: a.source, blockers, preCheckin: a.pre_checkin, arrival: a.arrival, depositPaid: fmt(a.deposit_paid, cur), nights: Math.round((Date.parse(a.departure) - Date.parse(a.arrival)) / 86_400_000) };
      });
      const departures = dep.rows.map((d) => {
        const blockers: Blocker[] = []; const bal = BigInt(d.balance ?? '0');
        if (d.status === 'CHECKED_IN') {
          // other rooms of the booking stay on: this one may leave, and the bill is settled when the last room does
          if (d.others_stay) blockers.push({ code: 'BILL_STAYS_OPEN', level: 'INFO' });
          else {
            const owed = BigInt(d.owed ?? '0'), credit = BigInt(d.credit ?? '0');
            if (owed > 0n) blockers.push({ code: 'BALANCE_DUE', level: 'ACTION', amount: fmt(owed, cur) });
            if (credit > 0n) blockers.push({ code: 'OVERPAID', level: 'INFO', amount: fmt(credit, cur) });
          }
          if (d.departure < bd) blockers.push({ code: 'OVERDUE_DEPARTURE', level: 'ACTION' });
        }
        blockers.sort((x, y) => RANK[x.level] - RANK[y.level]);
        return { reservationId: d.reservation_id, lineId: d.line_id, confirmationNo: d.confirmation_no, status: d.status, guest: { name: d.guest, vip: d.vip }, roomType: { code: d.type_code }, room: d.room_no, departure: d.departure, dayUse: d.du_from ? { from: d.du_from, to: d.du_to } : null, balance: fmt(bal, cur), blockers };
      });
      const worst = (xs: Array<{ blockers: Blocker[] }>) => xs.filter((x) => x.blockers.some((b) => b.level !== 'INFO')).length;
      const closing = await this.closing(trx, propertyId, bd);
      return { businessDate: bd, arrivalDate: day, closing, summary: { arrivalsPending: arrivals.filter((a) => a.status === 'CONFIRMED').length, arrivalsDone: arrivals.filter((a) => a.status === 'CHECKED_IN').length, departuresPending: departures.filter((d) => d.status === 'CHECKED_IN').length,
        departuresDone: departures.filter((d) => d.status === 'CHECKED_OUT').length, inHouse, noShowCandidates: noShows, arrivalsWithProblems: worst(arrivals.filter((a) => a.status === 'CONFIRMED')), departuresWithProblems: worst(departures.filter((d) => d.status === 'CHECKED_IN')) }, arrivals, departures };
    });
  }

  /** What is waiting on someone, drawn from the records themselves and limited to what this user may act on. Most urgent first. */
  async inbox(propertyId: string, userId: string) {
    const [seeRes, seeFolio, verify, take, compliance, maint, rateApprove, takeBookings, hkLead, blocks, runAudit, manage, kitchen, seeCases, manageCases, seeRestricted, setPrices, incomeAudit, sell] = await Promise.all(['reservation.view', 'folio.view', 'payment.verify', 'payment.take', 'compliance.view', 'maintenance.view', 'rate.approve', 'reservation.create', 'housekeeping.assign', 'inventory.block', 'nightaudit.run', 'management.view', 'fnb.order', 'case.view', 'case.manage', 'case.restricted', 'menu.manage', 'income_audit.review', 'sales.manage'].map((x) => this.can(userId, x, propertyId)));
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const bd = p.business_date; const t = currentTenant().tenantId; const cur = p.currency;
      const items: InboxItem[] = [];
      // closing the day: a night audit that stopped, a night that was never closed (everything since is recorded on the old date), or tonight's audit now due
      const c = runAudit || manage || take ? await this.closing(trx, propertyId, bd) : null;
      // it closes by itself in the morning, and a drawer left open is what stops it most: its cashier hears it from 23:00 on, and while it waits
      if (c?.automatic && take) {
        const mine = await trx.selectFrom('cashier_session').select('id').where('property_id', '=', propertyId).where('user_id', '=', userId).where('status', '=', 'OPEN').limit(1).executeTakeFirst();
        if (mine) items.push({ id: `DRAWER_BEFORE_AUDIT:${mine.id}`, kind: 'DRAWER_BEFORE_AUDIT', level: c.automatic.trying ? 'BLOCKER' : 'ACTION', at: null, title: c.automatic.trying ? c.automatic.until : c.automatic.time });
      }
      if (c && (runAudit || manage)) {
        if (c.automatic && !c.stopped) { if (c.automatic.waitingFor.length) items.push({ id: `AUDIT_WAITING:${bd}`, kind: 'AUDIT_WAITING', level: 'BLOCKER', at: null, title: bd }); }
        else if (c.stopped && runAudit) items.push({ id: `AUDIT_STOPPED:${bd}`, kind: 'AUDIT_STOPPED', level: 'BLOCKER', at: null, title: bd });
        else if (c.daysBehind > 0 && !c.running) items.push({ id: `AUDIT_MISSED:${bd}`, kind: 'AUDIT_MISSED', level: 'BLOCKER', at: null, count: c.daysBehind, title: bd });
        else if (c.due && runAudit) items.push({ id: `AUDIT_DUE:${bd}`, kind: 'AUDIT_DUE', level: 'ACTION', at: null, title: bd });
      }
      if (incomeAudit) {                                                                           // D4 slice 5: yesterday's close is waiting for its income audit
        const day = await incomeAuditWaiting(trx, propertyId, this.clock.now());
        if (day) items.push({ id: `INCOME_AUDIT_DUE:${day}`, kind: 'INCOME_AUDIT_DUE', level: 'ACTION', at: null, title: day });
      }
      if (sell) {                                                                                  // D10: the salesperson's own follow-ups, due by the branch's calendar
        const tz = (await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirst())?.timezone ?? 'Asia/Karachi';
        const n = await followUpsDue(trx, userId, dayIn(this.clock.now(), tz));
        if (n) items.push({ id: `SALES_FOLLOW_UPS:${userId}`, kind: 'SALES_FOLLOW_UPS', level: 'ACTION', at: null, count: n });
        const r = await renewalsDue(trx, userId, dayIn(this.clock.now(), tz));       // D10 slice 2: contracts whose renewal notice has started
        if (r) items.push({ id: `CONTRACTS_TO_RENEW:${userId}`, kind: 'CONTRACTS_TO_RENEW', level: 'ACTION', at: null, count: r });
      }
      if (seeRes) {
        const today = await this.today(propertyId);
        for (const a of today.arrivals.filter((x) => x.status === 'CONFIRMED')) {
          for (const b of a.blockers.filter((x) => x.level !== 'INFO' && x.code !== 'AT_RISK')) items.push({ id: `${b.code}:${a.lineId}`, kind: b.code, level: b.level, at: null, reservationId: a.reservationId, lineId: a.lineId, roomNumber: a.room?.number, guest: a.guest.name });
          if (a.blockers.some((x) => x.code === 'AT_RISK')) items.push({ id: `AT_RISK:${a.lineId}`, kind: 'AT_RISK', level: 'ACTION', at: null, reservationId: a.reservationId, guest: a.guest.name });
        }
        for (const d of today.departures.filter((x) => x.status === 'CHECKED_IN')) {
          for (const b of d.blockers.filter((x) => x.level === 'ACTION')) if (b.code === 'OVERDUE_DEPARTURE' || seeFolio) items.push({ id: `${b.code}:${d.lineId}`, kind: b.code, level: b.level, at: null, reservationId: d.reservationId, lineId: d.lineId, roomNumber: d.room ?? undefined, guest: d.guest.name, amount: b.amount });
        }
        const answered = await sql<{ id: string; number: string; customer_name: string; status: string; responded_at: Date }>`SELECT id, number, customer_name, status, responded_at FROM quotation WHERE tenant_id = ${t} AND property_id = ${propertyId}
          AND status IN ('ACCEPTED','DECLINED') AND responded_at IS NOT NULL AND desk_seen_at IS NULL ORDER BY responded_at`.execute(trx);
        for (const x of answered.rows) items.push({ id: `QUOTATION_${x.status}:${x.id}`, kind: `QUOTATION_${x.status}`, level: x.status === 'ACCEPTED' ? 'ACTION' : 'INFO', at: x.responded_at.toISOString(), guest: x.customer_name, title: x.number });
        // a booking a guest made on the booking page, until someone at the desk has looked at it (docs/booking-page.md, step 6); once the stay has begun or ended, it leaves
        const web = await sql<{ id: string; reservation_id: string; confirmation_no: string; guest: string | null; status: string; at: Date }>`
          SELECT h.id, h.reservation_id, r.confirmation_no, g.full_name AS guest, r.status, h.ended_at AS at FROM booking_hold h
          JOIN reservation r ON r.tenant_id = h.tenant_id AND r.id = h.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE h.tenant_id = ${t} AND h.property_id = ${propertyId} AND h.status = 'CONVERTED' AND h.desk_seen_at IS NULL AND r.status IN ('OPTION','CONFIRMED') ORDER BY h.ended_at, r.confirmation_no LIMIT 50`.execute(trx);
        for (const w of web.rows) items.push({ id: `WEB_BOOKING:${w.id}`, kind: w.status === 'OPTION' ? 'WEB_BOOKING_TRANSFER' : 'WEB_BOOKING', level: 'ACTION', at: new Date(w.at).toISOString(), reservationId: w.reservation_id, guest: w.guest ?? undefined, title: w.confirmation_no });
        const reqs = await sql<{ id: string; kind: string; created_at: Date; reservation_id: string; guest: string | null }>`
          SELECT q.id, q.kind, q.created_at, q.reservation_id, g.full_name AS guest FROM guest_request q JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id
          LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id WHERE q.tenant_id = ${t} AND q.property_id = ${propertyId} AND q.status = 'NEW' AND ${requestNeeded(bd)} ORDER BY q.created_at LIMIT 30`.execute(trx);
        for (const q of reqs.rows) items.push({ id: `GUEST_REQUEST:${q.id}`, kind: `GUEST_REQUEST_${q.kind}`, level: 'ACTION', at: q.created_at.toISOString(), reservationId: q.reservation_id, guest: q.guest ?? undefined });
        const over = await oversoldWaiting(trx, propertyId);          // more bookings than rooms (05.09): tonight's cannot wait
        if (over.nights) items.push({ id: 'OVERSOLD', kind: 'OVERSOLD', level: over.first! <= addDays(bd, 1) ? 'BLOCKER' : 'ACTION', at: null, count: over.nights, title: over.first! });
        if (today.summary.noShowCandidates > 0) items.push({ id: 'NO_SHOWS', kind: 'NO_SHOW_CANDIDATES', level: 'ACTION', at: null, count: today.summary.noShowCandidates });
      }
      if (verify) {
        const rows = await sql<{ id: string; amount: string; method: string; created_at: Date; reservation_id: string | null; guest: string | null }>`
          SELECT p.id, p.amount_minor::text AS amount, p.method, p.created_at, f.reservation_id, g.full_name AS guest FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
          LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE p.tenant_id = ${t} AND p.property_id = ${propertyId} AND p.status = 'PENDING_VERIFICATION' ORDER BY p.created_at`.execute(trx);
        for (const r of rows.rows) items.push({ id: `PAYMENT_TO_VERIFY:${r.id}`, kind: 'PAYMENT_TO_VERIFY', level: 'ACTION', at: r.created_at.toISOString(), reservationId: r.reservation_id ?? undefined, guest: r.guest ?? undefined, amount: fmt(r.amount, cur) });
      }
      // money a guest paid online that could not go on the bill by itself (a wrong amount, paid twice, a cancelled booking): it waits for a person, and must not be missed
      if (verify) {
        const held = await sql<{ id: string; reservation_id: string; guest: string | null; amount: string; currency: string; at: string }>`
          SELECT q.id, q.reservation_id, g.full_name AS guest, q.review_detail->-1->>'amountMinor' AS amount, q.review_detail->-1->>'currency' AS currency, q.review_detail->-1->>'at' AS at FROM online_payment_request q
          JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE q.tenant_id = ${t} AND q.property_id = ${propertyId} AND q.review_reason IS NOT NULL AND q.reviewed_at IS NULL ORDER BY q.created_at`.execute(trx);
        for (const r of held.rows) items.push({ id: `ONLINE_PAYMENT_REVIEW:${r.id}`, kind: 'ONLINE_PAYMENT_REVIEW', level: 'ACTION', at: r.at, reservationId: r.reservation_id, guest: r.guest ?? undefined, amount: fmt(r.amount, r.currency) });
      }
      // a guest asked for their deposit by the branch's rule whom the server could not write to (no email address, or the email failed): somebody sends them the message on WhatsApp
      if (take) {
        const send = await sql<{ id: string; reservation_id: string; guest: string | null; amount: string; currency: string; at: Date; what: 'SEND' | 'REMIND' }>`
          SELECT q.id, q.reservation_id, g.full_name AS guest, q.amount_minor::text AS amount, q.currency, CASE q.waiting_for WHEN 'SEND' THEN q.created_at ELSE q.remind_at END AS at, q.waiting_for AS what FROM online_payment_request q
          JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
          WHERE q.tenant_id = ${t} AND q.property_id = ${propertyId} AND q.status = 'OPEN' AND q.waiting_for IS NOT NULL AND q.expires_at > ${new Date(this.clock.now())} AND r.status = 'CONFIRMED' AND r.deposit_required_minor > r.deposit_paid_minor
            AND NOT EXISTS (SELECT 1 FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND y.status = 'PENDING_VERIFICATION')
          ORDER BY q.expires_at LIMIT 50`.execute(trx);
        for (const r of send.rows) items.push({ id: `DEPOSIT_TO_${r.what}:${r.id}`, kind: `DEPOSIT_TO_${r.what}`, level: 'ACTION', at: new Date(r.at).toISOString(), reservationId: r.reservation_id, guest: r.guest ?? undefined, amount: fmt(r.amount, r.currency) });
      }
      // a payment finance refused (a wrong screenshot, money not seen): the person who recorded it, and those who verify payments, are told until nothing more is needed (or 14 days pass)
      const rej = await openRejections(trx, this.folios, propertyId, sql`p.verified_at >= (${bd}::date - 14)`);
      for (const r of rej) if (verify || r.created_by === userId) items.push({ id: `PAYMENT_REJECTED:${r.id}`, kind: 'PAYMENT_REJECTED', level: 'ACTION', at: r.verified_at.toISOString(), reservationId: r.reservation_id ?? undefined, guest: r.guest ?? undefined, amount: fmt(r.amount, r.currency), title: `${fmt(r.amount, r.currency).amount} ${r.currency}${r.note ? ` · ${r.note}` : ''}` });
      // season, date-price and restriction changes: those who may approve see what waits for them (not their own); the person who proposed one is told how it was decided for three days
      const rc = await sql<{ id: string; summary: string; status: string; created_by: string; at: Date; note: string | null }>`
        SELECT id, summary, status, created_by, coalesce(decided_at, created_at) AS at, decision_note AS note FROM rate_change
        WHERE tenant_id = ${t} AND property_id = ${propertyId} AND (status = 'PENDING' OR (status IN ('APPROVED','REJECTED','FAILED') AND decided_at >= now() - interval '3 days')) ORDER BY created_at DESC LIMIT 20`.execute(trx);
      for (const r of rc.rows) {
        if (r.status === 'PENDING') { if (rateApprove && r.created_by !== userId) items.push({ id: `RATE_TO_APPROVE:${r.id}`, kind: 'RATE_TO_APPROVE', level: 'ACTION', at: r.at.toISOString(), title: r.summary }); }
        else if (r.created_by === userId) items.push({ id: `RATE_DECIDED:${r.id}`, kind: r.status === 'APPROVED' ? 'RATE_APPROVED' : 'RATE_REJECTED', level: r.status === 'APPROVED' ? 'INFO' : 'ACTION', at: r.at.toISOString(), title: `${r.summary}${r.note ? ` · ${r.note}` : ''}` });
      }
      // rooms closing today or coming back into service today, for whoever runs housekeeping and whoever plans closures
      if (hkLead || blocks) {
        const cl = await sql<{ id: string; number: string; reason: string; start_date: string; end_date: string; created_at: Date }>`SELECT b.id, r.number, b.reason, b.start_date::text, b.end_date::text, b.created_at FROM room_block b JOIN room r ON r.id = b.room_id
          WHERE b.tenant_id = ${t} AND b.property_id = ${propertyId} AND b.cancelled_at IS NULL AND (b.start_date = ${bd}::date OR b.end_date = ${bd}::date) ORDER BY r.number LIMIT 40`.execute(trx);
        for (const b of cl.rows) {
          if (b.start_date === bd) items.push({ id: `ROOM_CLOSING:${b.id}`, kind: 'ROOM_CLOSING', level: 'INFO', at: b.created_at.toISOString(), roomNumber: b.number, title: `${b.reason.slice(0, 120)} (back in service ${b.end_date})` });
          if (b.end_date === bd) items.push({ id: `ROOM_REOPENING:${b.id}`, kind: 'ROOM_REOPENING', level: hkLead ? 'ACTION' : 'INFO', at: null, roomNumber: b.number, title: b.reason.slice(0, 120) });
        }
      }
      // a problem a guest reported on their booking link, until someone takes it on; an urgent one first
      if (seeCases) {
        const gp = await sql<{ id: string; category: string | null; severity: string; reported_at: Date; reservation_id: string; room: string | null; guest: string | null }>`
          SELECT c.id, c.category, c.severity, c.reported_at, c.reservation_id, rm.number AS room, c.reporter_name AS guest FROM case_record c LEFT JOIN room rm ON rm.id = c.room_id
          WHERE c.tenant_id = ${t} AND c.property_id = ${propertyId} AND c.channel = 'GUEST_LINK' AND c.status = 'OPEN' AND c.confidentiality = 'NORMAL' ORDER BY (c.severity = 'CRITICAL') DESC, c.reported_at LIMIT 20`.execute(trx);
        for (const c of gp.rows) items.push({ id: `GUEST_PROBLEM:${c.id}`, kind: c.severity === 'CRITICAL' ? 'GUEST_PROBLEM_URGENT' : 'GUEST_PROBLEM', level: c.severity === 'CRITICAL' ? 'BLOCKER' : 'ACTION', at: c.reported_at.toISOString(), roomNumber: c.room ?? undefined, guest: c.guest ?? undefined, title: c.category ?? '' });
      }
      // a repair raised from a complaint is finished: check with the guest and resolve the complaint (while nothing else is being repaired for it)
      if (manageCases) {
        const wd = await sql<{ id: string; ref: string; category: string | null; room: string | null; guest: string | null; done_at: Date }>`
          SELECT c.id, c.ref, c.category, rm.number AS room, coalesce(g.full_name, c.reporter_name) AS guest, max(w.done_at) AS done_at
          FROM case_record c JOIN work_order w ON w.tenant_id = c.tenant_id AND w.case_id = c.id AND w.status IN ('DONE','VERIFIED')
          LEFT JOIN room rm ON rm.id = c.room_id LEFT JOIN guest g ON g.id = c.guest_id
          WHERE c.tenant_id = ${t} AND c.property_id = ${propertyId} AND c.status IN ('OPEN','IN_PROGRESS') ${seeRestricted ? sql`` : sql`AND c.confidentiality = 'NORMAL'`}
            AND NOT EXISTS (SELECT 1 FROM work_order x WHERE x.tenant_id = c.tenant_id AND x.case_id = c.id AND x.status IN ('REQUESTED','OPEN','ASSIGNED','IN_PROGRESS','WAITING'))
          GROUP BY c.tenant_id, c.id, rm.number, g.full_name ORDER BY max(w.done_at) LIMIT 20`.execute(trx);
        for (const c of wd.rows) items.push({ id: `CASE_WORK_DONE:${c.id}`, kind: 'CASE_WORK_DONE', level: 'ACTION', at: c.done_at ? new Date(c.done_at).toISOString() : null, roomNumber: c.room ?? undefined, guest: c.guest ?? undefined, title: [c.ref, c.category].filter(Boolean).join(' · ') });
      }
      // room service a guest ordered on their own link, until the kitchen starts on it; someone who works in the kitchen and sees no bookings is told of the orders the desk took too
      if (kitchen) {
        const rs = await sql<{ id: string; number: string; room_number: string; guest_name: string; reservation_id: string; created_at: Date }>`SELECT id, number, room_number, guest_name, reservation_id, created_at FROM fnb_order
          WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'NEW' ${seeRes ? sql`AND source = 'GUEST'` : sql``} ORDER BY created_at LIMIT 20`.execute(trx);
        for (const o of rs.rows) items.push({ id: `ROOM_SERVICE_ORDER:${o.id}`, kind: 'ROOM_SERVICE_ORDER', level: 'ACTION', at: o.created_at.toISOString(), roomNumber: o.room_number, guest: o.guest_name, title: o.number });
      }
      // what a cook wants to sell that is not on the menu: nobody cooks it and it is on no bill until someone who sets the menu's prices has said yes or no
      if (kitchen && setPrices) {
        const fa = await sql<{ id: string; room_number: string; guest_name: string; created_at: Date; total: string; currency: string; what: string }>`
          SELECT o.id, o.room_number, o.guest_name, o.created_at, o.total_minor::text AS total, o.currency, (SELECT string_agg(l.quantity || ' × ' || l.name, ', ' ORDER BY l.name) FROM fnb_order_line l WHERE l.tenant_id = o.tenant_id AND l.order_id = o.id AND l.menu_item_id IS NULL) AS what
          FROM fnb_order o WHERE o.tenant_id = ${t} AND o.property_id = ${propertyId} AND o.status = 'TO_APPROVE' ORDER BY o.created_at LIMIT 20`.execute(trx);
        for (const o of fa.rows) items.push({ id: `FOOD_TO_APPROVE:${o.id}`, kind: 'FOOD_TO_APPROVE', level: 'ACTION', at: o.created_at.toISOString(), roomNumber: o.room_number, guest: o.guest_name, title: o.what.slice(0, 160), amount: fmt(o.total, o.currency) });
      }
      // guests who asked the voice agent to call them back, until someone has called
      if (takeBookings) {
        const cb = await sql<{ id: string; name: string; phone: string; topic: string; created_at: Date }>`SELECT id, name, phone, topic, created_at FROM callback_request WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'NEW' ORDER BY created_at LIMIT 20`.execute(trx);
        for (const r of cb.rows) items.push({ id: `CALLBACK_REQUEST:${r.id}`, kind: 'CALLBACK_REQUEST', level: 'ACTION', at: r.created_at.toISOString(), guest: r.name, title: `${r.name} · ${r.phone} · ${r.topic.slice(0, 120)}` });
      }
      if (compliance) {
        const n = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM compliance_task WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'OPEN'`.execute(trx)).rows[0]!.n;
        if (n > 0) items.push({ id: 'COMPLIANCE_TASKS', kind: 'COMPLIANCE_TASKS', level: 'ACTION', at: null, count: n });
        const r = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM charge_review WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'OPEN'`.execute(trx)).rows[0]!.n;
        if (r > 0) items.push({ id: 'CHARGE_REVIEWS', kind: 'CHARGE_REVIEWS', level: 'ACTION', at: null, count: r });
      }
      if (maint) {
        const rows = await sql<{ id: string; title: string; priority: number; room_no: string | null; created_at: Date; assigned_to: string | null }>`
          SELECT w.id, w.title, w.priority, rm.number AS room_no, w.created_at, w.assigned_to FROM work_order w LEFT JOIN room rm ON rm.id = w.room_id
          WHERE w.tenant_id = ${t} AND w.property_id = ${propertyId} AND w.status IN ('OPEN','ASSIGNED','IN_PROGRESS','WAITING') AND (w.priority <= 2 OR w.assigned_to = ${userId}) ORDER BY w.priority, w.created_at LIMIT 20`.execute(trx);
        for (const r of rows.rows) items.push({ id: `WORK_ORDER:${r.id}`, kind: r.assigned_to === userId ? 'WORK_ORDER_MINE' : 'WORK_ORDER_URGENT', level: r.priority === 1 ? 'BLOCKER' : 'ACTION', at: r.created_at.toISOString(), roomNumber: r.room_no ?? undefined, title: r.title });
      }
      // feedback: new or reopened reports wait for the people who look after them; a report that needs an answer or a check waits for whoever sent it
      const fb = await sql<{ id: string; seq: number; title: string; status: string; reporter_id: string; created_at: Date }>`SELECT id, seq, title, status, reporter_id, created_at FROM feedback_ticket WHERE tenant_id = ${t} AND (status IN ('NEW','REOPENED') OR (reporter_id = ${userId} AND status IN ('NEEDS_INFO','FIXED'))) ORDER BY created_at LIMIT 30`.execute(trx);
      const fbMgr = fb.rows.some((r) => r.status === 'NEW' || r.status === 'REOPENED') ? await this.authz.holdsAnywhere(userId, 'feedback.manage') : false;
      for (const r of fb.rows) {
        const no = `FB-${String(r.seq).padStart(4, '0')}`;
        if ((r.status === 'NEW' || r.status === 'REOPENED') && fbMgr) items.push({ id: `FEEDBACK_NEW:${r.id}`, kind: 'FEEDBACK_NEW', level: 'ACTION', at: r.created_at.toISOString(), title: `${no} ${r.title}` });
        else if (r.reporter_id === userId && r.status === 'NEEDS_INFO') items.push({ id: `FEEDBACK_NEEDS_INFO:${r.id}`, kind: 'FEEDBACK_NEEDS_INFO', level: 'ACTION', at: r.created_at.toISOString(), title: `${no} ${r.title}` });
        else if (r.reporter_id === userId && r.status === 'FIXED') items.push({ id: `FEEDBACK_FIXED:${r.id}`, kind: 'FEEDBACK_FIXED', level: 'INFO', at: r.created_at.toISOString(), title: `${no} ${r.title}` });
      }
      // leave: requests waiting at the branches this person approves leave for, entered by someone else. A name, the kind and the dates only.
      {
        const ap = await this.authz.allowedBranches(userId, 'leave.approve');
        const waiting = ap.all || ap.ids.length ? (await sql<{ id: string; seq: number; name: string; kind: string; f: string; t: string; property_id: string; branch: string; at: Date }>`
          SELECT r.id, r.seq, e.full_name AS name, k.name AS kind, r.from_date::text AS f, r.to_date::text AS t, r.property_id, p.name AS branch, r.requested_at AS at
          FROM leave_request r JOIN payroll_employee e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id JOIN leave_type k ON k.tenant_id = r.tenant_id AND k.id = r.leave_type_id JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id
          WHERE r.tenant_id = ${t} AND r.status = 'REQUESTED' AND r.requested_by <> ${userId}
            ${ap.all ? sql`` : sql`AND r.property_id IN (${sql.join(ap.ids.map((i) => sql`${i}::uuid`))})`} ORDER BY r.requested_at LIMIT 50`.execute(trx)).rows : [];     // the branch first, then the 50 oldest, so other branches' requests never crowd these out
        for (const r of waiting) if (ap.all || ap.ids.includes(r.property_id)) items.push({ id: `LEAVE_TO_APPROVE:${r.id}`, kind: 'LEAVE_TO_APPROVE', level: 'ACTION', at: r.at.toISOString(), title: `L-${String(r.seq).padStart(4, '0')} · ${r.name} · ${r.kind} · ${r.f}${r.t === r.f ? '' : ` to ${r.t}`} · ${r.branch}` });
      }
      // linen: laundry batches past the day they were due back, at the branches where this person keeps the linen
      {
        const lm = await this.authz.allowedBranches(userId, 'linen.manage');
        const late = lm.all || lm.ids.length ? (await sql<{ id: string; seq: number; laundry: string; due: string; out: number; property_id: string; branch: string; at: Date }>`
          SELECT x.id, x.seq, x.laundry, x.due_on::text AS due, (SELECT coalesce(sum(l.sent - l.returned), 0)::int FROM linen_batch_line l WHERE l.tenant_id = x.tenant_id AND l.batch_id = x.id) AS out, x.property_id, p.name AS branch, x.created_at AS at
          FROM linen_batch x JOIN property p ON p.tenant_id = x.tenant_id AND p.id = x.property_id
          WHERE x.tenant_id = ${t} AND x.status = 'OPEN' AND x.due_on < (now() AT TIME ZONE p.timezone)::date ORDER BY x.due_on LIMIT 50`.execute(trx)).rows : [];
        for (const r of late) if (lm.all || lm.ids.includes(r.property_id)) items.push({ id: `LINEN_BATCH_LATE:${r.id}`, kind: 'LINEN_BATCH_LATE', level: 'ACTION', at: r.at.toISOString(), title: `LB-${String(r.seq).padStart(4, '0')} · ${r.laundry} · ${r.out} out · due ${r.due} · ${r.branch}` });
      }
      // guest laundry (G2 slice 2): a bag that is late, or whose guest leaves today, for whoever hands the bags back. Until it is handed back it is on no bill.
      {
        const gm = await this.authz.allowedBranches(userId, 'laundry.manage');
        const bags = gm.all || gm.ids.length ? (await sql<{ id: string; seq: number; room: string; due: string; leaves: string; late: boolean; property_id: string; branch: string; at: Date }>`
          SELECT x.id, x.seq, x.due_on::text AS due, l.departure::text AS leaves, x.due_on < (now() AT TIME ZONE p.timezone)::date AS late, x.property_id, p.name AS branch, x.created_at AS at,
            coalesce((SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
              WHERE a.tenant_id = x.tenant_id AND a.assignment_ref = x.reservation_room_id AND a.status = 'IN_HOUSE' ORDER BY a.created_at DESC LIMIT 1), x.room_number) AS room
          FROM laundry_ticket x JOIN property p ON p.tenant_id = x.tenant_id AND p.id = x.property_id JOIN reservation_room l ON l.tenant_id = x.tenant_id AND l.id = x.reservation_room_id
          WHERE x.tenant_id = ${t} AND x.status = 'OPEN' AND (x.due_on < (now() AT TIME ZONE p.timezone)::date OR l.departure <= (now() AT TIME ZONE p.timezone)::date) ORDER BY x.due_on, x.seq LIMIT 50`.execute(trx)).rows : [];
        for (const r of bags) if (gm.all || gm.ids.includes(r.property_id)) {
          const no = `GL-${String(r.seq).padStart(4, '0')}`;
          items.push(r.late ? { id: `LAUNDRY_TICKET_LATE:${r.id}`, kind: 'LAUNDRY_TICKET_LATE', level: 'ACTION', at: r.at.toISOString(), title: `${no} · room ${r.room} · due ${r.due} · ${r.branch}` }
            : { id: `LAUNDRY_GUEST_LEAVING:${r.id}`, kind: 'LAUNDRY_GUEST_LEAVING', level: 'ACTION', at: r.at.toISOString(), title: `${no} · room ${r.room} · leaves ${r.leaves} · ${r.branch}` });
        }
      }
      // utilities (G3): meters whose reading is late, for whoever reads them (one item a branch); and a newest reading that used much more than the
      // meter's usual, for whoever keeps the meters and their costs. Both are worked out from the live readings, as the screen does.
      {
        const [rec, keep] = await Promise.all([this.authz.allowedBranches(userId, 'utility.record'), this.authz.allowedBranches(userId, 'utility.setup')]);
        const covers = (sc: typeof rec, b: string) => sc.all || sc.ids.includes(b);
        const meters = rec.all || rec.ids.length || keep.all || keep.ids.length ? (await sql<{ id: string; property_id: string; branch: string; name: string; mode: 'READING' | 'AMOUNT'; read_every: 'DAY' | 'WEEK' | 'MONTH'; jump_pct: number; active: boolean; made_on: string; today: string; at: Date }>`
          SELECT m.id, m.property_id, p.name AS branch, m.name, m.mode, m.read_every, m.jump_pct, m.active, to_char(m.created_at AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS made_on,
            to_char(now() AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS today, m.created_at AS at
          FROM utility_meter m JOIN property p ON p.tenant_id = m.tenant_id AND p.id = m.property_id WHERE m.tenant_id = ${t} AND m.active ORDER BY p.name, lower(m.name) LIMIT 400`.execute(trx)).rows : [];
        const reads = meters.length ? (await sql<{ id: string; meter_id: string; on: string; value: string; restart: boolean; at: Date }>`
          SELECT id, meter_id, read_on::text AS on, value::text, restart, created_at AS at FROM (SELECT r.*, row_number() OVER (PARTITION BY r.meter_id ORDER BY r.read_on DESC, r.created_at DESC, r.id DESC) AS k
            FROM utility_reading r WHERE r.tenant_id = ${t} AND r.voided_at IS NULL) x WHERE k <= 24 ORDER BY meter_id, read_on, created_at, id`.execute(trx)).rows : [];
        const late = new Map<string, { branch: string; names: string[]; at: Date }>();
        for (const m of meters) {
          const mine = reads.filter((r) => r.meter_id === m.id); const last = utilitySteps(m.mode, m.jump_pct, mine.map((r) => ({ id: r.id, on: r.on, value: Number(r.value), restart: r.restart, rateMinor: null, costMinor: null }))).steps.at(-1) ?? null;
          if (covers(rec, m.property_id) && dueState(m, last?.on ?? null, m.made_on, m.today).late) {
            const x = late.get(m.property_id) ?? { branch: m.branch, names: [], at: mine.at(-1)?.at ?? m.at }; x.names.push(m.name); late.set(m.property_id, x);
          }
          if (covers(keep, m.property_id) && last?.jump && daysBetween(last.on, m.today) <= JUMP_DAYS)
            items.push({ id: `UTILITY_JUMP:${last.id}`, kind: 'UTILITY_JUMP', level: 'INFO', at: (mine.at(-1)?.at ?? m.at).toISOString(), title: `${m.name} · +${last.over}% · ${last.on} · ${m.branch}` });
        }
        for (const [pid, x] of late) items.push({ id: `UTILITY_READING_DUE:${pid}`, kind: 'UTILITY_READING_DUE', level: 'ACTION', at: x.at.toISOString(), title: `${x.names.slice(0, 4).join(', ')}${x.names.length > 4 ? ` +${x.names.length - 4}` : ''} · ${x.branch}` });
      }
      // purchase orders (G4): orders waiting for someone who did not write them, orders that are late, and bills that do not agree with their order
      {
        const [ap, rc, fa] = await Promise.all([this.authz.allowedBranches(userId, 'purchase.approve'), this.authz.allowedBranches(userId, 'purchase.receive'), this.authz.allowedBranches(userId, 'finance.approve')]);
        const any = (sc: typeof ap) => sc.all || sc.ids.length > 0; const covers = (sc: typeof ap, b: string) => sc.all || sc.ids.includes(b);
        const orders = any(ap) || any(rc) ? (await sql<{ id: string; seq: number; status: string; supplier: string; property_id: string; branch: string; expected: string | null; mine: boolean; at: Date }>`
          SELECT o.id, o.seq, o.status, s.name AS supplier, o.property_id, p.name AS branch, o.expected_on::text AS expected, o.raised_by = ${userId} AS mine, o.raised_at AS at
          FROM purchase_order o JOIN supplier s ON s.tenant_id = o.tenant_id AND s.id = o.supplier_id JOIN property p ON p.tenant_id = o.tenant_id AND p.id = o.property_id
          WHERE o.tenant_id = ${t} AND (o.status = 'PENDING' OR (o.status = 'SENT' AND o.expected_on < (now() AT TIME ZONE p.timezone)::date)) ORDER BY o.seq LIMIT 100`.execute(trx)).rows : [];
        for (const o of orders) {
          const what = `${purchaseNo(o.seq)} · ${o.supplier}`;
          if (o.status === 'PENDING') { if (!o.mine && covers(ap, o.property_id)) items.push({ id: `PURCHASE_TO_APPROVE:${o.id}`, kind: 'PURCHASE_TO_APPROVE', level: 'ACTION', at: o.at.toISOString(), title: `${what} · ${o.branch}` }); }
          else if (covers(rc, o.property_id)) items.push({ id: `PURCHASE_LATE:${o.id}`, kind: 'PURCHASE_LATE', level: 'ACTION', at: o.at.toISOString(), title: `${what} · ${o.expected} · ${o.branch}` });
        }
        if (any(fa)) for (const b of (await orderBills(trx, { open: true })).values()) if (b.state === 'DIFFERENT' && covers(fa, b.propertyId)) {
          const x = (await sql<{ no: string; supplier: string; branch: string; at: Date; mine: boolean }>`SELECT s.bill_no AS no, u.name AS supplier, p.name AS branch, s.created_at AS at, s.created_by = ${userId} AS mine FROM supplier_bill s JOIN supplier u ON u.tenant_id = s.tenant_id AND u.id = s.supplier_id JOIN property p ON p.tenant_id = s.tenant_id AND p.id = s.property_id WHERE s.id = ${b.billId}`.execute(trx)).rows[0];
          if (x && !x.mine) items.push({ id: `PURCHASE_BILL_DIFFERS:${b.orderId}:${b.billId}`, kind: 'PURCHASE_BILL_DIFFERS', level: 'ACTION', at: x.at.toISOString(), title: `${x.no} · ${b.orderNo} · ${x.supplier} · ${x.branch}` });
        }
      }
      // payroll: pay runs waiting for someone who had no hand in them, and the ones sent back to whoever prepared them. No amounts here.
      {
        const [ap, pre] = await Promise.all([this.authz.allowedBranches(userId, 'payroll.approve'), this.authz.allowedBranches(userId, 'payroll.prepare')]);
        const covers = (sc: typeof ap, b: string | null) => sc.all || (b !== null && sc.ids.includes(b));
        const runs = ap.all || ap.ids.length || pre.all || pre.ids.length ? (await sql<{ id: string; seq: number; month: string; title: string | null; status: string; property_id: string | null; branch: string | null; mine: boolean; prepared: boolean; at: Date; note: string | null }>`
          SELECT r.id, r.seq, to_char(r.month, 'YYYY-MM') AS month, r.title, r.status, r.property_id, p.name AS branch, coalesce(r.decided_at, r.submitted_at, r.created_at) AS at, r.decision_note AS note, r.created_by = ${userId} AS prepared,
            (r.created_by = ${userId} OR coalesce(r.submitted_by = ${userId}, false) OR EXISTS (SELECT 1 FROM payroll_line l WHERE l.tenant_id = r.tenant_id AND l.run_id = r.id AND l.updated_by = ${userId})) AS mine
          FROM payroll_run r LEFT JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id WHERE r.tenant_id = ${t} AND (r.status = 'SUBMITTED' OR (r.status = 'DRAFT' AND r.decision_note IS NOT NULL)) ORDER BY r.seq`.execute(trx)).rows : [];
        for (const r of runs) {
          const what = `PR-${String(r.seq).padStart(4, '0')} · ${r.title ? `${r.title}, ` : ''}${r.month}${r.branch ? ` · ${r.branch}` : ''}`;
          if (r.status === 'SUBMITTED' && !r.mine && covers(ap, r.property_id)) items.push({ id: `PAYROLL_TO_APPROVE:${r.id}`, kind: 'PAYROLL_TO_APPROVE', level: 'ACTION', at: r.at.toISOString(), title: what });
          else if (r.status === 'DRAFT' && r.prepared && covers(pre, r.property_id)) items.push({ id: `PAYROLL_RETURNED:${r.id}`, kind: 'PAYROLL_RETURNED', level: 'ACTION', at: r.at.toISOString(), title: `${what}: ${(r.note ?? '').slice(0, 160)}` });
        }
      }
      // incentives: a month's statement waiting for someone who did not send it, and the last one sent back to whoever did, until a new one is sent
      {
        const [ap, pre] = await Promise.all([this.authz.allowedBranches(userId, 'payroll.approve'), this.authz.allowedBranches(userId, 'payroll.prepare')]); const covers = (sc: typeof ap, b: string) => sc.all || sc.ids.includes(b);
        const rows = ap.all || ap.ids.length || pre.all || pre.ids.length ? (await sql<{ id: string; month: string; status: string; property_id: string; branch: string; mine: boolean; at: Date; note: string | null }>`
          SELECT DISTINCT ON (s.property_id, s.month) s.id, to_char(s.month, 'YYYY-MM') AS month, s.status, s.property_id, p.name AS branch, s.submitted_by = ${userId} AS mine, coalesce(s.decided_at, s.submitted_at) AS at, s.note
          FROM incentive_statement s JOIN property p ON p.tenant_id = s.tenant_id AND p.id = s.property_id WHERE s.tenant_id = ${t} AND (s.status = 'SUBMITTED' OR s.submitted_at > now() - interval '90 days') ORDER BY s.property_id, s.month, s.status IN ('SUBMITTED','APPROVED') DESC, s.submitted_at DESC`.execute(trx)).rows : [];
        for (const r of rows) {
          const id = `${r.month}:${r.property_id}`; const what = `${r.month} · ${r.branch}`;
          if (r.status === 'SUBMITTED' && !r.mine && covers(ap, r.property_id)) items.push({ id: `INCENTIVE_TO_APPROVE:${id}:${r.id}`, kind: 'INCENTIVE_TO_APPROVE', level: 'ACTION', at: r.at.toISOString(), title: what });
          else if (r.status === 'RETURNED' && r.mine && covers(pre, r.property_id)) items.push({ id: `INCENTIVE_RETURNED:${id}:${r.id}`, kind: 'INCENTIVE_RETURNED', level: 'ACTION', at: r.at.toISOString(), title: `${what}: ${(r.note ?? '').slice(0, 160)}` });
        }
      }
      // petty cash: the summaries waiting for approval (from every branch the approver covers), and at this branch what its keeper and finance must do next
      {
        const claims = await sql<{ id: string; seq: number; property_id: string; branch: string; submitted_at: Date; submitted_by: string; spent: string; currency: string }>`
          SELECT c.id, c.seq, c.property_id, p.name AS branch, c.submitted_at, c.submitted_by, c.spent_minor::text AS spent, f.currency FROM petty_claim c JOIN property p ON p.tenant_id = c.tenant_id AND p.id = c.property_id
            JOIN petty_fund f ON f.tenant_id = c.tenant_id AND f.id = c.fund_id WHERE c.tenant_id = ${t} AND c.status = 'SUBMITTED' ORDER BY c.submitted_at`.execute(trx);
        for (const c of claims.rows) if (c.submitted_by !== userId && (await this.can(userId, 'pettycash.approve', c.property_id)))
          items.push({ id: `PETTY_TO_APPROVE:${c.id}`, kind: 'PETTY_TO_APPROVE', level: 'ACTION', at: c.submitted_at.toISOString(), title: `PCS-${String(c.seq).padStart(4, '0')} · ${c.branch}`, amount: fmt(c.spent, c.currency) });
        const [keep, pay] = await Promise.all([this.can(userId, 'pettycash.keep', propertyId), this.can(userId, 'books.record', propertyId)]);
        const f = keep || pay ? await trx.selectFrom('petty_fund').selectAll().where('property_id', '=', propertyId).executeTakeFirst() : undefined;
        if (f && keep) {
          const last = await trx.selectFrom('petty_claim').select(['id', 'seq', 'status', 'decided_at', 'decision_note']).where('fund_id', '=', f.id).orderBy('seq', 'desc').executeTakeFirst();
          const no = last ? `PCS-${String(last.seq).padStart(4, '0')}` : '';
          if (last?.status === 'RETURNED') items.push({ id: `PETTY_RETURNED:${last.id}`, kind: 'PETTY_RETURNED', level: 'ACTION', at: last.decided_at!.toISOString(), title: `${no}: ${(last.decision_note ?? '').slice(0, 160)}` });
          if (last?.status === 'APPROVED' && !(await trx.selectFrom('petty_issue').select('id').where('claim_id', '=', last.id).executeTakeFirst()))
            items.push({ id: `PETTY_APPROVED:${last.id}`, kind: 'PETTY_APPROVED', level: 'ACTION', at: last.decided_at!.toISOString(), title: no });
          if (last?.status !== 'SUBMITTED') {
            const r = (await sql<{ spent: string; open: number }>`SELECT coalesce(sum(CASE WHEN kind = 'EXPENSE' THEN amount_minor WHEN kind = 'RECEIPT' THEN -amount_minor ELSE 0 END), 0)::text AS spent, count(*) FILTER (WHERE kind <> 'TRANSFER')::int AS open
              FROM book_entry WHERE tenant_id = ${t} AND book = 'PETTY' AND property_id = ${propertyId} AND petty_claim_id IS NULL AND voided_at IS NULL AND entry_date >= ${f.opening_date}`.execute(trx)).rows[0]!;
            const used = Number((BigInt(r.spent) * 1000n) / BigInt(f.issue_minor)) / 10;
            if (r.open > 0 && used >= f.refill_pct && last?.status !== 'RETURNED') items.push({ id: `PETTY_DUE:${f.id}`, kind: 'PETTY_DUE', level: 'ACTION', at: null, count: Math.floor(used), amount: fmt(r.spent, f.currency) });
          }
        }
        if (f && pay) {
          const reqs = await trx.selectFrom('petty_issue').select(['id', 'amount_minor', 'requested_at']).where('fund_id', '=', f.id).where('status', '=', 'REQUESTED').where((w) => w.or([w('requested_by', 'is', null), w('requested_by', '!=', userId)])).execute();
          for (const r of reqs) items.push({ id: `PETTY_TO_ISSUE:${r.id}`, kind: 'PETTY_TO_ISSUE', level: 'ACTION', at: r.requested_at?.toISOString() ?? null, amount: fmt(r.amount_minor, f.currency) });
        }
      }
      // refunds and voids: what waits for approval (every branch the approver covers), the bank refunds finance must send, the approved cash the desk here must pay out, and a request of yours that was turned down
      {
        const reqs = await sql<{ id: string; seq: number; status: string; method: string | null; property_id: string; branch: string; amount: string; currency: string; requested_by: string; requested_at: Date; decided_at: Date | null; decision_note: string | null; reservation_id: string | null; guest: string | null }>`
          SELECT q.id, q.seq, q.status, q.method, q.property_id, p.name AS branch, q.amount_minor::text AS amount, q.currency, q.requested_by, q.requested_at, q.decided_at, q.decision_note, f.reservation_id, coalesce(g.full_name, fg.full_name) AS guest
          FROM refund_request q JOIN property p ON p.tenant_id = q.tenant_id AND p.id = q.property_id JOIN folio f ON f.tenant_id = q.tenant_id AND f.id = q.folio_id
            LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id
          WHERE q.tenant_id = ${t} AND (q.status IN ('REQUESTED','APPROVED') OR (q.status = 'REJECTED' AND q.requested_by = ${userId} AND q.decided_at > ${new Date(this.clock.now() - 3 * 86_400_000)}))
          ORDER BY q.requested_at LIMIT 200`.execute(trx);
        const approver = new Map<string, boolean>();
        const approves = async (pid: string) => { if (!approver.has(pid)) approver.set(pid, await this.can(userId, 'refund.approve', pid)); return approver.get(pid)!; };
        const paysHere = reqs.rows.some((q) => q.status === 'APPROVED' && q.method === 'CASH' && q.property_id === propertyId) && (await this.can(userId, 'refund.request', propertyId));
        for (const q of reqs.rows) {
          const no = `RFR-${String(q.seq).padStart(4, '0')}`; const amount = fmt(q.amount, q.currency);
          if (q.status === 'REQUESTED' && q.requested_by !== userId && (await approves(q.property_id))) items.push({ id: `REFUND_TO_APPROVE:${q.id}`, kind: 'REFUND_TO_APPROVE', level: 'ACTION', at: q.requested_at.toISOString(), title: `${no} · ${q.guest ?? ''} · ${q.branch}`, amount });
          else if (q.status === 'APPROVED' && q.method !== null && q.method !== 'CASH' && (await approves(q.property_id))) items.push({ id: `REFUND_TO_SEND:${q.id}`, kind: 'REFUND_TO_SEND', level: 'ACTION', at: q.decided_at?.toISOString() ?? null, title: `${no} · ${q.guest ?? ''} · ${q.branch}`, amount });
          else if (q.status === 'APPROVED' && q.method === 'CASH' && q.property_id === propertyId && paysHere) items.push({ id: `REFUND_TO_PAY:${q.id}`, kind: 'REFUND_TO_PAY', level: 'ACTION', at: q.decided_at?.toISOString() ?? null, reservationId: q.reservation_id ?? undefined, guest: q.guest ?? undefined, title: no, amount });
          else if (q.status === 'REJECTED' && q.requested_by === userId) items.push({ id: `REFUND_TURNED_DOWN:${q.id}`, kind: 'REFUND_TURNED_DOWN', level: 'INFO', at: q.decided_at?.toISOString() ?? null, reservationId: q.reservation_id ?? undefined, guest: q.guest ?? undefined, title: `${no}: ${(q.decision_note ?? '').slice(0, 160)}`, amount });
        }
      }
      // wrong lines on a bill: what the desks asked to have corrected, for whoever approves refunds there; and a request of yours that was turned down
      {
        const sc = await this.authz.allowedBranches(userId, 'refund.approve');
        const mayDecide = sc.all ? sql`true` : sc.ids.length ? sql`q.property_id IN (${sql.join(sc.ids.map((i) => sql`${i}::uuid`))})` : sql`false`;
        const fixes = await loadBillCorrections(trx, sql`AND ((q.status = 'REQUESTED' AND q.requested_by <> ${userId} AND ${mayDecide}) OR (q.status = 'REJECTED' AND q.requested_by = ${userId} AND q.decided_at > ${new Date(this.clock.now() - 3 * 86_400_000)}))`, userId, 100);
        for (const q of fixes) {
          const guest = q.guest ?? undefined; const reservationId = q.reservationId ?? undefined;
          if (q.status === 'REQUESTED') items.push({ id: `BILL_FIX_TO_APPROVE:${q.id}`, kind: 'BILL_FIX_TO_APPROVE', level: 'ACTION', at: q.requestedAt, title: `${q.line.description} · ${q.guest ?? ''} · ${q.branch.name}`, amount: q.line.amount });
          else items.push({ id: `BILL_FIX_TURNED_DOWN:${q.id}`, kind: 'BILL_FIX_TURNED_DOWN', level: 'INFO', at: q.decidedAt, reservationId, guest, title: `${q.line.description}: ${(q.decisionNote ?? '').slice(0, 160)}`, amount: q.line.amount });
        }
      }
      items.sort((a, b) => RANK[a.level] - RANK[b.level]);
      return { businessDate: bd, summary: { blockers: items.filter((i) => i.level === 'BLOCKER').length, actions: items.filter((i) => i.level === 'ACTION').length, total: items.length }, items };
    });
  }
}
