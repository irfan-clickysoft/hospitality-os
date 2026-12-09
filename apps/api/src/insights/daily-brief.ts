import { Controller, Get, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { RequirePermission } from '../authz/decorators.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { addDays } from './util.js';

const money = (minor: string | bigint | number, cur: string) => { const v = BigInt(minor); const whole = (v < 0n ? -v : v) / 100n; return `${v < 0n ? '-' : ''}${cur} ${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`; };
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '–');
const METHOD: Record<string, string> = { CASH: 'Cash', CARD: 'Card', BANK_TRANSFER: 'Bank transfer', EASYPAISA: 'Easypaisa', JAZZCASH: 'JazzCash', ONLINE: 'Online' };
const longDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

/** The owners' summary of a business day that has just closed: plain figures in the email itself, so it can be read on a phone without signing in. */
@Injectable()
export class DailyBriefService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(MailService) private readonly mail: MailService) {}

  /** The people who receive it: active owners (Group Owner at the whole business) who have an email address. */
  private async owners() {
    return this.tdb.tx(async (trx) => (await sql<{ id: string; email: string; name: string }>`
      SELECT DISTINCT u.id, u.email, u.full_name AS name FROM staff_user u JOIN role_assignment a ON a.tenant_id = u.tenant_id AND a.user_id = u.id
      JOIN role r ON r.tenant_id = a.tenant_id AND r.id = a.role_id
      WHERE u.status = 'ACTIVE' AND u.email IS NOT NULL AND r.key = 'group_owner' AND a.scope_type = 'TENANT' AND (a.valid_to IS NULL OR a.valid_to > now()) ORDER BY u.full_name`.execute(trx)).rows);
  }

  async build(propertyId: string, closed: string) {
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId;
      const p = (await sql<{ name: string; currency: string; timezone: string; business_date: string }>`SELECT name, currency, timezone, business_date::text AS business_date FROM property WHERE tenant_id = ${t} AND id = ${propertyId}`.execute(trx)).rows[0]!;
      const cur = p.currency; const mtd = `${closed.slice(0, 8)}01`; const next = addDays(closed, 1);
      const win = async (from: string, to: string) => {
        const x = (await sql<Record<string, any>>`SELECT
          (SELECT count(*) FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id WHERE n.tenant_id = ${t} AND n.property_id = ${propertyId} AND n.business_date BETWEEN ${from}::date AND ${to}::date AND l.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT'))::int AS sold,
          (SELECT coalesce(sum(n.total_minor), 0) FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id WHERE n.tenant_id = ${t} AND n.property_id = ${propertyId} AND n.business_date BETWEEN ${from}::date AND ${to}::date AND l.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT'))::text AS rev,
          (SELECT count(*) FROM room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'ACTIVE')::int AS rooms,
          (SELECT coalesce(sum(least(b.end_date, ${to}::date + 1) - greatest(b.start_date, ${from}::date)), 0) FROM room_block b WHERE b.tenant_id = ${t} AND b.property_id = ${propertyId} AND b.cancelled_at IS NULL AND b.start_date <= ${to}::date AND b.end_date > ${from}::date)::int AS blocked`.execute(trx)).rows[0]!;
        const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
        return { sold: x.sold as number, rev: BigInt(x.rev), sell: Math.max(0, x.rooms * days - x.blocked) };
      };
      const [d, m] = [await win(closed, closed), await win(mtd, closed)];
      const q = (await sql<Record<string, any>>`SELECT
        (SELECT coalesce(sum(p.amount_minor), 0) FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id WHERE p.tenant_id = ${t} AND p.property_id = ${propertyId} AND p.posting_type = 'CHARGE' AND p.txn_code = 'FNB' AND f.folio_type <> 'HOUSE' AND p.business_date = ${closed}::date)::text AS fnb,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND arrival = ${closed}::date AND status IN ('CHECKED_IN','CHECKED_OUT'))::int AS arrived,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND departure = ${closed}::date AND status = 'CHECKED_OUT')::int AS departed,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND arrival = ${closed}::date AND status = 'NO_SHOW')::int AS noshow,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND arrival = ${closed}::date AND status = 'CANCELLED')::int AS cancelled,
        (SELECT count(*) FROM reservation WHERE tenant_id = ${t} AND property_id = ${propertyId} AND (created_at AT TIME ZONE ${p.timezone})::date = ${closed}::date)::int AS booked,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'CHECKED_IN')::int AS inhouse,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'CONFIRMED' AND arrival = ${next}::date)::int AS arr_next,
        (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'CHECKED_IN' AND departure = ${next}::date)::int AS dep_next,
        (SELECT coalesce(sum(f.balance_minor), 0) FROM folio f WHERE f.tenant_id = ${t} AND f.property_id = ${propertyId} AND f.status = 'OPEN' AND f.folio_type = 'GUEST' AND f.balance_minor > 0)::text AS owing,
        (SELECT count(*) FROM guest_request WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'NEW')::int AS requests,
        (SELECT count(*) FROM payment WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'PENDING_VERIFICATION')::int AS to_verify,
        (SELECT count(*) FROM work_order WHERE tenant_id = ${t} AND property_id = ${propertyId} AND priority = 1 AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','WAITING'))::int AS urgent`.execute(trx)).rows[0]!;
      const pay = (await sql<{ method: string; net: string }>`SELECT method, sum(CASE WHEN kind = 'REFUND' THEN -amount_minor ELSE amount_minor END)::text AS net FROM payment
        WHERE tenant_id = ${t} AND property_id = ${propertyId} AND status = 'CAPTURED' AND business_date = ${closed}::date GROUP BY method ORDER BY method`.execute(trx)).rows;
      const collected = pay.reduce((s, r) => s + BigInt(r.net), 0n);
      const adr = (w: { sold: number; rev: bigint }) => (w.sold ? (w.rev / BigInt(w.sold)).toString() : '0');
      const lines = [
        `${p.name}: ${longDate(closed)}`, 'The business day has closed.', '',
        'TODAY',
        `  Rooms sold: ${d.sold} of ${d.sell} (${pct(d.sold, d.sell)} occupancy)`,
        `  Room revenue: ${money(d.rev, cur)} (average ${money(adr(d), cur)} a room, before tax)`,
        ...(BigInt(q.fnb) > 0n ? [`  Food and beverage charged: ${money(q.fnb, cur)}`] : []),
        `  Money collected: ${money(collected, cur)}${pay.length ? ` (${pay.map((r) => `${METHOD[r.method] ?? r.method} ${money(r.net, cur)}`).join(', ')})` : ''}`,
        `  Arrived: ${q.arrived}   Left: ${q.departed}   No-shows: ${q.noshow}   Cancelled: ${q.cancelled}   New bookings made: ${q.booked}`, '',
        'MONTH SO FAR',
        `  Rooms sold: ${m.sold} of ${m.sell} (${pct(m.sold, m.sell)} occupancy)`,
        `  Room revenue: ${money(m.rev, cur)} (average ${money(adr(m), cur)} a room)`, '',
        'TOMORROW',
        `  Guests in the house tonight: ${q.inhouse} room(s)`,
        `  Arriving tomorrow: ${q.arr_next}   Leaving tomorrow: ${q.dep_next}`,
        `  Owed by guests still staying: ${money(q.owing, cur)}`,
      ];
      const watch: string[] = [];
      if (q.requests > 0) watch.push(`${q.requests} guest request(s) not yet answered`);
      if (q.to_verify > 0) watch.push(`${q.to_verify} transfer(s) waiting to be verified`);
      if (q.urgent > 0) watch.push(`${q.urgent} urgent repair(s) open`);
      lines.push('', 'NEEDS ATTENTION', ...(watch.length ? watch.map((w) => `  - ${w}`) : ['  Nothing waiting.']), '', `Open the system: ${(process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '')}`, 'This summary is figures from the hotel records at the time the day was closed.');
      return { subject: `Daily summary: ${p.name}: ${closed}`, text: lines.join('\n'), propertyName: p.name };
    });
  }

  /** Sends it to the owners. Once per property per day unless `force`; a failure here never undoes the day close. */
  async deliver(propertyId: string, closed: string, userId: string, force = false): Promise<{ status: 'SENT' | 'ALREADY' | 'OFF' | 'NO_OWNERS'; sent: number; failed: number }> {
    if (!this.mail.status().configured || process.env.DAILY_SUMMARY_EMAIL === '0') return { status: 'OFF', sent: 0, failed: 0 };
    const owners = await this.owners(); if (!owners.length) return { status: 'NO_OWNERS', sent: 0, failed: 0 };
    const t = currentTenant().tenantId;
    const id = await this.tdb.tx(async (trx) => {
      const row = await sql<{ id: string }>`INSERT INTO daily_brief (tenant_id, property_id, for_date) VALUES (${t}, ${propertyId}, ${closed}::date) ON CONFLICT (tenant_id, property_id, for_date) DO NOTHING RETURNING id`.execute(trx);
      if (row.rows[0]) return row.rows[0].id;
      if (!force) return null;
      return (await sql<{ id: string }>`SELECT id FROM daily_brief WHERE tenant_id = ${t} AND property_id = ${propertyId} AND for_date = ${closed}::date`.execute(trx)).rows[0]!.id;
    });
    if (!id) return { status: 'ALREADY', sent: 0, failed: 0 };
    const b = await this.build(propertyId, closed); let sent = 0, failed = 0;
    for (const o of owners) { try { await this.mail.send(propertyId, userId, { purpose: 'BRIEF', refId: id, to: o.email.toLowerCase(), subject: b.subject, text: b.text }); sent++; } catch { failed++; } }
    await this.tdb.tx((trx) => sql`UPDATE daily_brief SET sent = ${sent}, failed = ${failed} WHERE tenant_id = ${t} AND id = ${id}`.execute(trx));
    return { status: 'SENT', sent, failed };
  }

  /** Called by the night audit once a day has closed. Never throws. */
  async onDayClosed(propertyId: string, closed: string, userId: string) { try { return await this.deliver(propertyId, closed, userId); } catch { return null; } }

  async preview(propertyId: string, date: string | undefined) {
    const closed = date ?? addDays((await this.tdb.tx((trx) => sql<{ d: string }>`SELECT business_date::text AS d FROM property WHERE tenant_id = ${currentTenant().tenantId} AND id = ${propertyId}`.execute(trx))).rows[0]!.d, -1);
    const b = await this.build(propertyId, closed);
    return { date: closed, subject: b.subject, text: b.text, recipients: (await this.owners()).map((o) => ({ name: o.name, email: o.email })), emailOn: this.mail.status().configured };
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
@Controller('v1/properties/:propertyId/daily-summary')
export class DailyBriefController {
  constructor(@Inject(DailyBriefService) private readonly svc: DailyBriefService) {}
  @Get() @RequirePermission('management.view', P)
  preview(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('date') date?: string) { return this.svc.preview(pid, date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined); }
  @Post('send') @RequirePermission('management.view', P)
  async send(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Query('date') date?: string) {
    const p = await this.svc.preview(pid, date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined);
    return this.svc.deliver(pid, p.date, currentTenant().actorId!, true);
  }
}
