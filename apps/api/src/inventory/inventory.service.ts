import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type RawBuilder, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, assertBusinessDate, nightsOf } from '@hos/domain-types';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';

export const HORIZON_DAYS = 730;

export class AvailabilityError extends HttpException {
  constructor(readonly soldOutDates: string[]) {
    super({ code: 'AVAILABILITY_CHANGED', message: `No availability for: ${soldOutDates.join(', ')}`, soldOutDates }, 409);
  }
}
export class HorizonError extends HttpException {
  constructor(readonly missingDates: string[]) {
    super({ code: 'DATES_OUTSIDE_INVENTORY', message: `Inventory is not open for: ${missingDates.slice(0, 5).join(', ')}${missingDates.length > 5 ? '…' : ''}` }, 422);
  }
}
export class OversellError extends HttpException {
  constructor(readonly dates: string[], readonly reason: 'BLOCK' | 'CAPACITY') {
    super({ code: reason === 'BLOCK' ? 'BLOCK_CAUSES_OVERSELL' : 'CAPACITY_BELOW_RESERVED',
      message: `This change would leave more rooms sold than exist on: ${dates.slice(0, 5).join(', ')}${dates.length > 5 ? '…' : ''}. Move or cancel reservations first${reason === 'BLOCK' ? ', or acknowledge the oversell with approval' : ''}.`, dates }, 409);
  }
}

export interface NightAvailability {
  date: string; physical: number; outOfOrder: number; outOfService: number; blocked: number; reserved: number; held: number;
  overbookLimit: number; sellable: number; available: number;
}
export interface InvariantIssue { kind: 'PHYSICAL_MISMATCH' | 'BLOCK_MISMATCH' | 'GAP' | 'OVERSOLD' | 'RESERVED_MISMATCH' | 'HELD_MISMATCH' | 'ORPHAN_ASSIGNMENT'; roomTypeId: string; date?: string; detail: string }

const AVAIL_EXPR = sql`(physical - out_of_order - out_of_service - blocked - reserved - held + overbook_limit)`;
type Trx = Transaction<DB>;

/** What a change to the counters was for: kept with every movement. */
export interface InventoryRef { type: 'reservation' | 'group' | 'room_block' | 'booking_hold' | 'session_hold'; id: string }
type Cause = 'RESERVE' | 'RELEASE' | 'HOLD' | 'RELEASE_HOLD' | 'BLOCK' | 'UNBLOCK' | 'OOO' | 'OOS' | 'PHYSICAL' | 'OVERBOOK';
type Counter = 'physical' | 'out_of_order' | 'out_of_service' | 'blocked' | 'reserved' | 'held' | 'overbook_limit';
const DELTA: Record<Counter, string> = { physical: 'delta_physical', out_of_order: 'delta_ooo', out_of_service: 'delta_oos', blocked: 'delta_blocked', reserved: 'delta_reserved', held: 'delta_held', overbook_limit: 'delta_overbook' };
interface Range { propertyId: string; roomTypeId: string; from: string; /** not included; null: to the end of the horizon */ to: string | null }
interface Units { propertyId: string; roomTypeId: string; arrival: string; departure: string; rooms?: number; ref?: InventoryRef }

/**
 * The ONLY writer of inventory_day. Every method must run inside the caller's transaction; throwing aborts the whole booking.
 * Availability = physical − out-of-order − out-of-service − blocked − reserved − held + overbook limit.
 * Writes are conditional atomic UPDATEs, and rows are locked in date order, so concurrent bookings can neither oversell nor deadlock.
 * Every change leaves a movement (inventory_movement) and an InventoryChanged event, in the same transaction.
 */
@Injectable()
export class InventoryService {
  constructor(@Inject(OutboxService) private readonly outbox: OutboxService) {}
  private ids() { return currentTenant().tenantId; }

  /** Locks the nights of one room type in date order (no deadlocks between overlapping stays) and says which exist. */
  private async lock(trx: Trx, r: Range): Promise<string[]> {
    return (await sql<{ d: string }>`
      SELECT business_date::text AS d FROM inventory_day
      WHERE tenant_id = ${this.ids()} AND property_id = ${r.propertyId} AND room_type_id = ${r.roomTypeId}
        AND business_date >= ${r.from}::date ${r.to ? sql`AND business_date < ${r.to}::date` : sql``}
      ORDER BY business_date FOR UPDATE`.execute(trx)).rows.map((x) => x.d);
  }
  private async lockAll(trx: Trx, r: Range, nights: string[]): Promise<void> {
    const have = new Set(await this.lock(trx, r));
    if (have.size !== nights.length) throw new HorizonError(nights.filter((n) => !have.has(n)));
  }

