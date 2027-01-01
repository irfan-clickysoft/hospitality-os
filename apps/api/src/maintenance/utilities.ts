import { Body, Controller, Delete, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put, Query } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB, UtilityKind, UtilityMode } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 3, work package G3 (docs/opera-gap-analysis/04-phase-3-plan.md): electricity and utility monitoring (31.19).
 * A branch lists its meters. A meter is read in one of two ways: READING, the number on the meter, where what was used is the difference between two
 * readings; or AMOUNT, a quantity each time (litres of diesel put in the generator, a tanker of water). Nothing is stored about use: it is worked out
 * from the live readings each time, so voiding a wrong reading puts every figure right. A reading that uses much more a day than the meter's usual is
 * called a jump. The month's cost is the bill when it has been typed in, and until then an estimate from the price of one unit. The report sets a
 * month's use and cost beside the room nights the night audit counted, which gives use and cost per occupied room.
 */
type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const tenant = () => currentTenant().tenantId;

const KINDS = ['ELECTRICITY', 'GAS', 'WATER', 'DIESEL', 'OTHER'] as const satisfies readonly UtilityKind[];
const MODES = ['READING', 'AMOUNT'] as const satisfies readonly UtilityMode[];
const EVERY = ['DAY', 'WEEK', 'MONTH'] as const;
/** How many days may pass between two readings of a meter before the next one is due. */
const PERIOD: Record<(typeof EVERY)[number], number> = { DAY: 1, WEEK: 7, MONTH: 30 };
/** A jump is judged against the meter's last intervals: this many at most, and not before it has this many. */
const LOOK_BACK = 6, ENOUGH = 3;
/** A jump stays in the inbox while it is the meter's newest reading, and for this many days. */
export const JUMP_DAYS = 7;

const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'amount like 250 or 250.50').refine((v) => Number(v) > 0, 'more than zero');
const qty = z.string().regex(/^\d{1,10}(\.\d{1,3})?$/, 'a number like 15230 or 152.5');
const note = z.string().trim().max(300).nullish();
const monthOf = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'a month like 2026-12');
const MeterIn = z.object({ kind: z.enum(KINDS), name: z.string().trim().min(2).max(60), unit: z.string().trim().min(1).max(12), mode: z.enum(MODES), readEvery: z.enum(EVERY).default('DAY'),
  rate: amount.nullish(), jumpPct: z.number().int().min(10).max(500).default(50), meterNo: z.string().trim().min(1).max(40).nullish(), active: z.boolean().optional() }).strict();
const ReadingIn = z.object({ on: businessDate, value: qty, restart: z.boolean().optional(), cost: amount.nullish(), note }).strict();
const VoidIn = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const BillIn = z.object({ amount, units: qty.nullish(), ref: z.string().trim().min(1).max(60).nullish() }).strict();
const yearOf = z.coerce.number().int().min(2000).max(2100);

const DAY = 86_400_000;
const at = (d: string) => Date.parse(`${d}T00:00:00Z`);
export const daysBetween = (a: string, b: string) => Math.round((at(b) - at(a)) / DAY);
const addDays = (d: string, n: number) => new Date(at(d) + n * DAY).toISOString().slice(0, 10);
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** A live reading, as the working-out takes it. */
export interface Live { id: string; on: string; value: number; restart: boolean; rateMinor: number | null; costMinor: number | null }
/** What a reading says was used since the one before it, and how that compares with the meter's usual. */
export interface Step extends Live { from: string | null; used: number | null; days: number | null; perDay: number | null; usual: number | null; over: number | null; jump: boolean; estMinor: number | null }

/**
 * Works a meter's live readings, oldest first, into what each one says was used.
 * READING: the difference from the reading before, over the days between them. The first reading uses nothing, and neither does one where the meter
 * starts again (it was replaced, or its number went down). AMOUNT: the amount itself; the amounts of one day are judged together, over the days since
 * the day before that had any. `usual` is the use a day over the intervals before this one; `over` is how far above it this one is, in per cent.
 */
