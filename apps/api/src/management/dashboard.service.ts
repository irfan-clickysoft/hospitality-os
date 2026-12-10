import { ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { Money } from '@hos/domain-types';
import { AuthorizationService } from '../authz/authorization.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

const fmt = (m: bigint | string | number, cur = 'PKR') => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });
const pct = (num: bigint | number, den: bigint | number) => (Number(den) > 0 ? Math.round((Number(num) * 10000) / Number(den)) / 100 : 0);
const div = (a: bigint, b: bigint) => (b > 0n ? (a + b / 2n) / b : 0n);

/** The periods "coming up" is shown for, each from the property's business date: [from, to) with `to` not included. */
export const WINDOWS = ['tomorrow', 'thisWeek', 'nextWeek', 'thisMonth', 'nextMonth'] as const;
/** Work counted from the audit trail, under the name of the person who did it. */
const DONE_ACTIONS: Array<[string, string]> = [
  ['frontdesk.check_in', 'checkIns'], ['frontdesk.check_out', 'checkOuts'], ['reservation.create', 'bookings'], ['reservation.cancel', 'cancellations'],
  ['frontdesk.room_move', 'roomMoves'], ['folio.charge', 'charges'], ['folio.discount', 'discounts'], ['reservation.stay_discount', 'discounts'], ['night_audit.complete', 'nightAudits'],
];
const DONE_KEYS = ['checkIns', 'checkOuts', 'bookings', 'cancellations', 'roomMoves', 'charges', 'discounts', 'nightAudits', 'payments', 'roomsCleaned', 'repairsDone', 'hotelEyeEntered'] as const;
const OPEN_KEYS = ['drawersLeftOpen', 'cleaningLeft', 'repairsOverdue', 'casesOverdue', 'hotelEyePending'] as const;

/** The owner's dashboard, read-only:
 *  - **done**: what happened in a chosen period. Sales made, walk-ins, cancellations, discounts and money received are live; occupancy, ADR,
 *    RevPAR and room revenue come from closed days (the night-audit snapshots), so today counts once its day is closed.
 *  - **coming**: what is on the books for tomorrow, this week, next week, this month and next month, and tomorrow's arrivals by name.
 *  - **team**: for each person, what they did in the period and what they have left open now. Shown only for properties where the caller
 *    may see the audit trail or manage staff, because it is built from who did what. */
@Injectable()
export class DashboardService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  private async may(userId: string, permission: string, propertyId: string) {
    return (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW';
  }

