import { Controller, Get, HttpCode, Inject, Injectable, Logger, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { DB_ADMIN } from '../db/db.module.js';
import { FolioService } from '../folio/folio.service.js';
import { openRejections } from '../folio/open-rejections.js';
import { requestNeeded } from '../guest-portal/request-needed.js';
import { InventoryService } from '../inventory/inventory.service.js';
import { MailService } from '../mail/mail.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { addDays } from './util.js';
import { BriefingService, type Brief, type Line } from './briefing.js';
import { sayBrief } from './briefing-text.js';
import type { Kysely } from 'kysely';
import type { DB } from '@hos/db';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const num = (v: unknown) => Number(v ?? 0);
const money = (minor: string | bigint | number, cur: string) => { const v = BigInt(minor); const whole = (v < 0n ? -v : v) / 100n; return `${v < 0n ? '-' : ''}${cur} ${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`; };
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 1000) / 10}%` : '–');
const longDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
const clock = (iso: string | Date, tz: string) => new Intl.DateTimeFormat('en-GB', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: tz }).format(new Date(iso)).toLowerCase();
const METHOD: Record<string, string> = { CASH: 'Cash', CARD_SLIP: 'Card', BANK_TRANSFER: 'Bank transfer', WALLET: 'Wallet' };

export interface BranchDigest {
  id: string; name: string; code: string; currency: string; tz: string;
  closed: { at: string; by: string } | null;
  day: { sold: number; sell: number; rev: bigint; fnb: bigint; collected: bigint; byMethod: Array<{ method: string; net: bigint }>; arrived: number; departed: number; noShows: number; cancelled: number; booked: number };
  mtd: { sold: number; sell: number; rev: bigint };
  past: Array<{ date: string; rev: bigint; sold: number }>;
  ahead: Array<{ date: string; rev: bigint; sold: number }>;
  rooms: number;
  tomorrow: { arrivals: number; departures: number; inHouse: number; sold: number; rev: bigint };
  open: string[];       // what has not been done at this branch
}
export interface Digest { date: string; tomorrow: string; branches: BranchDigest[]; business: string[]; allClosed: boolean; currency: string; /** The morning account (briefing.ts); none when it could not be written, which never holds the email back. */ brief: Brief | null }

/** One email for the owners covering every branch: what happened, who closed the night and when, what is still undone, and what is booked for tomorrow and the week ahead. */
@Injectable()
export class OwnerDigestService {
  private readonly log = new Logger('OwnerDigest');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(MailService) private readonly mail: MailService, @Inject(CLOCK) private readonly clk: ClockLike, @Inject(FolioService) private readonly folios: FolioService, @Inject(InventoryService) private readonly inv: InventoryService, @Inject(BriefingService) private readonly briefing: BriefingService) {}

  private async owners() {
    return this.tdb.tx(async (trx) => (await sql<{ id: string; email: string; name: string }>`
      SELECT DISTINCT u.id, u.email, u.full_name AS name FROM staff_user u JOIN role_assignment a ON a.tenant_id = u.tenant_id AND a.user_id = u.id
      JOIN role r ON r.tenant_id = a.tenant_id AND r.id = a.role_id
      WHERE u.status = 'ACTIVE' AND u.email IS NOT NULL AND r.key = 'group_owner' AND a.scope_type = 'TENANT' AND (a.valid_to IS NULL OR a.valid_to > now()) ORDER BY u.full_name`.execute(trx)).rows);
  }

  /** Every figure the email shows, for the business day `date`. */
  async gather(date: string): Promise<Digest> {
    const brief = await this.tdb.tx((trx) => this.briefing.forOwners(trx, date)).catch((e: Error) => { this.log.warn(`the account of ${date} was not written: ${e.message}`); return null; });
    return this.tdb.tx(async (trx) => {
      const t = currentTenant().tenantId; const tomorrow = addDays(date, 1); const mtd = `${date.slice(0, 8)}01`; const back = addDays(date, -6); const fwd = addDays(date, 7);
      const props = (await sql<{ id: string; code: string; name: string; currency: string; timezone: string; bd: string }>`SELECT id, code, name, currency, timezone, business_date::text AS bd FROM property WHERE tenant_id = ${t} AND status = 'LIVE' ORDER BY name`.execute(trx)).rows;
      // up to the day the email is about, only guests who stayed count, as in the day review; after it, what is booked
      const stayed = sql`(l.status IN ('CHECKED_IN','CHECKED_OUT') OR (l.status = 'CONFIRMED' AND n.business_date > ${date}::date))`;
      const branches: BranchDigest[] = [];
      for (const p of props) {
        const P = p.id;
        const win = async (from: string, to: string) => { const x = (await sql<Record<string, any>>`SELECT
            (SELECT count(*) FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id WHERE n.tenant_id = ${t} AND n.property_id = ${P} AND n.business_date BETWEEN ${from}::date AND ${to}::date AND ${stayed})::int AS sold,
            (SELECT coalesce(sum(n.total_minor), 0) FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id WHERE n.tenant_id = ${t} AND n.property_id = ${P} AND n.business_date BETWEEN ${from}::date AND ${to}::date AND ${stayed})::text AS rev,
            (SELECT count(*) FROM room WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'ACTIVE')::int AS rooms,
            (SELECT coalesce(sum(least(b.end_date, ${to}::date + 1) - greatest(b.start_date, ${from}::date)), 0) FROM room_block b WHERE b.tenant_id = ${t} AND b.property_id = ${P} AND b.cancelled_at IS NULL AND b.start_date <= ${to}::date AND b.end_date > ${from}::date)::int AS blocked`.execute(trx)).rows[0]!;
          const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;
          return { sold: x.sold as number, rev: BigInt(x.rev), rooms: x.rooms as number, sell: Math.max(0, x.rooms * days - x.blocked) }; };
        const perDay = async (from: string, to: string) => (await sql<{ d: string; sold: number; rev: string }>`SELECT n.business_date::text AS d, count(*)::int AS sold, coalesce(sum(n.total_minor), 0)::text AS rev FROM stay_night n JOIN reservation_room l ON l.id = n.reservation_room_id
            WHERE n.tenant_id = ${t} AND n.property_id = ${P} AND n.business_date BETWEEN ${from}::date AND ${to}::date AND ${stayed} GROUP BY 1`.execute(trx)).rows;
        const fill = (from: string, to: string, rows: Array<{ d: string; sold: number; rev: string }>) => { const out = []; for (let d = from; d <= to; d = addDays(d, 1)) { const r = rows.find((x) => x.d === d); out.push({ date: d, rev: BigInt(r?.rev ?? 0), sold: r?.sold ?? 0 }); } return out; };
        const [day, m] = [await win(date, date), await win(mtd, date)];
        const q = (await sql<Record<string, any>>`SELECT
          (SELECT coalesce(sum(p.amount_minor), 0) FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id WHERE p.tenant_id = ${t} AND p.property_id = ${P} AND p.posting_type = 'CHARGE' AND p.txn_code = 'FNB' AND f.folio_type <> 'HOUSE' AND p.business_date = ${date}::date)::text AS fnb,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND arrival = ${date}::date AND status IN ('CHECKED_IN','CHECKED_OUT'))::int AS arrived,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND departure = ${date}::date AND status = 'CHECKED_OUT')::int AS departed,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND arrival = ${date}::date AND status = 'NO_SHOW')::int AS noshow,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND arrival = ${date}::date AND status = 'CANCELLED')::int AS cancelled,
          (SELECT count(*) FROM reservation WHERE tenant_id = ${t} AND property_id = ${P} AND (created_at AT TIME ZONE ${p.timezone})::date = ${date}::date)::int AS booked,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'CONFIRMED' AND arrival = ${tomorrow}::date)::int AS arr_next,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND status IN ('CHECKED_IN','CONFIRMED') AND departure = ${tomorrow}::date)::int AS dep_next,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'CHECKED_IN')::int AS inhouse,
          (SELECT count(*) FROM cashier_session WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'OPEN')::int AS open_sessions,
          (SELECT count(*) FROM payment WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'PENDING_VERIFICATION')::int AS to_verify,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'CHECKED_IN' AND departure <= ${p.bd}::date)::int AS overdue,
          (SELECT count(*) FROM reservation_room WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'CONFIRMED' AND arrival < ${p.bd}::date)::int AS late_arrivals,
          (SELECT count(*) FROM guest_request q JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id WHERE q.tenant_id = ${t} AND q.property_id = ${P} AND q.status = 'NEW' AND ${requestNeeded(p.bd)})::int AS requests,
          (SELECT count(*) FROM work_order WHERE tenant_id = ${t} AND property_id = ${P} AND priority = 1 AND status IN ('OPEN','ASSIGNED','IN_PROGRESS','WAITING'))::int AS urgent,
          (SELECT coalesce(sum(f.balance_minor), 0) FROM folio f WHERE f.tenant_id = ${t} AND f.property_id = ${P} AND f.status = 'OPEN' AND f.folio_type IN ('GUEST','WINDOW') AND f.balance_minor > 0)::text AS owing`.execute(trx)).rows[0]!;
        const pay = (await sql<{ method: string; net: string }>`SELECT method, sum(CASE WHEN kind = 'REFUND' THEN -amount_minor ELSE amount_minor END)::text AS net FROM payment WHERE tenant_id = ${t} AND property_id = ${P} AND status = 'CAPTURED' AND business_date = ${date}::date GROUP BY method ORDER BY method`.execute(trx)).rows;
        const run = (await sql<{ completed_at: Date; by: string }>`SELECT r.completed_at, CASE WHEN r.mode = 'AUTO' THEN 'the automatic run' ELSE u.full_name END AS by FROM night_audit_run r JOIN staff_user u ON u.tenant_id = r.tenant_id AND u.id = r.started_by WHERE r.tenant_id = ${t} AND r.property_id = ${P} AND r.business_date = ${date}::date AND r.status = 'COMPLETED' ORDER BY r.completed_at DESC LIMIT 1`.execute(trx)).rows[0];
        const past = fill(back, date, await perDay(back, date)); const ahead = fill(tomorrow, fwd, await perDay(tomorrow, fwd));
        const tom = ahead[0]!; const rooms = day.rooms;
        const rejected = (await openRejections(trx, this.folios, P, sql`p.verified_at >= (${p.bd}::date - 7)`)).length;
        const open: string[] = [];
        if (!run) open.push('The night has not been closed yet.');
        if (q.open_sessions > 0) open.push(`${q.open_sessions} cashier drawer(s) still open`);
        if (q.to_verify > 0) open.push(`${q.to_verify} bank transfer(s) waiting to be verified`);
        if (rejected > 0) open.push(`${rejected} payment(s) rejected by finance, with no correct payment recorded since`);
        if (q.overdue > 0) open.push(`${q.overdue} guest(s) past their departure date and still checked in`);
        if (q.late_arrivals > 0) open.push(`${q.late_arrivals} booking(s) past their arrival date, neither arrived nor marked no-show`);
        if (q.requests > 0) open.push(`${q.requests} guest request(s) not answered`);
        if (q.urgent > 0) open.push(`${q.urgent} urgent repair(s) open`);
        const counts = await this.inv.countProblems(trx, P), off = new Set([...counts.wrong, ...counts.outside].map((x) => `${x.date} ${x.roomTypeId}`)).size;
        if (off > 0) open.push(`${off} night(s) where the room count does not agree with the bookings. A room could be sold twice: see Setup check`);
        if (BigInt(q.owing) > 0n) open.push(`${money(q.owing, p.currency)} owed by guests still staying`);
        branches.push({ id: P, name: p.name, code: p.code, currency: p.currency, tz: p.timezone, closed: run ? { at: new Date(run.completed_at).toISOString(), by: run.by } : null,
          day: { sold: day.sold, sell: day.sell, rev: day.rev, fnb: BigInt(q.fnb), collected: pay.reduce((s, r) => s + BigInt(r.net), 0n), byMethod: pay.map((r) => ({ method: r.method, net: BigInt(r.net) })), arrived: q.arrived, departed: q.departed, noShows: q.noshow, cancelled: q.cancelled, booked: q.booked },
          mtd: { sold: m.sold, sell: m.sell, rev: m.rev }, past, ahead, rooms, tomorrow: { arrivals: q.arr_next, departures: q.dep_next, inHouse: q.inhouse, sold: tom.sold, rev: tom.rev }, open });
      }
      const business: string[] = [];
      const v = num((await sql<{ n: number }>`SELECT count(*)::int AS n FROM voucher WHERE tenant_id = ${t} AND status = 'SUBMITTED'`.execute(trx)).rows[0]?.n); if (v > 0) business.push(`${v} finance voucher(s) waiting for approval`);
      const c = num((await sql<{ n: number }>`SELECT count(*)::int AS n FROM cash_closing WHERE tenant_id = ${t} AND status = 'PENDING_APPROVAL'`.execute(trx)).rows[0]?.n); if (c > 0) business.push(`${c} cash difference(s) waiting for approval`);
      const s = (await sql<{ f: string | null }>`SELECT pms_posting_from::text AS f FROM gl_settings WHERE tenant_id = ${t} LIMIT 1`.execute(trx)).rows[0];
      if (!s?.f) business.push('Automatic posting to the finance books is OFF: sales and payments are not reaching Finance (Finance, PMS posting).');
      return { date, tomorrow, branches, business, allClosed: branches.length > 0 && branches.every((b) => !!b.closed), currency: branches[0]?.currency ?? 'PKR', brief };
    });
  }

  // ───────────── the email ─────────────
  private bars(title: string, days: Array<{ label: string; parts: Array<{ v: number; color: string }>; note: string }>, legend: Array<{ name: string; color: string }>) {
    const max = Math.max(1, ...days.map((d) => d.parts.reduce((s, p) => s + p.v, 0)));
    const rows = days.map((d) => { const tot = d.parts.reduce((s, p) => s + p.v, 0); return `<tr><td style="padding:3px 8px 3px 0;font-size:12px;color:#475569;white-space:nowrap">${esc(d.label)}</td><td style="width:100%;padding:3px 0"><table role="presentation" cellspacing="0" cellpadding="0" style="width:${Math.max(2, Math.round((tot / max) * 100))}%;border-collapse:collapse"><tr>${d.parts.filter((p) => p.v > 0).map((p) => `<td style="height:16px;background:${p.color};width:${Math.round((p.v / (tot || 1)) * 100)}%;font-size:1px;line-height:16px">&nbsp;</td>`).join('') || '<td style="height:16px;background:#e2e8f0;font-size:1px">&nbsp;</td>'}</tr></table></td><td style="padding:3px 0 3px 8px;font-size:12px;color:#0f172a;white-space:nowrap;text-align:right">${esc(d.note)}</td></tr>`; }).join('');
    return `<h3 style="margin:22px 0 6px;font-size:15px;color:#0f172a">${esc(title)}</h3><table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse">${rows}</table>
      <p style="margin:6px 0 0;font-size:11px;color:#64748b">${legend.map((l) => `<span style="display:inline-block;width:10px;height:10px;background:${l.color};margin-right:4px"></span>${esc(l.name)}&nbsp;&nbsp;`).join('')}</p>`;
  }
  /** The morning account: first what stands out, then each branch in a few sentences, every one opening the figures it comes from. */
  private account(b: Brief | null, link: string): string {
    if (!b?.branches.length) return '';
    const say = (l: Line, cur: string, color: string) => { const s = esc(sayBrief(l.parts, cur)); return link ? `<a href="${esc(`${link}/#${l.link}`)}" style="color:${color};text-decoration:underline;text-decoration-color:#cbd5e1">${s}</a>` : s; };
    const alerts = b.branches.flatMap((x) => x.alerts.map((l) => `<li style="margin:4px 0"><strong>${esc(x.name)}:</strong> ${say(l, x.currency, l.tone === 'GOOD' ? '#15803d' : '#b91c1c')}</li>`));
    return `<h3 style="margin:20px 0 6px;font-size:15px">What changed</h3>${b.all ? `<p style="margin:0 0 8px;font-size:13px;line-height:1.5">${say(b.all, b.branches[0]!.currency, '#0f172a')}</p>` : ''}