export function steps(mode: UtilityMode, jumpPct: number, rows: Live[]): { steps: Step[]; usual: number | null } {
  const out: Step[] = []; const hist: { used: number; days: number }[] = [];
  const usualNow = () => { const last = hist.slice(-LOOK_BACK); if (last.length < ENOUGH) return null; const d = last.reduce((x, h) => x + h.days, 0); return d > 0 ? last.reduce((x, h) => x + h.used, 0) / d : null; };
  const judge = (perDay: number | null) => { const usual = usualNow(); const over = perDay !== null && usual !== null && usual > 0 ? Math.round((perDay / usual - 1) * 100) + 0 : null; return { usual, over, jump: over !== null && over > jumpPct }; };
  if (mode === 'READING') {
    let prev: Live | null = null;
    for (const r of rows) {
      const again = r.restart || (prev !== null && r.value < prev.value);
      const used = prev && !again ? r3(r.value - prev.value) : null; const days = prev && !again ? Math.max(1, daysBetween(prev.on, r.on)) : null; const perDay = used !== null && days ? used / days : null;
      out.push({ ...r, restart: again, from: used !== null ? prev!.on : null, used, days, perDay, ...judge(perDay), estMinor: used !== null && r.rateMinor !== null ? Math.round(used * r.rateMinor) : null });
      if (used !== null && days) hist.push({ used, days });
      prev = r;
    }
  } else {
    let prevOn: string | null = null;
    for (let i = 0; i < rows.length;) {
      let j = i; while (j < rows.length && rows[j]!.on === rows[i]!.on) j += 1;
      const day = rows.slice(i, j); const total = day.reduce((x, r) => x + r.value, 0); const days = prevOn ? Math.max(1, daysBetween(prevOn, day[0]!.on)) : null; const perDay = days ? total / days : null; const verdict = judge(perDay);
      day.forEach((r, k) => { const last = k === day.length - 1;
        out.push({ ...r, from: prevOn, used: r.value, days: last ? days : null, perDay: last ? perDay : null, usual: verdict.usual, over: last ? verdict.over : null, jump: last && verdict.jump,
          estMinor: r.costMinor ?? (r.rateMinor !== null ? Math.round(r.value * r.rateMinor) : null) }); });
      if (days) hist.push({ used: total, days });
      prevOn = day[0]!.on; i = j;
    }
  }
  return { steps: out, usual: usualNow() };
}

/** A month's share of what the readings say: the use between two readings is spread evenly over the days between them; an amount belongs to its day. */
export function byMonth(mode: UtilityMode, st: Step[]): Map<string, { used: number; est: number | null }> {
  const m = new Map<string, { used: number; est: number; unknown: boolean }>();
  const put = (month: string, used: number, est: number | null) => { const x = m.get(month) ?? { used: 0, est: 0, unknown: false }; x.used += used; if (est === null) x.unknown = x.unknown || used > 0; else x.est += est; m.set(month, x); };
  for (const s of st) {
    if (s.used === null) continue;
    if (mode === 'AMOUNT' || !s.from || !s.days) { put(s.on.slice(0, 7), s.used, s.estMinor); continue; }
    const span = daysBetween(s.from, s.on);                                                           // the days this reading covers: the day after the last one, to its own
    for (let k = 1; k <= span; k += 1) put(addDays(s.from, k).slice(0, 7), s.used / span, s.estMinor === null ? null : s.estMinor / span);
  }
  return new Map([...m].map(([k, x]) => [k, { used: r3(x.used), est: x.unknown ? null : Math.round(x.est) }]));
}