  /**
   * Sets one counter on nights the caller has locked, where `when` holds and the value differs. In the same statement it writes a movement per night, then
   * tells the rest of the system. Returns the nights that changed.
   */
  private async write(trx: Trx, r: Range, col: Counter, value: RawBuilder<unknown>, cause: Cause, o: { when?: RawBuilder<unknown>; ref?: InventoryRef } = {}): Promise<string[]> {
    const t = this.ids(); const c = sql.ref(col);
    const nights = (q: string) => sql`${sql.ref(`${q}.tenant_id`)} = ${t} AND ${sql.ref(`${q}.property_id`)} = ${r.propertyId} AND ${sql.ref(`${q}.room_type_id`)} = ${r.roomTypeId}
      AND ${sql.ref(`${q}.business_date`)} >= ${r.from}::date ${r.to ? sql`AND ${sql.ref(`${q}.business_date`)} < ${r.to}::date` : sql``}`;
    const changed = (await sql<{ d: string }>`
      WITH was AS (SELECT b.business_date AS night, b.${c} AS before FROM inventory_day b WHERE ${nights('b')}),
      upd AS (
        UPDATE inventory_day i SET ${c} = ${value}, version = version + 1 FROM was
        WHERE ${nights('i')} AND i.business_date = was.night AND ${value} <> ${c} ${o.when ? sql`AND ${o.when}` : sql``}
        RETURNING i.business_date, i.version, i.${c} - was.before AS delta, ${AVAIL_EXPR} AS available),
      mov AS (
        INSERT INTO inventory_movement (tenant_id, property_id, room_type_id, business_date, day_version, ${sql.ref(DELTA[col])}, after_available, cause, ref_type, ref_id, actor_id)
        SELECT ${t}::uuid, ${r.propertyId}::uuid, ${r.roomTypeId}::uuid, business_date, version, delta, available, ${cause}, ${o.ref?.type ?? null}, ${o.ref?.id ?? null}::uuid, ${currentTenant().actorId ?? null}::uuid FROM upd)
      SELECT business_date::text AS d FROM upd ORDER BY business_date`.execute(trx)).rows.map((x) => x.d);
    if (changed.length) await this.announce(trx, r.propertyId, r.roomTypeId, changed[0]!, addDays(changed[changed.length - 1]!, 1), cause);
    return changed;
  }
  /** `to` is not included. Readers look the numbers up themselves: the event says where to look, not what is there. */
  private async announce(trx: Trx, propertyId: string, roomTypeId: string, from: string, to: string, reason: Cause | 'HORIZON'): Promise<void> {
    await this.outbox.publish(trx, { aggregateType: 'room_type', aggregateId: roomTypeId, eventType: 'InventoryChanged', eventVersion: 2, propertyId, payload: { roomTypeId, from, to, reason } });
  }

  /** Creates any missing inventory rows for [from, to). Idempotent. Counters start from the current rooms and blocks. */
  async ensureHorizon(trx: Trx, propertyId: string, from: string, to: string, roomTypeId?: string): Promise<number> {
    assertBusinessDate(from); assertBusinessDate(to);
    const t = this.ids();
    const r = await sql<{ room_type_id: string; first: string; last: string; n: number }>`
      WITH ins AS (
      INSERT INTO inventory_day (tenant_id, property_id, room_type_id, business_date, physical, out_of_order, out_of_service, overbook_limit)
      SELECT rt.tenant_id, rt.property_id, rt.id, d::date,
        (SELECT count(*) FROM room r WHERE r.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND r.status = 'ACTIVE'),
        (SELECT count(*) FROM room_block b JOIN room r ON r.tenant_id = b.tenant_id AND r.id = b.room_id
           WHERE b.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND b.block_type = 'OUT_OF_ORDER' AND b.cancelled_at IS NULL
             AND d::date >= b.start_date AND d::date < b.end_date AND r.status = 'ACTIVE'),
        (SELECT count(*) FROM room_block b JOIN room r ON r.tenant_id = b.tenant_id AND r.id = b.room_id
           WHERE b.tenant_id = rt.tenant_id AND r.room_type_id = rt.id AND b.block_type = 'OUT_OF_SERVICE' AND b.cancelled_at IS NULL
             AND d::date >= b.start_date AND d::date < b.end_date AND r.status = 'ACTIVE'),
        rt.default_overbook_limit
      FROM room_type rt
      CROSS JOIN generate_series(${from}::date, ${to}::date - 1, interval '1 day') AS d
      WHERE rt.tenant_id = ${t} AND rt.property_id = ${propertyId} AND rt.status = 'ACTIVE'
        ${roomTypeId ? sql`AND rt.id = ${roomTypeId}` : sql``}
      ON CONFLICT DO NOTHING RETURNING room_type_id, business_date)
      SELECT room_type_id, min(business_date)::text AS first, max(business_date)::text AS last, count(*)::int AS n FROM ins GROUP BY room_type_id ORDER BY room_type_id`.execute(trx);
    for (const x of r.rows) await this.announce(trx, propertyId, x.room_type_id, x.first, addDays(x.last, 1), 'HORIZON');
    return r.rows.reduce((n, x) => n + x.n, 0);
  }