${alerts.length ? `<p style="margin:0 0 2px;font-size:13px"><strong>What stands out</strong></p><ul style="margin:0 0 10px;padding-left:20px;font-size:13px;line-height:1.5">${alerts.join('')}</ul>` : ''}
${b.branches.filter((x) => x.lines.length).map((x) => `<p style="margin:0 0 8px;font-size:13px;line-height:1.5"><strong>${esc(x.name)}.</strong> ${x.lines.map((l) => say(l, x.currency, '#0f172a')).join(' ')}</p>`).join('')}
${link ? '<p style="margin:0;font-size:11px;color:#64748b">Each sentence opens the figures it comes from.</p>' : ''}`;
  }
  private accountText(b: Brief | null, link: string): string[] {
    if (!b?.branches.length) return [];
    const say = (l: Line, cur: string) => `${sayBrief(l.parts, cur)}${link ? `\n    ${link}/#${l.link}` : ''}`; const alerts = b.branches.flatMap((x) => x.alerts.map((l) => `  - ${x.name}: ${say(l, x.currency)}`));
    return ['', 'WHAT CHANGED', ...(b.all ? [`  ${say(b.all, b.branches[0]!.currency)}`] : []), ...(alerts.length ? ['  What stands out:', ...alerts] : []), ...b.branches.filter((x) => x.lines.length).flatMap((x) => [`  ${x.name}:`, ...x.lines.map((l) => `  - ${say(l, x.currency)}`)])];
  }
  html(d: Digest, business: string, link: string): string {
    const cur = d.currency; const COLORS = ['#0f766e', '#2563eb', '#d97706', '#7c3aed']; const bs = d.branches;
    const sum = (f: (b: BranchDigest) => bigint) => bs.reduce((s, b) => s + f(b), 0n); const sumN = (f: (b: BranchDigest) => number) => bs.reduce((s, b) => s + f(b), 0);
    const kpi = (label: string, value: string, sub = '') => `<td style="padding:10px 12px;background:#f1f5f9;border-radius:6px;width:25%;vertical-align:top"><div style="font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#64748b">${esc(label)}</div><div style="font-size:18px;font-weight:700;color:#0f172a;margin-top:2px">${esc(value)}</div><div style="font-size:11px;color:#64748b">${esc(sub)}</div></td>`;
    const tzOf = (b: BranchDigest) => b.tz;
    const status = bs.map((b) => `<tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0"><strong>${esc(b.name)}</strong></td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;color:${b.closed ? '#15803d' : '#b91c1c'}">${b.closed ? `&#10003; Night closed at ${esc(clock(b.closed.at, tzOf(b)))} by ${esc(b.closed.by)}` : '&#9888; Night NOT closed yet'}</td></tr>`).join('');
    const branchRows = bs.map((b) => `<tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0"><strong>${esc(b.name)}</strong></td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${b.day.sold}/${b.day.sell} (${pct(b.day.sold, b.day.sell)})</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(money(b.day.rev, b.currency))}</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(money(b.day.collected, b.currency))}</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(money(b.mtd.rev, b.currency))}</td></tr>`).join('');
    const todo = [...bs.flatMap((b) => b.open.map((o) => `<li style="margin:3px 0"><strong>${esc(b.name)}:</strong> ${esc(o)}</li>`)), ...d.business.map((o) => `<li style="margin:3px 0"><strong>Finance:</strong> ${esc(o)}</li>`)];
    const tomorrowRows = bs.map((b) => `<tr><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0"><strong>${esc(b.name)}</strong></td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${b.tomorrow.arrivals}</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${b.tomorrow.departures}</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${b.tomorrow.sold}/${b.rooms} (${pct(b.tomorrow.sold, b.rooms)})</td><td style="padding:6px 8px;border-bottom:1px solid #e2e8f0;text-align:right">${esc(money(b.tomorrow.rev, b.currency))}</td></tr>`).join('');
    const weekRev = bs.reduce((s, b) => s + b.ahead.reduce((x, a) => x + a.rev, 0n), 0n); const weekNights = bs.reduce((s, b) => s + b.ahead.reduce((x, a) => x + a.sold, 0), 0); const weekCap = bs.reduce((s, b) => s + b.rooms * 7, 0);
    const days7 = (key: 'past' | 'ahead') => bs[0]![key].map((_, i) => ({ label: shortDay(bs[0]![key][i]!.date), parts: bs.map((b, k) => ({ v: Number(b[key][i]!.rev / 100n), color: COLORS[k % COLORS.length]! })), note: money(bs.reduce((s, b) => s + b[key][i]!.rev, 0n), cur) }));
    const legend = bs.map((b, k) => ({ name: b.name, color: COLORS[k % COLORS.length]! }));
    const th = (s: string, r = false) => `<th style="padding:6px 8px;text-align:${r ? 'right' : 'left'};font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:#64748b;border-bottom:2px solid #cbd5e1">${s}</th>`;
    return `<!doctype html><html><body style="margin:0;background:#e2e8f0;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#0f172a">
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%"><tr><td align="center" style="padding:16px 8px">
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;max-width:680px;background:#ffffff;border-radius:10px;overflow:hidden">
<tr><td style="background:#0f766e;color:#ffffff;padding:18px 22px"><div style="font-size:12px;letter-spacing:.06em;text-transform:uppercase;opacity:.85">${esc(business)} · Daily summary</div><div style="font-size:22px;font-weight:700;margin-top:2px">${esc(longDate(d.date))}</div>
<div style="font-size:13px;margin-top:4px;opacity:.9">${d.allClosed ? 'All branches have closed the night.' : `&#9888; ${bs.filter((b) => !b.closed).map((b) => esc(b.name)).join(', ')} ${bs.filter((b) => !b.closed).length === 1 ? 'has' : 'have'} not closed the night.`}</div></td></tr>
<tr><td style="padding:18px 22px">
<table role="presentation" cellspacing="6" cellpadding="0" style="width:100%;border-collapse:separate"><tr>${kpi('Room revenue', money(sum((b) => b.day.rev), cur), 'before tax')}${kpi('Collected', money(sum((b) => b.day.collected), cur), 'net of refunds')}${kpi('Occupancy', pct(sumN((b) => b.day.sold), sumN((b) => b.day.sell)), `${sumN((b) => b.day.sold)} of ${sumN((b) => b.day.sell)} rooms`)}${kpi('Month so far', money(sum((b) => b.mtd.rev), cur), pct(sumN((b) => b.mtd.sold), sumN((b) => b.mtd.sell)) + ' occupancy')}</tr></table>
${this.account(d.brief, link)}
<h3 style="margin:20px 0 6px;font-size:15px">Night closed</h3><table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px">${status}</table>
<h3 style="margin:22px 0 6px;font-size:15px;color:${todo.length ? '#b91c1c' : '#15803d'}">${todo.length ? 'Not done yet: needs attention' : 'Nothing left undone'}</h3>
${todo.length ? `<ul style="margin:0;padding-left:20px;font-size:13px">${todo.join('')}</ul>` : '<p style="margin:0;font-size:13px;color:#475569">Every branch has closed its night and nothing is waiting.</p>'}
<h3 style="margin:22px 0 6px;font-size:15px">The day, branch by branch</h3>
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px"><tr>${th('Branch')}${th('Rooms sold', true)}${th('Room revenue', true)}${th('Collected', true)}${th('Month so far', true)}</tr>${branchRows}
<tr><td style="padding:6px 8px"><strong>All branches</strong></td><td style="padding:6px 8px;text-align:right"><strong>${sumN((b) => b.day.sold)}/${sumN((b) => b.day.sell)}</strong></td><td style="padding:6px 8px;text-align:right"><strong>${esc(money(sum((b) => b.day.rev), cur))}</strong></td><td style="padding:6px 8px;text-align:right"><strong>${esc(money(sum((b) => b.day.collected), cur))}</strong></td><td style="padding:6px 8px;text-align:right"><strong>${esc(money(sum((b) => b.mtd.rev), cur))}</strong></td></tr></table>
<p style="font-size:12px;color:#475569;margin:8px 0 0">Arrived ${sumN((b) => b.day.arrived)} · Left ${sumN((b) => b.day.departed)} · No-shows ${sumN((b) => b.day.noShows)} · Cancelled ${sumN((b) => b.day.cancelled)} · New bookings made ${sumN((b) => b.day.booked)}${sum((b) => b.day.fnb) > 0n ? ` · Food and beverage ${esc(money(sum((b) => b.day.fnb), cur))}` : ''}</p>
${this.bars('Room revenue: the last 7 days', days7('past'), legend)}
<h3 style="margin:24px 0 6px;font-size:15px">Tomorrow (${esc(longDate(d.tomorrow))})</h3>
<table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;font-size:13px"><tr>${th('Branch')}${th('Arriving', true)}${th('Leaving', true)}${th('Rooms booked', true)}${th('Booked revenue', true)}</tr>${tomorrowRows}</table>
<h3 style="margin:24px 0 2px;font-size:15px">The week ahead</h3>
<p style="font-size:13px;color:#475569;margin:0">Already booked for the next 7 nights: <strong>${weekNights}</strong> room-nights of ${weekCap} (${pct(weekNights, weekCap)}), room revenue <strong>${esc(money(weekRev, cur))}</strong>.</p>
${this.bars('Booked room revenue: the next 7 days', days7('ahead'), legend)}
${link ? `<p style="margin:26px 0 0"><a href="${esc(link)}" style="display:inline-block;background:#0f766e;color:#ffffff;text-decoration:none;padding:10px 16px;border-radius:6px;font-size:14px">Open Stay360</a></p>` : ''}
<p style="margin:18px 0 0;font-size:11px;color:#94a3b8">Figures come from the hotel's records when this email was prepared. Booked revenue is room revenue before tax for nights already booked; it will change as bookings are made, changed or cancelled.</p>
</td></tr></table></td></tr></table></body></html>`;
  }
  text(d: Digest, business: string, link: string): string {
    const cur = d.currency; const bs = d.branches; const sum = (f: (b: BranchDigest) => bigint) => bs.reduce((s, b) => s + f(b), 0n); const sumN = (f: (b: BranchDigest) => number) => bs.reduce((s, b) => s + f(b), 0);
    const L: string[] = [`${business}: daily summary for ${longDate(d.date)}`, d.allClosed ? 'All branches have closed the night.' : `NOT CLOSED: ${bs.filter((b) => !b.closed).map((b) => b.name).join(', ')}`, ...this.accountText(d.brief, link), ''];
    L.push('NIGHT CLOSED'); for (const b of bs) L.push(`  ${b.name}: ${b.closed ? `closed at ${clock(b.closed.at, b.tz)} by ${b.closed.by}` : 'NOT CLOSED YET'}`);
    const todo = [...bs.flatMap((b) => b.open.map((o) => `${b.name}: ${o}`)), ...d.business.map((o) => `Finance: ${o}`)];
    L.push('', todo.length ? 'NOT DONE YET' : 'NOTHING LEFT UNDONE', ...todo.map((x) => `  - ${x}`));
    L.push('', 'THE DAY', ...bs.map((b) => `  ${b.name}: ${b.day.sold}/${b.day.sell} rooms (${pct(b.day.sold, b.day.sell)}), room revenue ${money(b.day.rev, b.currency)}, collected ${money(b.day.collected, b.currency)}, month so far ${money(b.mtd.rev, b.currency)}`),
      `  ALL: ${sumN((b) => b.day.sold)}/${sumN((b) => b.day.sell)} rooms (${pct(sumN((b) => b.day.sold), sumN((b) => b.day.sell))}), room revenue ${money(sum((b) => b.day.rev), cur)}, collected ${money(sum((b) => b.day.collected), cur)}`,
      `  Arrived ${sumN((b) => b.day.arrived)}, left ${sumN((b) => b.day.departed)}, no-shows ${sumN((b) => b.day.noShows)}, cancelled ${sumN((b) => b.day.cancelled)}, new bookings ${sumN((b) => b.day.booked)}`);
    L.push('', `TOMORROW (${longDate(d.tomorrow)})`, ...bs.map((b) => `  ${b.name}: arriving ${b.tomorrow.arrivals}, leaving ${b.tomorrow.departures}, rooms booked ${b.tomorrow.sold}/${b.rooms} (${pct(b.tomorrow.sold, b.rooms)}), booked revenue ${money(b.tomorrow.rev, b.currency)}`));
    L.push('', 'THE WEEK AHEAD (booked so far, room revenue before tax)');
    for (let i = 0; i < 7; i++) L.push(`  ${shortDay(bs[0]!.ahead[i]!.date)}: ${money(bs.reduce((s, b) => s + b.ahead[i]!.rev, 0n), cur)} · ${bs.reduce((s, b) => s + b.ahead[i]!.sold, 0)} rooms`);
    L.push('', 'ROOM REVENUE, LAST 7 DAYS'); for (let i = 0; i < 7; i++) L.push(`  ${shortDay(bs[0]!.past[i]!.date)}: ${money(bs.reduce((s, b) => s + b.past[i]!.rev, 0n), cur)}`);
    if (link) L.push('', `Open the system: ${link}`);
    return L.join('\n');
  }

  async preview(date: string | undefined) {
    const d = await this.gather(date ?? await this.defaultDate());
    const biz = await this.businessName(); const link = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
    return { date: d.date, subject: this.subject(d, biz), allClosed: d.allClosed, html: this.html(d, biz, link), text: this.text(d, biz, link), recipients: (await this.owners()).map((o) => ({ name: o.name, email: o.email })), emailOn: this.mail.status().configured };
  }
  private subject(d: Digest, biz: string) { return `${biz} · daily summary · ${d.date}${d.allClosed ? '' : ' · night not closed at ' + d.branches.filter((b) => !b.closed).map((b) => b.name.replace(/^Sunset BnB\s*/i, '')).join(', ')}`; }
  private async businessName() { return this.tdb.tx(async (trx) => (await sql<{ name: string }>`SELECT name FROM tenant WHERE id = ${currentTenant().tenantId}`.execute(trx)).rows[0]?.name ?? 'Hotel'); }
  /** The day most recently finished at the earliest branch: the one the owners should be told about. */
  private async defaultDate() { return this.tdb.tx(async (trx) => addDays((await sql<{ d: string }>`SELECT min(business_date)::text AS d FROM property WHERE tenant_id = ${currentTenant().tenantId} AND status = 'LIVE'`.execute(trx)).rows[0]?.d ?? new Date().toISOString().slice(0, 10), -1)); }

  /** Sends it to the owners once per day (unless `force`). `complete` records whether every branch had closed. */
  async deliver(date: string, userId: string, force = false): Promise<{ status: 'SENT' | 'ALREADY' | 'OFF' | 'NO_OWNERS' | 'NO_BRANCHES'; sent: number; failed: number; complete?: boolean }> {
    if (!this.mail.status().configured || process.env.DAILY_SUMMARY_EMAIL === '0') return { status: 'OFF', sent: 0, failed: 0 };
    const owners = await this.owners(); if (!owners.length) return { status: 'NO_OWNERS', sent: 0, failed: 0 };
    const d = await this.gather(date); if (!d.branches.length) return { status: 'NO_BRANCHES', sent: 0, failed: 0 };
    const t = currentTenant().tenantId;
    const id = await this.tdb.tx(async (trx) => {
      const row = await sql<{ id: string }>`INSERT INTO owner_digest (tenant_id, for_date, complete) VALUES (${t}, ${date}::date, ${d.allClosed}) ON CONFLICT (tenant_id, for_date) DO NOTHING RETURNING id`.execute(trx);
      if (row.rows[0]) return row.rows[0].id;
      if (!force) return null;
      return (await sql<{ id: string }>`SELECT id FROM owner_digest WHERE tenant_id = ${t} AND for_date = ${date}::date`.execute(trx)).rows[0]!.id;
    });
    if (!id) return { status: 'ALREADY', sent: 0, failed: 0 };
    const biz = await this.businessName(); const link = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
    const subject = this.subject(d, biz); const html = this.html(d, biz, link); const text = this.text(d, biz, link); let sent = 0, failed = 0;
    for (const o of owners) { try { await this.mail.send(d.branches[0]!.id, userId, { purpose: 'DIGEST', refId: id, to: o.email.toLowerCase(), subject, text, html }); sent++; } catch (e) { failed++; this.log.warn(`could not email ${o.email}: ${(e as Error).message}`); } }
    await this.tdb.tx((trx) => sql`UPDATE owner_digest SET sent = ${sent}, failed = ${failed}, complete = ${d.allClosed} WHERE tenant_id = ${t} AND id = ${id}`.execute(trx));
    return { status: 'SENT', sent, failed, complete: d.allClosed };
  }

  /** A branch has just closed its night: when it was the last one, the owners are told straight away. */
  async onBranchClosed(closedDate: string, userId: string) {
    try { const d = await this.gather(closedDate); if (!d.allClosed) return null; return await this.deliver(closedDate, userId); } catch (e) { this.log.warn(`daily summary not sent: ${(e as Error).message}`); return null; }
  }

  /** The morning round: if some branch never closed yesterday, the owners are told that, instead of hearing nothing. Safe to run often and from several servers (one row per day). */
  async sendDue(nowMs: number, userId: string): Promise<{ status: string } | null> {
    try {
      const tz = (await this.tdb.tx((trx) => sql<{ tz: string }>`SELECT timezone AS tz FROM property WHERE tenant_id = ${currentTenant().tenantId} AND status = 'LIVE' ORDER BY name LIMIT 1`.execute(trx))).rows[0]?.tz; if (!tz) return null;
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(new Date(nowMs)); const g = (k: string) => parts.find((x) => x.type === k)!.value;
      const today = `${g('year')}-${g('month')}-${g('day')}`; const hour = Number(g('hour')) % 24;
      if (hour < 8) return null;
      return await this.deliver(addDays(today, -1), userId);
    } catch (e) { this.log.warn(`morning summary not sent: ${(e as Error).message}`); return null; }
  }
}

/** For every business: the morning round of `sendDue`. A background job runs it every ten minutes (jobs/platform-jobs.ts); off with DIGEST_SCHEDULER=0. */
@Injectable()
export class OwnerDigestScheduler {
  private readonly log = new Logger('OwnerDigestScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(OwnerDigestService) private readonly svc: OwnerDigestService, @Inject(CLOCK) private readonly clk: ClockLike) {}
  async round() {
    try {
      const tenants = await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute();
      for (const t of tenants) {
        const owner = (await this.admin!.selectFrom('role_assignment as a').innerJoin('role as r', (j) => j.onRef('r.id', '=', 'a.role_id').onRef('r.tenant_id', '=', 'a.tenant_id')).innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'a.user_id').onRef('u.tenant_id', '=', 'a.tenant_id'))
          .select('u.id').where('a.tenant_id', '=', t.id).where('r.key', '=', 'group_owner').where('u.status', '=', 'ACTIVE').executeTakeFirst());
        if (!owner) continue;
        await runWithTenant({ tenantId: t.id, actorId: owner.id, requestId: 'owner-digest' }, () => this.svc.sendDue(this.clk.now(), owner.id));
      }
    } catch (e) { this.log.warn(`round failed: ${(e as Error).message}`); throw e; }
  }
}

const P = { anyScope: true } as const;
@Controller('v1/daily-summary')
export class OwnerDigestController {
  constructor(@Inject(OwnerDigestService) private readonly svc: OwnerDigestService) {}
  /** The email as it would be sent (HTML and text) for a business day (default: the day before the earliest branch's current day). */
  @Get() @RequirePermission('management.view', P) preview(@Query('date') date?: string) { return this.svc.preview(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined); }
  @Post('send') @HttpCode(200) @RequirePermission('management.view', P)
  async send(@Query('date') date?: string) { const p = await this.svc.preview(date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined); return this.svc.deliver(p.date, currentTenant().actorId!, true); }
}