interface Branch { id: string; currency: string; today: string }
interface MeterRow { id: string; kind: UtilityKind; name: string; unit: string; mode: UtilityMode; read_every: (typeof EVERY)[number]; rate_minor: string | null; jump_pct: number; meter_no: string | null; active: boolean; made_on: string }
interface ReadRow { id: string; meter_id: string; on: string; value: string; restart: boolean; rate_minor: string | null; cost_minor: string | null; note: string | null; by: string | null; voided: boolean; void_reason: string | null; voided_by: string | null }
const live = (r: ReadRow): Live => ({ id: r.id, on: r.on, value: Number(r.value), restart: r.restart, rateMinor: r.rate_minor === null ? null : Number(r.rate_minor), costMinor: r.cost_minor === null ? null : Number(r.cost_minor) });
/** Whether a meter's next reading is due, and whether it is late: counted from its last reading, or from the day the meter was listed. */
export const dueState = (m: { mode: UtilityMode; read_every: (typeof EVERY)[number]; active: boolean }, lastOn: string | null, madeOn: string, today: string) => {
  if (!m.active || m.mode === 'AMOUNT') return { due: false, late: false };                           // an amount is entered when there is one, not on a round
  const age = daysBetween(lastOn ?? madeOn, today); const period = PERIOD[m.read_every];
  return { due: lastOn === null || age >= period, late: age > period };
};