  /**
   * Re-derives `physical` for a room type from its ACTIVE rooms for all dates >= fromDate. Refuses (and the caller's transaction must
   * abort) if the new capacity would leave existing reservations oversold.
   */
  async recomputePhysical(trx: Trx, propertyId: string, roomTypeId: string, fromDate: string): Promise<void> {
    const t = this.ids();
    const all: Range = { propertyId, roomTypeId, from: fromDate, to: null };
    await this.lock(trx, all);                                                       // before counting: a room added by someone else in the meantime is then counted too
    const rooms = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM room WHERE tenant_id = ${t} AND room_type_id = ${roomTypeId} AND status = 'ACTIVE'`.execute(trx)).rows[0]!.n;
    await this.write(trx, all, 'physical', sql`${rooms}::int`, 'PHYSICAL');
    const bad = await sql<{ d: string }>`
      SELECT business_date::text AS d FROM inventory_day
      WHERE tenant_id = ${t} AND property_id = ${propertyId} AND room_type_id = ${roomTypeId} AND business_date >= ${fromDate}::date
        AND ${AVAIL_EXPR} < 0 AND (reserved + held) > 0 ORDER BY business_date`.execute(trx);
    if (bad.rows.length) throw new OversellError(bad.rows.map((r) => r.d), 'CAPACITY');
  }

  /** Atomically takes `rooms` units of a room type for every night in [arrival, departure). Throws AvailabilityError if any night is full. */
  async reserve(trx: Trx, a: Units): Promise<void> { await this.take(trx, a, 'reserved', 'RESERVE'); }
  async release(trx: Trx, a: Units): Promise<void> { await this.giveBack(trx, a, 'reserved', 'RELEASE'); }
  /** Short-lived holds (booking-engine checkout, options). Same guarantees as reserve. */
  async hold(trx: Trx, a: Units): Promise<void> { await this.take(trx, a, 'held', 'HOLD'); }
  async releaseHold(trx: Trx, a: Units): Promise<void> { await this.giveBack(trx, a, 'held', 'RELEASE_HOLD'); }
  /** Group blocks: take `rooms` units out of sale for every night (fails if any night cannot spare them), and give them back. */
  async block(trx: Trx, a: Units): Promise<void> { await this.take(trx, a, 'blocked', 'BLOCK'); }
  async unblock(trx: Trx, a: Units): Promise<void> { await this.giveBack(trx, a, 'blocked', 'UNBLOCK'); }

  /** The units and the nights of a stay, with those nights locked. */
  private async units(trx: Trx, a: Units) {
    const rooms = a.rooms ?? 1;
    if (!Number.isInteger(rooms) || rooms < 1 || rooms > 100) throw new RangeError('rooms must be an integer between 1 and 100');
    const nights = nightsOf(a.arrival, a.departure);
    const range: Range = { propertyId: a.propertyId, roomTypeId: a.roomTypeId, from: a.arrival, to: a.departure };
    await this.lockAll(trx, range, nights);
    return { rooms, nights, range };
  }
  private async take(trx: Trx, a: Units, col: 'reserved' | 'held' | 'blocked', cause: Cause): Promise<void> {
    const { rooms, nights, range } = await this.units(trx, a);
    const done = new Set(await this.write(trx, range, col, sql`${sql.ref(col)} + ${rooms}`, cause, { when: sql`${AVAIL_EXPR} >= ${rooms}`, ref: a.ref }));
    if (done.size !== nights.length) throw new AvailabilityError(nights.filter((n) => !done.has(n)));
  }
  private async giveBack(trx: Trx, a: Units, col: 'reserved' | 'held' | 'blocked', cause: Cause): Promise<void> {
    const { rooms, nights, range } = await this.units(trx, a);
    const done = new Set(await this.write(trx, range, col, sql`${sql.ref(col)} - ${rooms}`, cause, { when: sql`${sql.ref(col)} >= ${rooms}`, ref: a.ref }));
    if (done.size !== nights.length) throw new HttpException({ code: 'INVENTORY_INCONSISTENT', message: `Cannot release ${col}; counters are lower than expected on ${nights.filter((n) => !done.has(n)).join(', ')}` }, 500);
  }

  /**
   * A guest in the house moves to another room type: the rest of the stay takes a room of the new type (AvailabilityError if a night is full) and gives the
   * old one back. The nights already stayed are counted under the new type too, so the counters agree with the booking; they are over, so not checked for free rooms.
   */
  async changeRoomType(trx: Trx, a: { propertyId: string; fromTypeId: string; toTypeId: string; arrival: string; today: string; departure: string; ref: InventoryRef }): Promise<void> {
    await this.lockNights(trx, a.propertyId, [a.fromTypeId, a.toTypeId], a.arrival, a.departure);
    const rest = { propertyId: a.propertyId, arrival: a.today, departure: a.departure, ref: a.ref };
    await this.release(trx, { ...rest, roomTypeId: a.fromTypeId });
    await this.reserve(trx, { ...rest, roomTypeId: a.toTypeId });
    if (a.arrival >= a.today) return;
    const past = { propertyId: a.propertyId, from: a.arrival, to: a.today };
    await this.write(trx, { ...past, roomTypeId: a.fromTypeId }, 'reserved', sql`reserved - 1`, 'RELEASE', { ref: a.ref });
    await this.write(trx, { ...past, roomTypeId: a.toTypeId }, 'reserved', sql`reserved + 1`, 'RESERVE', { ref: a.ref });
  }

  /**
   * Locks the inventory rows of several room types over [from, to) in a fixed order (date, then room type). Multi-step changes
   * (modify a stay, change room type) call this first so concurrent changes can never deadlock on each other.
   */
  async lockNights(trx: Trx, propertyId: string, roomTypeIds: string[], from: string, to: string): Promise<void> {
    const t = this.ids();
    await sql`
      SELECT 1 FROM inventory_day
      WHERE tenant_id = ${t} AND property_id = ${propertyId} AND room_type_id IN (${sql.join([...new Set(roomTypeIds)])})
        AND business_date >= ${from}::date AND business_date < ${to}::date
      ORDER BY business_date, room_type_id FOR UPDATE`.execute(trx);
  }

  /**
   * Applies +1 / −1 to the out-of-order or out-of-service counters for a room-type over [from, to).
   * Adding a block that would leave rooms sold beyond capacity is refused unless `allowOversell` (needs inventory.overbook, checked by the caller).
   */
  async applyBlock(trx: Trx, a: { propertyId: string; roomTypeId: string; type: 'OUT_OF_ORDER' | 'OUT_OF_SERVICE'; from: string; to: string; delta: 1 | -1; allowOversell?: boolean; ref?: InventoryRef }): Promise<{ oversoldDates: string[] }> {
    const t = this.ids();
    const col = a.type === 'OUT_OF_ORDER' ? 'out_of_order' : 'out_of_service';
    await this.lockAll(trx, a, nightsOf(a.from, a.to, 3660));
    await this.write(trx, a, col, sql`${sql.ref(col)} + ${a.delta}`, a.type === 'OUT_OF_ORDER' ? 'OOO' : 'OOS', { ref: a.ref });
    const over = await sql<{ d: string }>`
      SELECT business_date::text AS d FROM inventory_day
      WHERE tenant_id = ${t} AND property_id = ${a.propertyId} AND room_type_id = ${a.roomTypeId}
        AND business_date >= ${a.from}::date AND business_date < ${a.to}::date AND ${AVAIL_EXPR} < 0 AND (reserved + held) > 0 ORDER BY business_date`.execute(trx);
    const oversoldDates = over.rows.map((r) => r.d);
    if (a.delta === 1 && oversoldDates.length && !a.allowOversell) throw new OversellError(oversoldDates, 'BLOCK');
    return { oversoldDates: a.delta === 1 ? oversoldDates : [] };
  }

  async setOverbookLimit(trx: Trx, a: { propertyId: string; roomTypeId: string; from: string; to: string; limit: number }): Promise<number> {
    nightsOf(a.from, a.to, 3660);
    if (!Number.isInteger(a.limit) || a.limit < 0 || a.limit > 50) throw new RangeError('overbooking limit must be an integer between 0 and 50');
    // Lowering the limit below what is already sold is allowed (existing bookings stay), but never takes effect retroactively on them.
    const nights = await this.lock(trx, a);
    await this.write(trx, a, 'overbook_limit', sql`${a.limit}::int`, 'OVERBOOK');
    return nights.length;
  }

  async getAvailability(trx: Trx, propertyId: string, from: string, to: string): Promise<Array<{ roomTypeId: string; code: string; name: string; nights: NightAvailability[] }>> {
    const t = this.ids();
    nightsOf(from, to, 400);
    const rows = await sql<{ room_type_id: string; code: string; name: string; d: string; physical: number; ooo: number; oos: number; blocked: number; reserved: number; held: number; ob: number }>`
      SELECT i.room_type_id, rt.code, rt.name, i.business_date::text AS d, i.physical, i.out_of_order AS ooo, i.out_of_service AS oos,
             i.blocked, i.reserved, i.held, i.overbook_limit AS ob
      FROM inventory_day i JOIN room_type rt ON rt.tenant_id = i.tenant_id AND rt.id = i.room_type_id
      WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId} AND i.business_date >= ${from}::date AND i.business_date < ${to}::date
      ORDER BY rt.sort_order, rt.code, i.business_date`.execute(trx);
    const out = new Map<string, { roomTypeId: string; code: string; name: string; nights: NightAvailability[] }>();
    for (const r of rows.rows) {
      const g = out.get(r.room_type_id) ?? { roomTypeId: r.room_type_id, code: r.code, name: r.name, nights: [] };
      const sellable = r.physical - r.ooo - r.oos;
      g.nights.push({ date: r.d, physical: r.physical, outOfOrder: r.ooo, outOfService: r.oos, blocked: r.blocked, reserved: r.reserved, held: r.held,
        overbookLimit: r.ob, sellable, available: sellable - r.blocked - r.reserved - r.held + r.ob });
      out.set(r.room_type_id, g);
    }
    return [...out.values()];
  }

  /** Recomputes expected counters from source tables and reports drift. Run nightly and on demand; never silently repairs. */
  async checkInvariants(trx: Trx, propertyId: string): Promise<InvariantIssue[]> {
    const t = this.ids();
    const issues: InvariantIssue[] = [];
    // Counters and bookings go into one list that is added up once per night. No counting again for every night, and no join that the database could plan badly while it knows little about the tables.
    const phys = await sql<{ room_type_id: string; d: string; have: number; want: number }>`
      WITH w AS MATERIALIZED (SELECT rt.id, (SELECT count(*)::int FROM room r WHERE r.tenant_id = rt.tenant_id AND r.property_id = rt.property_id AND r.room_type_id = rt.id AND r.status = 'ACTIVE') AS n
        FROM room_type rt WHERE rt.tenant_id = ${t} AND rt.property_id = ${propertyId})
      SELECT i.room_type_id, i.business_date::text AS d, i.physical AS have, w.n AS want FROM inventory_day i JOIN w ON w.id = i.room_type_id
      WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId} AND i.physical <> w.n ORDER BY i.business_date LIMIT 100`.execute(trx);
    for (const r of phys.rows) issues.push({ kind: 'PHYSICAL_MISMATCH', roomTypeId: r.room_type_id, date: r.d, detail: `physical=${r.have}, active rooms=${r.want}` });

    const blocks = await sql<{ room_type_id: string; d: string; kind: string; have: number; want: number }>`
      WITH open AS MATERIALIZED (SELECT min(business_date) AS lo, max(business_date) + 1 AS hi FROM inventory_day WHERE tenant_id = ${t} AND property_id = ${propertyId}),
      night AS (SELECT u.room_type_id, u.d, max(u.ooo) AS ooo, max(u.oos) AS oos, sum(u.want_ooo)::int AS want_ooo, sum(u.want_oos)::int AS want_oos FROM (
          SELECT i.room_type_id, i.business_date AS d, i.out_of_order AS ooo, i.out_of_service AS oos, 0 AS want_ooo, 0 AS want_oos FROM inventory_day i WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId}
          UNION ALL
          SELECT r.room_type_id, greatest(b.start_date, o.lo) + g, NULL, NULL, (b.block_type = 'OUT_OF_ORDER')::int, (b.block_type = 'OUT_OF_SERVICE')::int
          FROM room_block b JOIN room r ON r.tenant_id = b.tenant_id AND r.id = b.room_id CROSS JOIN open o CROSS JOIN LATERAL generate_series(0, least(b.end_date, o.hi) - greatest(b.start_date, o.lo) - 1) g
          WHERE b.tenant_id = ${t} AND r.property_id = ${propertyId} AND r.status = 'ACTIVE' AND b.cancelled_at IS NULL) u GROUP BY 1, 2 HAVING max(u.ooo) IS NOT NULL)
      SELECT n.room_type_id, n.d::text AS d, x.kind, x.have, x.want FROM night n CROSS JOIN LATERAL (VALUES ('OUT_OF_ORDER', n.ooo, n.want_ooo), ('OUT_OF_SERVICE', n.oos, n.want_oos)) x(kind, have, want)
      WHERE x.have <> x.want ORDER BY n.d LIMIT 100`.execute(trx);
    for (const r of blocks.rows) issues.push({ kind: 'BLOCK_MISMATCH', roomTypeId: r.room_type_id, date: r.d, detail: `${r.kind}: counter=${r.have}, blocks=${r.want}` });

    const grp = await sql<{ room_type_id: string; d: string; have: number; want: number }>`
      SELECT u.room_type_id, u.d::text AS d, max(u.have) AS have, sum(u.want)::int AS want FROM (
        SELECT i.room_type_id, i.business_date AS d, i.blocked AS have, 0 AS want FROM inventory_day i WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId}
        UNION ALL
        SELECT b.room_type_id, n.business_date, NULL, n.rooms - n.picked FROM group_block b JOIN group_block_night n ON n.tenant_id = b.tenant_id AND n.block_id = b.id
        JOIN reservation_group g ON g.tenant_id = b.tenant_id AND g.id = b.group_id                      -- only a group whose status holds rooms has them out of sale (19.22)
        WHERE b.tenant_id = ${t} AND b.property_id = ${propertyId} AND b.released_at IS NULL AND g.holds_rooms) u
      GROUP BY u.room_type_id, u.d HAVING max(u.have) <> sum(u.want) ORDER BY u.d LIMIT 100`.execute(trx);
    for (const r of grp.rows) issues.push({ kind: 'BLOCK_MISMATCH', roomTypeId: r.room_type_id, date: r.d, detail: `group blocks: counter=${r.have}, unused block rooms=${r.want}` });

    const gaps = await sql<{ room_type_id: string; missing: number }>`
      SELECT room_type_id, ((max(business_date) - min(business_date)) + 1 - count(*))::int AS missing
      FROM inventory_day WHERE tenant_id = ${t} AND property_id = ${propertyId} GROUP BY room_type_id
      HAVING ((max(business_date) - min(business_date)) + 1 - count(*)) > 0`.execute(trx);
    for (const r of gaps.rows) issues.push({ kind: 'GAP', roomTypeId: r.room_type_id, detail: `${r.missing} missing day(s) inside the open horizon` });

    const over = await sql<{ room_type_id: string; d: string; avail: number }>`
      SELECT room_type_id, business_date::text AS d, ${AVAIL_EXPR} AS avail FROM inventory_day
      WHERE tenant_id = ${t} AND property_id = ${propertyId} AND ${AVAIL_EXPR} < 0 AND (reserved + held) > 0 AND business_date >= (SELECT p.business_date FROM property p WHERE p.tenant_id = ${t} AND p.id = ${propertyId}) ORDER BY business_date LIMIT 100`.execute(trx);
    for (const r of over.rows) issues.push({ kind: 'OVERSOLD', roomTypeId: r.room_type_id, date: r.d, detail: `available=${r.avail}` });

    // reserved / held counters must equal what the reservation lines say (the source of truth), night by night; held also counts the rooms of open booking-page holds
    const resv = await sql<{ room_type_id: string; d: string; col: string; have: number; want: number }>`
      WITH night AS (SELECT u.room_type_id, u.d, max(u.reserved) AS reserved, max(u.held) AS held, sum(u.want_reserved)::int AS want_reserved, sum(u.want_held)::int AS want_held FROM (
          SELECT i.room_type_id, i.business_date AS d, i.reserved, i.held, 0 AS want_reserved, 0 AS want_held FROM inventory_day i WHERE i.tenant_id = ${t} AND i.property_id = ${propertyId}
          UNION ALL
          SELECT rr.room_type_id, rr.arrival + g, NULL, NULL, (rr.status <> 'OPTION')::int, (rr.status = 'OPTION')::int FROM reservation_room rr CROSS JOIN LATERAL generate_series(0, rr.departure - rr.arrival - 1) g
          WHERE rr.tenant_id = ${t} AND rr.property_id = ${propertyId} AND rr.status IN ('CONFIRMED','CHECKED_IN','OPTION')
          UNION ALL                                                                 -- the nights a guest slept and left before the audit closed them: check-out kept them sold
          SELECT rr.room_type_id, rr.kept_from + g, NULL, NULL, 1, 0 FROM reservation_room rr CROSS JOIN LATERAL generate_series(0, rr.kept_to - rr.kept_from - 1) g
          WHERE rr.tenant_id = ${t} AND rr.property_id = ${propertyId} AND rr.status = 'CHECKED_OUT' AND rr.kept_from IS NOT NULL
          UNION ALL                                                                 -- rooms held for a few minutes while someone makes a booking (A7)
          SELECT h.room_type_id, h.arrival + g, NULL, NULL, 0, h.rooms FROM inventory_session_hold h CROSS JOIN LATERAL generate_series(0, h.departure - h.arrival - 1) g
          WHERE h.tenant_id = ${t} AND h.property_id = ${propertyId} AND h.released_at IS NULL
          UNION ALL                                                                 -- and while a guest gives their details on the booking page
          SELECT l.room_type_id, l.arrival + g, NULL, NULL, 0, 1 FROM booking_hold_line l JOIN booking_hold h ON h.tenant_id = l.tenant_id AND h.id = l.hold_id
            CROSS JOIN LATERAL generate_series(0, l.departure - l.arrival - 1) g
          WHERE h.tenant_id = ${t} AND h.property_id = ${propertyId} AND h.status = 'ACTIVE') u GROUP BY 1, 2 HAVING max(u.reserved) IS NOT NULL)
      SELECT n.room_type_id, n.d::text AS d, x.col, x.have, x.want FROM night n CROSS JOIN LATERAL (VALUES ('reserved', n.reserved, n.want_reserved), ('held', n.held, n.want_held)) x(col, have, want)
      WHERE x.have <> x.want ORDER BY n.d LIMIT 100`.execute(trx);
    for (const r of resv.rows) issues.push({ kind: r.col === 'reserved' ? 'RESERVED_MISMATCH' : 'HELD_MISMATCH', roomTypeId: r.room_type_id, date: r.d, detail: `${r.col} counter=${r.have}, reservation lines=${r.want}` });

    // every live assignment must belong to a live reservation line of the same room type, and cover its dates (an in-house guest who moved rooms holds the new room only for the rest of the stay),
    // or hold a room for a planned move
    const orphans = await sql<{ id: string; room_type_id: string }>`
      SELECT a.id, r.room_type_id FROM room_assignment a JOIN room r ON r.tenant_id = a.tenant_id AND r.id = a.room_id
      WHERE a.tenant_id = ${t} AND a.property_id = ${propertyId} AND a.status IN ('ASSIGNED','IN_HOUSE')
        AND NOT EXISTS (SELECT 1 FROM reservation_room rr WHERE rr.tenant_id = a.tenant_id AND rr.id = a.assignment_ref AND rr.status IN ('CONFIRMED','CHECKED_IN','OPTION')
                        AND rr.room_type_id = r.room_type_id
                        AND ((a.status = 'ASSIGNED' AND daterange(rr.arrival, rr.departure) = a.stay_range)
                          OR (a.status = 'IN_HOUSE' AND upper(a.stay_range) = rr.departure AND a.stay_range <@ daterange(rr.arrival, rr.departure))))
        -- a room held for a move planned for a later night of a live stay (D4): from that night to the stay's end
        AND NOT EXISTS (SELECT 1 FROM room_move m JOIN reservation_room rr ON rr.tenant_id = m.tenant_id AND rr.id = m.reservation_room_id
                        WHERE m.tenant_id = a.tenant_id AND m.id = a.assignment_ref AND m.hold_id = a.id AND m.status = 'PLANNED' AND a.status = 'ASSIGNED'
                          AND rr.status IN ('CONFIRMED','CHECKED_IN') AND a.stay_range = daterange(m.move_date, rr.departure)) LIMIT 100`.execute(trx);
    for (const o of orphans.rows) issues.push({ kind: 'ORPHAN_ASSIGNMENT', roomTypeId: o.room_type_id, detail: `assignment ${o.id} has no matching live reservation line` });
    return issues;
  }

  /**
   * Nights whose counters were changed by something other than this service: the newest movement does not carry the night's version and rooms left.
   * Nights with no movement yet (untouched since the ledger began) say nothing. Reported apart from checkInvariants, because the counters themselves
   * may well be right: it must not stop the night audit.
   */
  async checkLedger(trx: Trx, propertyId: string): Promise<Array<{ roomTypeId: string; date: string; detail: string }>> {
    const r = await sql<{ room_type_id: string; d: string; version: number; seen: number; avail: number; after: number }>`
      SELECT i.room_type_id, i.business_date::text AS d, i.version, m.day_version AS seen, ${AVAIL_EXPR} AS avail, m.after_available AS after
      FROM inventory_day i CROSS JOIN LATERAL (
        SELECT day_version, after_available FROM inventory_movement x
        WHERE x.tenant_id = i.tenant_id AND x.property_id = i.property_id AND x.room_type_id = i.room_type_id AND x.business_date = i.business_date ORDER BY day_version DESC LIMIT 1) m
      WHERE i.tenant_id = ${this.ids()} AND i.property_id = ${propertyId} AND (m.day_version <> i.version OR m.after_available <> ${AVAIL_EXPR})
      ORDER BY i.business_date LIMIT 100`.execute(trx);
    return r.rows.map((x) => ({ roomTypeId: x.room_type_id, date: x.d, detail: `available=${x.avail} at version ${x.version}; last movement: ${x.after} at version ${x.seen}` }));
  }

  /** What is wrong with the counters of a property: nights that disagree with the bookings, and nights changed behind this service's back. More sold than there is can be on purpose; the counts agree, so it is not in here. */
  async countProblems(trx: Trx, propertyId: string) {
    const issues = await this.checkInvariants(trx, propertyId), wrong = issues.filter((i) => i.kind !== 'OVERSOLD');
    return { wrong, oversold: issues.length - wrong.length, outside: await this.checkLedger(trx, propertyId) };
  }

  /** How one night of a room type got to where it is, oldest change first. */
  async movements(trx: Trx, propertyId: string, roomTypeId: string, date: string) {
    const r = await trx.selectFrom('inventory_movement as m').leftJoin('staff_user as u', (j) => j.onRef('u.tenant_id', '=', 'm.tenant_id').onRef('u.id', '=', 'm.actor_id'))
      .leftJoin('reservation as r', (j) => j.onRef('r.tenant_id', '=', 'm.tenant_id').onRef('r.id', '=', 'm.ref_id').on('m.ref_type', '=', 'reservation')).selectAll('m').select(['u.full_name as actor', 'r.confirmation_no'])
      .where('m.property_id', '=', propertyId).where('m.room_type_id', '=', roomTypeId).where('m.business_date', '=', date).orderBy('m.day_version').execute();
    return r.map((m) => ({ at: m.at, cause: m.cause, change: { physical: m.delta_physical, outOfOrder: m.delta_ooo, outOfService: m.delta_oos, blocked: m.delta_blocked, reserved: m.delta_reserved, held: m.delta_held, overbookLimit: m.delta_overbook },
      available: m.after_available, ref: m.ref_type ? { type: m.ref_type, id: m.ref_id, confirmationNo: m.confirmation_no } : null, by: m.actor }));
  }

  horizonEnd(fromDate: string): string { return addDays(fromDate, HORIZON_DAYS); }
}