  async dashboard(userId: string, i: { from?: string; to?: string; propertyId?: string }) {
    const props = await this.tdb.tx((trx) => trx.selectFrom('property').select(['id', 'name', 'currency', 'business_date', 'timezone']).where('status', '<>', 'ARCHIVED').orderBy('name').execute());
    const allowed: typeof props = []; const teamIds: string[] = [];
    for (const p of props) {
      if (i.propertyId && p.id !== i.propertyId) continue;
      if (!(await this.may(userId, 'management.view', p.id))) continue;
      allowed.push(p);
      if ((await this.may(userId, 'audit.view', p.id)) || (await this.may(userId, 'user.manage', p.id))) teamIds.push(p.id);
    }
    if (!allowed.length) throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: 'This action needs the "management.view" permission' });
    const t = currentTenant().tenantId; const ids = allowed.map((p) => p.id); const cur = allowed[0]!.currency;
    const businessDate = allowed.map((p) => p.business_date).sort().reverse()[0]!;
    const to = i.to ?? businessDate; const from = i.from ?? to;

    return this.tdb.tx(async (trx) => {
      // ── done in the period ──
      const closed = (await sql<{ days: number; sold: number; avail: number; rev: string; fees: string; other: string; ns: number; cx: number }>`
        SELECT count(*)::int AS days, coalesce(sum(rooms_sold),0)::int AS sold, coalesce(sum(rooms_available),0)::int AS avail, coalesce(sum(room_revenue_minor),0)::text AS rev,
          coalesce(sum(fees_minor),0)::text AS fees, coalesce(sum(other_revenue_minor),0)::text AS other, coalesce(sum(no_shows),0)::int AS ns, coalesce(sum(cancellations),0)::int AS cx
        FROM daily_property_stats WHERE tenant_id = ${t} AND property_id = ANY(${ids}::uuid[]) AND business_date BETWEEN ${from}::date AND ${to}::date`.execute(trx)).rows[0]!;
      const made = (await sql<{ bookings: number; rooms: number; nights: number; value: string; walk_ins: number; walk_in_value: string }>`
        SELECT count(DISTINCT r.id)::int AS bookings, count(l.id)::int AS rooms, coalesce(sum(l.departure - l.arrival),0)::int AS nights, coalesce(sum(l.total_minor),0)::text AS value,
          count(DISTINCT r.id) FILTER (WHERE r.source = 'WALK_IN')::int AS walk_ins, coalesce(sum(l.total_minor) FILTER (WHERE r.source = 'WALK_IN'),0)::text AS walk_in_value
        FROM reservation r JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id JOIN reservation_room l ON l.tenant_id = r.tenant_id AND l.reservation_id = r.id
        WHERE r.tenant_id = ${t} AND r.property_id = ANY(${ids}::uuid[]) AND (r.created_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date`.execute(trx)).rows[0]!;
      const cancelled = (await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM audit_log a JOIN property p ON p.tenant_id = a.tenant_id AND p.id = a.property_id
        WHERE a.tenant_id = ${t} AND a.property_id = ANY(${ids}::uuid[]) AND a.action = 'reservation.cancel' AND (a.occurred_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date`.execute(trx)).rows[0]!;
      const discounts = (await sql<{ amt: string }>`
        SELECT coalesce(-sum(amount_minor),0)::text AS amt FROM folio_posting WHERE tenant_id = ${t} AND property_id = ANY(${ids}::uuid[]) AND business_date BETWEEN ${from}::date AND ${to}::date
          AND txn_code IN ('DISCOUNT','ROOM_DISCOUNT') AND posting_type IN ('DISCOUNT','REVERSAL')`.execute(trx)).rows[0]!;
      const money = (await sql<{ n: number; inn: string; refunds: string; pending: string }>`
        SELECT count(*) FILTER (WHERE kind IN ('PAYMENT','DEPOSIT'))::int AS n, coalesce(sum(amount_minor) FILTER (WHERE kind IN ('PAYMENT','DEPOSIT')),0)::text AS inn,
          coalesce(sum(abs(amount_minor)) FILTER (WHERE kind = 'REFUND'),0)::text AS refunds, coalesce(sum(amount_minor) FILTER (WHERE kind IN ('PAYMENT','DEPOSIT') AND status = 'PENDING_VERIFICATION'),0)::text AS pending
        FROM payment WHERE tenant_id = ${t} AND property_id = ANY(${ids}::uuid[]) AND business_date BETWEEN ${from}::date AND ${to}::date AND status IN ('CAPTURED','PENDING_VERIFICATION')`.execute(trx)).rows[0]!;
      const rev = BigInt(closed.rev);
      const done = {
        closedDays: closed.days,
        occupancyPct: pct(closed.sold, closed.avail), roomsSold: closed.sold, roomsAvailable: closed.avail,
        roomRevenue: fmt(rev, cur), totalRevenue: fmt(rev + BigInt(closed.fees) + BigInt(closed.other), cur), adr: fmt(div(rev, BigInt(closed.sold)), cur), revPar: fmt(div(rev, BigInt(closed.avail)), cur),
        noShows: closed.ns,
        bookingsMade: made.bookings, roomsBooked: made.rooms, roomNightsBooked: made.nights, bookedValue: fmt(made.value, cur),
        walkIns: made.walk_ins, walkInValue: fmt(made.walk_in_value, cur), cancellations: cancelled.n,
        discountsGiven: fmt(discounts.amt, cur),
        paymentsReceived: money.n, received: fmt(money.inn, cur), refunds: fmt(money.refunds, cur), awaitingVerification: fmt(money.pending, cur),
      };

      // ── coming up ──
      const win = await sql<{ key: string; f: string; t: string; nights: number; rev: string; arrivals: number; tentative: number; avail: number }>`
        WITH w AS (
          SELECT p.id AS pid, k.key, k.f, k.t FROM property p CROSS JOIN LATERAL (VALUES
            ('tomorrow', p.business_date + 1, p.business_date + 2),
            ('thisWeek', p.business_date, date_trunc('week', p.business_date)::date + 7),
            ('nextWeek', date_trunc('week', p.business_date)::date + 7, date_trunc('week', p.business_date)::date + 14),
            ('thisMonth', p.business_date, (date_trunc('month', p.business_date) + interval '1 month')::date),
            ('nextMonth', (date_trunc('month', p.business_date) + interval '1 month')::date, (date_trunc('month', p.business_date) + interval '2 months')::date)
          ) AS k(key, f, t) WHERE p.tenant_id = ${t} AND p.id = ANY(${ids}::uuid[]))
        SELECT w.key, w.f::text AS f, w.t::text AS t, s.nights, s.rev,
          (SELECT count(*) FROM reservation_room l WHERE l.tenant_id = ${t} AND l.property_id = w.pid AND l.arrival >= w.f AND l.arrival < w.t AND l.status IN ('CONFIRMED','CHECKED_IN'))::int AS arrivals,
          (SELECT count(*) FROM reservation_room l WHERE l.tenant_id = ${t} AND l.property_id = w.pid AND l.arrival >= w.f AND l.arrival < w.t AND l.status = 'OPTION')::int AS tentative,
          ((SELECT count(*) FROM room r WHERE r.tenant_id = ${t} AND r.property_id = w.pid AND r.status = 'ACTIVE') * (w.t - w.f)
            - (SELECT coalesce(sum(least(b.end_date, w.t) - greatest(b.start_date, w.f)),0) FROM room_block b
               WHERE b.tenant_id = ${t} AND b.property_id = w.pid AND b.cancelled_at IS NULL AND b.start_date < w.t AND b.end_date > w.f))::int AS avail
        FROM w CROSS JOIN LATERAL (
          SELECT count(*)::int AS nights, coalesce(sum(n.total_minor),0)::text AS rev FROM stay_night n JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id
          WHERE n.tenant_id = ${t} AND n.property_id = w.pid AND n.business_date >= w.f AND n.business_date < w.t AND l.status IN ('CONFIRMED','CHECKED_IN')) s`.execute(trx);
      const coming = WINDOWS.map((key) => {
        const rows = win.rows.filter((r) => r.key === key);
        const nights = rows.reduce((a, r) => a + r.nights, 0), avail = rows.reduce((a, r) => a + r.avail, 0), value = rows.reduce((a, r) => a + BigInt(r.rev), 0n);
        return { key, from: rows.map((r) => r.f).sort()[0] ?? null, to: rows.map((r) => r.t).sort().reverse()[0] ?? null,
          arrivals: rows.reduce((a, r) => a + r.arrivals, 0), tentative: rows.reduce((a, r) => a + r.tentative, 0), roomNights: nights, roomNightsAvailable: avail,
          occupancyPct: pct(nights, avail), revenue: fmt(value, cur), adr: fmt(div(value, BigInt(nights)), cur) };
      });
      const tomorrow = (await sql<{ property: string; reservation_id: string; conf: string; guest: string | null; room_type: string; nights: number; adults: number; children: number; status: string; source: string; at_risk: boolean; guarantee: string; value: string; room: string | null }>`
        SELECT p.name AS property, r.id AS reservation_id, r.confirmation_no AS conf, g.full_name AS guest, rt.name AS room_type, (l.departure - l.arrival)::int AS nights, l.adults, l.children, l.status,
          r.source, r.at_risk, r.guarantee_type AS guarantee, l.total_minor::text AS value, rm.number AS room
        FROM reservation_room l JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id
        JOIN room_type rt ON rt.tenant_id = l.tenant_id AND rt.id = l.room_type_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN room_assignment a ON a.tenant_id = l.tenant_id AND a.assignment_ref = l.id AND a.status = 'ASSIGNED' LEFT JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
        WHERE l.tenant_id = ${t} AND l.property_id = ANY(${ids}::uuid[]) AND l.arrival = p.business_date + 1 AND l.status IN ('CONFIRMED','OPTION')
        ORDER BY p.name, g.full_name LIMIT 200`.execute(trx)).rows.map((x) => ({ property: x.property, reservationId: x.reservation_id, confirmationNo: x.conf, guest: x.guest, roomType: x.room_type, room: x.room,
          nights: x.nights, adults: x.adults, children: x.children, tentative: x.status === 'OPTION', source: x.source, atRisk: x.at_risk, guarantee: x.guarantee, value: fmt(x.value, cur) }));

      // ── team ──
      let team: Array<Record<string, unknown>> | null = null;
      if (teamIds.length) {
        const people = (await sql<{ id: string; name: string; status: string; roles: string[] }>`
          SELECT u.id, u.full_name AS name, u.status, array_agg(DISTINCT r.name ORDER BY r.name) AS roles
          FROM staff_user u JOIN role_assignment ra ON ra.tenant_id = u.tenant_id AND ra.user_id = u.id JOIN role r ON r.tenant_id = ra.tenant_id AND r.id = ra.role_id
          WHERE u.tenant_id = ${t} AND u.status IN ('ACTIVE','INVITED') AND ra.valid_from <= now() AND (ra.valid_to IS NULL OR ra.valid_to > now())
            AND (ra.scope_type = 'TENANT' OR (ra.scope_type = 'PROPERTY' AND ra.scope_id = ANY(${teamIds}::uuid[])))
          GROUP BY u.id, u.full_name, u.status ORDER BY u.full_name`.execute(trx)).rows;
        const acts = (await sql<{ uid: string; action: string; n: number }>`
          SELECT a.actor_id AS uid, a.action, count(*)::int AS n FROM audit_log a JOIN property p ON p.tenant_id = a.tenant_id AND p.id = a.property_id
          WHERE a.tenant_id = ${t} AND a.property_id = ANY(${teamIds}::uuid[]) AND a.actor_id IS NOT NULL AND a.action = ANY(${DONE_ACTIONS.map((x) => x[0])}::text[])
            AND (a.occurred_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date GROUP BY 1, 2`.execute(trx)).rows;
        const pays = (await sql<{ uid: string; n: number; amt: string }>`
          SELECT created_by AS uid, count(*)::int AS n, coalesce(sum(amount_minor),0)::text AS amt FROM payment WHERE tenant_id = ${t} AND property_id = ANY(${teamIds}::uuid[]) AND business_date BETWEEN ${from}::date AND ${to}::date
            AND kind IN ('PAYMENT','DEPOSIT') AND status IN ('CAPTURED','PENDING_VERIFICATION') GROUP BY 1`.execute(trx)).rows;
        const count = async (q: ReturnType<typeof sql<{ uid: string; n: number }>>) => new Map((await q.execute(trx)).rows.map((r) => [r.uid, r.n]));
        const cleaned = await count(sql<{ uid: string; n: number }>`SELECT h.assigned_to AS uid, count(*)::int AS n FROM housekeeping_task h JOIN property p ON p.tenant_id = h.tenant_id AND p.id = h.property_id
          WHERE h.tenant_id = ${t} AND h.property_id = ANY(${teamIds}::uuid[]) AND h.status = 'DONE' AND h.assigned_to IS NOT NULL AND (h.finished_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date GROUP BY 1`);
        const repaired = await count(sql<{ uid: string; n: number }>`SELECT w.done_by AS uid, count(*)::int AS n FROM work_order w JOIN property p ON p.tenant_id = w.tenant_id AND p.id = w.property_id
          WHERE w.tenant_id = ${t} AND w.property_id = ANY(${teamIds}::uuid[]) AND w.done_by IS NOT NULL AND (w.done_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date GROUP BY 1`);
        const entered = await count(sql<{ uid: string; n: number }>`SELECT s.he_entered_by AS uid, count(*)::int AS n FROM stay_guest s JOIN property p ON p.tenant_id = s.tenant_id AND p.id = s.property_id
          WHERE s.tenant_id = ${t} AND s.property_id = ANY(${teamIds}::uuid[]) AND s.he_entered_by IS NOT NULL AND (s.he_entered_at AT TIME ZONE p.timezone)::date BETWEEN ${from}::date AND ${to}::date GROUP BY 1`);
        // open now, whatever the period
        const drawers = (await sql<{ uid: string; n: number; since: string }>`SELECT c.user_id AS uid, count(*)::int AS n, min(c.opened_business_date)::text AS since FROM cashier_session c JOIN property p ON p.tenant_id = c.tenant_id AND p.id = c.property_id
          WHERE c.tenant_id = ${t} AND c.property_id = ANY(${teamIds}::uuid[]) AND c.status = 'OPEN' AND c.opened_business_date < p.business_date GROUP BY 1`.execute(trx)).rows;
        const cleaningLeft = await count(sql<{ uid: string; n: number }>`SELECT h.assigned_to AS uid, count(*)::int AS n FROM housekeeping_task h JOIN property p ON p.tenant_id = h.tenant_id AND p.id = h.property_id
          WHERE h.tenant_id = ${t} AND h.property_id = ANY(${teamIds}::uuid[]) AND h.business_date = p.business_date AND h.status IN ('PENDING','IN_PROGRESS') AND h.assigned_to IS NOT NULL GROUP BY 1`);
        const repairsOverdue = await count(sql<{ uid: string; n: number }>`SELECT w.assigned_to AS uid, count(*)::int AS n FROM work_order w JOIN property p ON p.tenant_id = w.tenant_id AND p.id = w.property_id
          WHERE w.tenant_id = ${t} AND w.property_id = ANY(${teamIds}::uuid[]) AND w.status IN ('OPEN','ASSIGNED','IN_PROGRESS','WAITING') AND w.due_date < p.business_date AND w.assigned_to IS NOT NULL GROUP BY 1`);
        const casesOverdue = await count(sql<{ uid: string; n: number }>`SELECT k.owner_id AS uid, count(*)::int AS n FROM case_record k
          WHERE k.tenant_id = ${t} AND k.property_id = ANY(${teamIds}::uuid[]) AND k.status IN ('OPEN','IN_PROGRESS') AND k.sla_due_at < now() AND k.owner_id IS NOT NULL GROUP BY 1`);
        const hePending = await count(sql<{ uid: string; n: number }>`SELECT a.actor_id AS uid, count(DISTINCT s.id)::int AS n FROM audit_log a
          JOIN reservation_room l ON l.tenant_id = a.tenant_id AND l.reservation_id::text = a.resource_id JOIN property p ON p.tenant_id = l.tenant_id AND p.id = l.property_id
          JOIN stay_guest s ON s.tenant_id = l.tenant_id AND s.reservation_room_id = l.id
          WHERE a.tenant_id = ${t} AND a.action = 'frontdesk.check_in' AND a.property_id = ANY(${teamIds}::uuid[]) AND a.actor_id IS NOT NULL
            AND l.status IN ('CHECKED_IN','CHECKED_OUT') AND l.departure >= p.business_date - 3 AND s.voided_at IS NULL AND s.he_entered_at IS NULL GROUP BY 1`);
        team = people.map((u) => {
          const d: Record<string, number> = Object.fromEntries(DONE_KEYS.map((k) => [k, 0]));
          for (const a of acts.filter((x) => x.uid === u.id)) { const k = DONE_ACTIONS.find((x) => x[0] === a.action)![1]; d[k] = (d[k] ?? 0) + a.n; }
          const pay = pays.find((x) => x.uid === u.id);
          d.payments = pay?.n ?? 0; d.roomsCleaned = cleaned.get(u.id) ?? 0; d.repairsDone = repaired.get(u.id) ?? 0; d.hotelEyeEntered = entered.get(u.id) ?? 0;
          const dr = drawers.find((x) => x.uid === u.id);
          const open: Record<string, number> = { drawersLeftOpen: dr?.n ?? 0, cleaningLeft: cleaningLeft.get(u.id) ?? 0, repairsOverdue: repairsOverdue.get(u.id) ?? 0, casesOverdue: casesOverdue.get(u.id) ?? 0, hotelEyePending: hePending.get(u.id) ?? 0 };
          return { id: u.id, name: u.name, invited: u.status === 'INVITED', roles: u.roles, done: d, received: fmt(pay?.amt ?? '0', cur), open, drawerOpenSince: dr?.since ?? null,
            activity: DONE_KEYS.reduce((a, k) => a + (d[k] ?? 0), 0), openItems: OPEN_KEYS.reduce((a, k) => a + (open[k] ?? 0), 0) };
        }).sort((a, b) => (b.openItems - a.openItems) || (b.activity - a.activity) || a.name.localeCompare(b.name));
      }

      return {
        from, to, businessDate, currency: cur, properties: allowed.map((p) => ({ id: p.id, name: p.name, businessDate: p.business_date })),
        done, coming, tomorrow, team, teamProperties: teamIds,
      };
    });
  }
}