@Injectable()
export class UtilityService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async branch(trx: Trx, pid: string): Promise<Branch> {
    const b = (await sql<Branch>`SELECT p.id, p.currency, to_char(now() AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS today FROM property p WHERE p.id = ${pid}`.execute(trx)).rows[0];
    if (!b) throw err(404, 'NOT_FOUND', 'Property not found');
    return b;
  }
  private money(minor: number | string | bigint | null, cur: string) { return minor === null ? null : Money.ofMinor(BigInt(minor), cur).toDecimalString(); }
  private meters(trx: Trx, pid: string, id?: string, lock = false) {
    return sql<MeterRow>`SELECT m.id, m.kind, m.name, m.unit, m.mode, m.read_every, m.rate_minor::text, m.jump_pct, m.meter_no, m.active, to_char(m.created_at AT TIME ZONE p.timezone, 'YYYY-MM-DD') AS made_on
      FROM utility_meter m JOIN property p ON p.tenant_id = m.tenant_id AND p.id = m.property_id
      WHERE m.tenant_id = ${tenant()} AND m.property_id = ${pid} ${id ? sql`AND m.id = ${id}` : sql``} ORDER BY m.active DESC, m.kind, lower(m.name) ${lock ? sql`FOR UPDATE OF m` : sql``}`.execute(trx).then((r) => r.rows);
  }
  private async meter(trx: Trx, pid: string, id: string, lock = false) {
    const m = (await this.meters(trx, pid, id, lock))[0];
    if (!m) throw err(404, 'UTILITY_METER_UNKNOWN', 'This meter is not on this branch’s list');
    return m;
  }
  /** A meter's readings between two days, oldest first: the live ones, or with the voided ones as well. */
  private readings(trx: Trx, pid: string, where: { meterId?: string; from?: string; to?: string }, withVoided = false) {
    return sql<ReadRow>`SELECT r.id, r.meter_id, r.read_on::text AS on, r.value::text, r.restart, r.rate_minor::text, r.cost_minor::text, r.note, u.full_name AS by,
        r.voided_at IS NOT NULL AS voided, r.void_reason, v.full_name AS voided_by
      FROM utility_reading r LEFT JOIN staff_user u ON u.tenant_id = r.tenant_id AND u.id = r.entered_by LEFT JOIN staff_user v ON v.tenant_id = r.tenant_id AND v.id = r.voided_by
      WHERE r.tenant_id = ${tenant()} AND r.property_id = ${pid} ${where.meterId ? sql`AND r.meter_id = ${where.meterId}` : sql``} ${withVoided ? sql`` : sql`AND r.voided_at IS NULL`}
        ${where.from ? sql`AND r.read_on >= ${where.from}::date` : sql``} ${where.to ? sql`AND r.read_on <= ${where.to}::date` : sql``}
      ORDER BY r.meter_id, r.read_on, r.created_at, r.id`.execute(trx).then((r) => r.rows);
  }
  private meterOut(m: MeterRow, cur: string) {
    return { id: m.id, kind: m.kind, name: m.name, unit: m.unit, mode: m.mode, readEvery: m.read_every, rate: this.money(m.rate_minor, cur), jumpPct: m.jump_pct, meterNo: m.meter_no, active: m.active };
  }
  private stepOut(s: Step, cur: string) {
    return { id: s.id, on: s.on, value: s.value, restart: s.restart, from: s.from, used: s.used, days: s.days, perDay: s.perDay === null ? null : r3(s.perDay), usual: s.usual === null ? null : r3(s.usual), over: s.over, jump: s.jump,
      cost: this.money(s.estMinor, cur) };
  }

  /** The branch's meters: each with its last readings, what it usually uses a day, and whether its next reading is due. */
  async overview(pid: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const meters = await this.meters(trx, pid);
      // enough of each meter's history to judge its newest reading: a year, which also covers a meter that is read once a month
      const rows = await this.readings(trx, pid, { from: addDays(b.today, -400) });
      const out = meters.map((m) => {
        const mine = rows.filter((r) => r.meter_id === m.id); const w = steps(m.mode, m.jump_pct, mine.map(live)); const last = w.steps.at(-1) ?? null;
        return { ...this.meterOut(m, b.currency), ...dueState(m, last?.on ?? null, m.made_on, b.today), usual: w.usual === null ? null : r3(w.usual), last: last ? this.stepOut(last, b.currency) : null,
          recent: w.steps.slice(-4).reverse().map((s) => this.stepOut(s, b.currency)) };
      });
      return { today: b.today, currency: b.currency, meters: out, due: out.filter((m) => m.due).length, jumps: out.filter((m) => m.last?.jump && daysBetween(m.last.on, b.today) <= JUMP_DAYS).length };
    });
  }

  /** The branch's meters whose reading on this day was a jump, with how far over the usual it was, in percent. */
  async jumpsOn(trx: Trx, pid: string, date: string): Promise<Array<{ name: string; over: number }>> {
    const meters = await this.meters(trx, pid); if (!meters.length) return [];
    const rows = await this.readings(trx, pid, { from: addDays(date, -400), to: date });
    return meters.flatMap((m) => steps(m.mode, m.jump_pct, rows.filter((r) => r.meter_id === m.id).map(live)).steps.filter((s) => s.on === date && s.jump).map((s) => ({ name: m.name, over: s.over! })));
  }

  async saveMeter(pid: string, userId: string, id: string | null, i: z.infer<typeof MeterIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const before = id ? await this.meter(trx, pid, id, true) : null;
      const twin = (await sql<{ id: string }>`SELECT id FROM utility_meter WHERE tenant_id = ${tenant()} AND property_id = ${pid} AND lower(btrim(name)) = lower(${i.name}) ${id ? sql`AND id <> ${id}` : sql``}`.execute(trx)).rows[0];
      if (twin) throw err(409, 'UTILITY_METER_EXISTS', `${i.name} is already on this branch’s list of meters`);
      const rate = i.rate ? Money.parse(i.rate, b.currency).minor.toString() : null;
      if (before && before.mode !== i.mode) {
        const has = (await sql`SELECT 1 FROM utility_reading WHERE tenant_id = ${tenant()} AND meter_id = ${id} AND voided_at IS NULL LIMIT 1`.execute(trx)).rows.length > 0;
        if (has) throw err(409, 'UTILITY_METER_IN_USE', 'This meter has readings, so how it is read cannot change. Stop using it and list a new one.');
      }
      const row = { kind: i.kind, name: i.name, unit: i.unit, mode: i.mode, read_every: i.readEvery, rate_minor: rate, jump_pct: i.jumpPct, meter_no: i.meterNo ?? null };
      const mid = before ? before.id : (await trx.insertInto('utility_meter').values({ tenant_id: tenant(), property_id: pid, ...row, created_by: userId }).returning('id').executeTakeFirstOrThrow()).id;
      if (before) await trx.updateTable('utility_meter').set({ ...row, active: i.active ?? before.active, updated_by: userId, updated_at: new Date() }).where('id', '=', mid).execute();
      await this.audit.record(trx, { action: 'utility.meter', resourceType: 'utility_meter', resourceId: mid, propertyId: pid,
        ...(before ? { before: { ...this.meterOut(before, b.currency) } } : {}), after: { ...row, rate_minor: undefined, rate: i.rate ?? null, active: i.active ?? before?.active ?? true } });
      return { id: mid, name: i.name };
    });
  }

  /** A reading is entered. The meter's number cannot go down, unless the meter starts again; and there is one reading of it a day. */
  async read(pid: string, userId: string, meterId: string, i: z.infer<typeof ReadingIn>) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const m = await this.meter(trx, pid, meterId, true);        // the lock puts two entries for one meter in turn
      if (!m.active) throw err(409, 'UTILITY_METER_OFF', `${m.name} is no longer in use`);
      if (i.on > b.today) throw err(400, 'UTILITY_DATE_FUTURE', 'A reading cannot be dated after today', { today: b.today });
      const value = Number(i.value);
      if (m.mode === 'AMOUNT') {
        if (i.restart) throw err(400, 'VALIDATION_FAILED', 'Only a meter that is read by its number can start again');
        if (!(value > 0)) throw err(400, 'VALIDATION_FAILED', 'Enter an amount of more than nothing');
      } else {
        if (i.cost) throw err(400, 'VALIDATION_FAILED', 'A meter’s number has no cost of its own: the cost comes from the price of a unit, or the month’s bill');
        const near = await sql<{ on: string; value: string; restart: boolean; side: string }>`
          (SELECT read_on::text AS on, value::text, restart, 'same' AS side FROM utility_reading WHERE tenant_id = ${tenant()} AND meter_id = ${m.id} AND voided_at IS NULL AND read_on = ${i.on}::date)
          UNION ALL (SELECT read_on::text, value::text, restart, 'before' FROM utility_reading WHERE tenant_id = ${tenant()} AND meter_id = ${m.id} AND voided_at IS NULL AND read_on < ${i.on}::date ORDER BY read_on DESC LIMIT 1)
          UNION ALL (SELECT read_on::text, value::text, restart, 'after' FROM utility_reading WHERE tenant_id = ${tenant()} AND meter_id = ${m.id} AND voided_at IS NULL AND read_on > ${i.on}::date ORDER BY read_on LIMIT 1)`.execute(trx);
        const same = near.rows.find((x) => x.side === 'same'), prev = near.rows.find((x) => x.side === 'before'), next = near.rows.find((x) => x.side === 'after');
        if (same) throw err(409, 'UTILITY_READING_EXISTS', `${m.name} already has a reading for ${i.on}. Void that one first if it is wrong.`, { on: i.on, value: Number(same.value) });
        if (prev && !i.restart && value < Number(prev.value)) throw err(409, 'UTILITY_READING_BELOW', `The reading of ${prev.on} was ${Number(prev.value)}. A meter does not go down, unless it was replaced.`, { last: Number(prev.value), on: prev.on });
        if (next && !next.restart && value > Number(next.value)) throw err(409, 'UTILITY_READING_ABOVE', `The reading of ${next.on} is ${Number(next.value)}, so this earlier one cannot be more.`, { next: Number(next.value), on: next.on });
      }
      const id = (await trx.insertInto('utility_reading').values({ tenant_id: tenant(), property_id: pid, meter_id: m.id, mode: m.mode, read_on: i.on, value: i.value, restart: m.mode === 'READING' && !!i.restart,
        rate_minor: m.rate_minor, cost_minor: i.cost ? Money.parse(i.cost, b.currency).minor.toString() : null, note: i.note || null, entered_by: userId }).returning('id').executeTakeFirstOrThrow()).id;
      const s = steps(m.mode, m.jump_pct, (await this.readings(trx, pid, { meterId: m.id, from: addDays(i.on, -400), to: i.on })).map(live)).steps.find((x) => x.id === id)!;
      await this.audit.record(trx, { action: 'utility.reading', resourceType: 'utility_reading', resourceId: id, propertyId: pid,
        after: { meter: m.name, on: i.on, value, unit: m.unit, restart: s.restart, used: s.used, over: s.over, jump: s.jump, cost: i.cost ?? null }, ...(i.note ? { note: i.note } : {}) });
      return { ...this.stepOut(s, b.currency), meter: m.name, unit: m.unit };
    });
  }

  /** A wrong reading is voided with the reason. It stays on the record; every figure is worked out again without it. */
  async void(pid: string, userId: string, id: string, i: z.infer<typeof VoidIn>) {
    return this.tdb.tx(async (trx) => {
      await this.branch(trx, pid);
      const r = (await sql<{ id: string; meter_id: string; on: string; value: string; voided: boolean; name: string }>`SELECT r.id, r.meter_id, r.read_on::text AS on, r.value::text, r.voided_at IS NOT NULL AS voided, m.name
        FROM utility_reading r JOIN utility_meter m ON m.tenant_id = r.tenant_id AND m.id = r.meter_id WHERE r.tenant_id = ${tenant()} AND r.property_id = ${pid} AND r.id = ${id} FOR UPDATE OF r`.execute(trx)).rows[0];
      if (!r) throw err(404, 'NOT_FOUND', 'Reading not found');
      if (r.voided) throw err(409, 'UTILITY_READING_VOID', 'This reading is already voided');
      await trx.updateTable('utility_reading').set({ voided_at: new Date(), voided_by: userId, void_reason: i.reason }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'utility.reading.void', resourceType: 'utility_reading', resourceId: id, propertyId: pid, before: { meter: r.name, on: r.on, value: Number(r.value) }, note: i.reason });
      return { id, meter: r.name, on: r.on };
    });
  }

  /** A meter's readings in a month, newest first, with the voided ones shown as such. */
  async month(pid: string, meterId: string, month: string) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const m = await this.meter(trx, pid, meterId);
      const from = `${month}-01`; const to = addDays(new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 10), -1);
      const rows = await this.readings(trx, pid, { meterId, from: addDays(from, -400), to }, true);
      const worked = new Map(steps(m.mode, m.jump_pct, rows.filter((r) => !r.voided).map(live)).steps.map((s) => [s.id, s]));
      const items = rows.filter((r) => r.on >= from).reverse().map((r) => {
        const s = worked.get(r.id);
        return { ...(s ? this.stepOut(s, b.currency) : { id: r.id, on: r.on, value: Number(r.value), restart: r.restart, from: null, used: null, days: null, perDay: null, usual: null, over: null, jump: false, cost: null }),
          note: r.note, by: r.by, voided: r.voided, voidReason: r.void_reason, voidedBy: r.voided_by };
      });
      return { month, meter: this.meterOut(m, b.currency), currency: b.currency, items };
    });
  }

  /** The month's bill for a meter, typed in from the paper: it is then the month's cost, in place of the estimate. */
  async bill(pid: string, userId: string, meterId: string, month: string, i: z.infer<typeof BillIn> | null) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const m = await this.meter(trx, pid, meterId, true);
      if (month > b.today.slice(0, 7)) throw err(400, 'UTILITY_BILL_FUTURE', 'A bill cannot be for a month that has not begun');
      const day = `${month}-01`;
      const old = (await sql<{ id: string; amount_minor: string; units: string | null; ref: string | null }>`SELECT id, amount_minor::text, units::text, ref FROM utility_bill WHERE tenant_id = ${tenant()} AND meter_id = ${m.id} AND month = ${day}::date FOR UPDATE`.execute(trx)).rows[0];
      const was = old ? { meter: m.name, month, amount: this.money(old.amount_minor, b.currency), units: old.units === null ? null : Number(old.units), ref: old.ref } : null;
      if (!i) {
        if (!old) throw err(404, 'NOT_FOUND', 'There is no bill for this month');
        await trx.deleteFrom('utility_bill').where('id', '=', old.id).execute();
        await this.audit.record(trx, { action: 'utility.bill.clear', resourceType: 'utility_bill', resourceId: old.id, propertyId: pid, before: was! });
        return { meter: m.name, month };
      }
      const row = { amount_minor: Money.parse(i.amount, b.currency).minor.toString(), units: i.units ?? null, ref: i.ref ?? null };
      const id = old ? old.id : (await trx.insertInto('utility_bill').values({ tenant_id: tenant(), property_id: pid, meter_id: m.id, month: day, ...row, entered_by: userId }).returning('id').executeTakeFirstOrThrow()).id;
      if (old) await trx.updateTable('utility_bill').set({ ...row, updated_by: userId, updated_at: new Date() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'utility.bill', resourceType: 'utility_bill', resourceId: id, propertyId: pid, ...(was ? { before: was } : {}), after: { meter: m.name, month, amount: i.amount, units: i.units ?? null, ref: i.ref ?? null } });
      return { meter: m.name, month };
    });
  }

  /**
   * A year by month: what each meter used and what it cost, beside the room nights the night audit counted, so both can be read per occupied room.
   * A month's cost is its bill; without one it is the estimate, and is marked as such. A month the audit did not close every day of says how many it did.
   */
  async report(pid: string, year: number) {
    return this.tdb.tx(async (trx) => {
      const b = await this.branch(trx, pid); const meters = await this.meters(trx, pid); const from = `${year}-01-01`, to = `${year}-12-31`;
      const rows = await this.readings(trx, pid, { from: addDays(from, -400), to });
      const bills = (await sql<{ meter_id: string; month: string; amount_minor: string; units: string | null; ref: string | null }>`SELECT meter_id, to_char(month, 'YYYY-MM') AS month, amount_minor::text, units::text, ref FROM utility_bill
        WHERE tenant_id = ${tenant()} AND property_id = ${pid} AND month BETWEEN ${from}::date AND ${to}::date`.execute(trx)).rows;
      const nights = new Map((await sql<{ month: string; nights: number; days: number }>`SELECT to_char(business_date, 'YYYY-MM') AS month, sum(rooms_sold)::int AS nights, count(*)::int AS days FROM daily_property_stats
        WHERE tenant_id = ${tenant()} AND property_id = ${pid} AND business_date BETWEEN ${from}::date AND ${to}::date GROUP BY 1`.execute(trx)).rows.map((x) => [x.month, x]));
      const months = Array.from({ length: 12 }, (_, k) => `${year}-${String(k + 1).padStart(2, '0')}`).filter((m) => m <= b.today.slice(0, 7));
      const lengthOf = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).getUTCDate();
      const per = (v: number | null, n: number) => (v === null || n <= 0 ? null : v / n);
      const outMeters = meters.map((m) => {
        const share = byMonth(m.mode, steps(m.mode, m.jump_pct, rows.filter((r) => r.meter_id === m.id).map(live)).steps);
        const ms = months.map((month) => {
          const s = share.get(month) ?? null; const bill = bills.find((x) => x.meter_id === m.id && x.month === month) ?? null; const n = nights.get(month)?.nights ?? 0;
          const costMinor = bill ? Number(bill.amount_minor) : s?.est ?? null; const perRoom = per(s?.used ?? null, n); const costPerRoom = per(costMinor, n);
          return { month, used: s?.used ?? null, usedPerRoom: perRoom === null ? null : r3(perRoom), costMinor, estimated: !bill && costMinor !== null, cost: this.money(costMinor, b.currency),
            costPerRoom: costPerRoom === null ? null : this.money(Math.round(costPerRoom), b.currency), bill: bill ? { amount: this.money(bill.amount_minor, b.currency), units: bill.units === null ? null : Number(bill.units), ref: bill.ref } : null };
        });
        const any = ms.some((x) => x.used !== null || x.bill); const costs = ms.filter((x) => x.costMinor !== null);
        return { ...this.meterOut(m, b.currency), any, months: ms, used: r3(ms.reduce((x, y) => x + (y.used ?? 0), 0)), costMinor: costs.length ? costs.reduce((x, y) => x + y.costMinor!, 0) : null };
      }).filter((m) => m.active || m.any);
      const outMonths = months.map((month) => {
        const n = nights.get(month); const cells = outMeters.map((m) => m.months.find((x) => x.month === month)!); const known = cells.filter((c) => c.costMinor !== null);
        const costMinor = known.length ? known.reduce((x, c) => x + c.costMinor!, 0) : null; const perRoom = per(costMinor, n?.nights ?? 0); const full = month === b.today.slice(0, 7) ? Number(b.today.slice(8, 10)) : lengthOf(month);
        return { month, nights: n?.nights ?? 0, daysCounted: n?.days ?? 0, daysInMonth: full, costMinor, cost: this.money(costMinor, b.currency), costPerRoom: perRoom === null ? null : this.money(Math.round(perRoom), b.currency),
          estimated: known.some((c) => c.estimated), incomplete: cells.some((c) => c.costMinor === null && (c.used ?? 0) > 0) };
      });
      const nightsAll = outMonths.reduce((x, m) => x + m.nights, 0); const withCost = outMonths.filter((m) => m.costMinor !== null); const costAll = withCost.length ? withCost.reduce((x, m) => x + m.costMinor!, 0) : null;
      // the year's cost per occupied room is over the months that have both a cost and nights: a month nobody costed yet must not make it look cheaper
      const both = withCost.filter((m) => m.nights > 0); const bothNights = both.reduce((x, m) => x + m.nights, 0);
      const strip = <T extends { costMinor: number | null }>(x: T) => { const { costMinor: _c, ...rest } = x; return rest; };
      return { year, today: b.today, currency: b.currency, months: outMonths.map(strip),
        meters: outMeters.map((m) => ({ ...strip(m), cost: this.money(m.costMinor, b.currency), months: m.months.map(strip) })),
        total: { nights: nightsAll, cost: this.money(costAll, b.currency), costPerRoom: bothNights === 0 ? null : this.money(Math.round(both.reduce((x, m) => x + m.costMinor!, 0) / bothNights), b.currency) } };
    });
  }
}

@Controller('v1/properties/:propertyId/utilities')
export class UtilityController {
  constructor(@Inject(UtilityService) private readonly svc: UtilityService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('utility.view', P)
  overview(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.overview(pid); }
  @Get('report') @RequirePermission('utility.view', P)
  report(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('year') y: unknown) { return this.svc.report(pid, parse(yearOf, y)); }
  @Post('meters') @RequirePermission('utility.setup', P)
  addMeter(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.saveMeter(pid, this.me(), null, parse(MeterIn, b)); }
  @Put('meters/:id') @RequirePermission('utility.setup', P)
  saveMeter(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.saveMeter(pid, this.me(), id, parse(MeterIn, b)); }
  @Get('meters/:id/readings') @RequirePermission('utility.view', P)
  month(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Query('month') m: unknown) { return this.svc.month(pid, id, parse(monthOf, m)); }
  @Post('meters/:id/readings') @RequirePermission('utility.record', P)
  read(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.read(pid, this.me(), id, parse(ReadingIn, b)); }
  @Post('readings/:id/void') @HttpCode(200) @RequirePermission('utility.record', P)
  void(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.void(pid, this.me(), parse(uuid, id), parse(VoidIn, b)); }
  @Put('meters/:id/bills/:month') @RequirePermission('utility.setup', P)
  bill(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('month') m: string, @Body() b: unknown) { return this.svc.bill(pid, this.me(), id, parse(monthOf, m), parse(BillIn, b)); }
  @Delete('meters/:id/bills/:month') @RequirePermission('utility.setup', P)
  clearBill(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('month') m: string) { return this.svc.bill(pid, this.me(), id, parse(monthOf, m), null); }
}
