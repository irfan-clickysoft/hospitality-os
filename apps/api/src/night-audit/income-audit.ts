import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { businessDate } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { NightAuditService } from './night-audit.service.js';

/**
 * Phase 2, work package D4, slice 5 (docs/opera-gap-analysis/03-phase-2-plan.md): the income audit (18.18).
 * The morning after, someone other than the desk goes through the closed day: its figures (from the night audit's report) and the lines that deserve a second
 * look. Each line is marked as checked, or as corrected with what was done (a correction itself is made the usual way, on the open day: the closed day is
 * never changed). When every line has been looked at, the day is signed off. The sign-off names the close it looked at, so a day reopened and closed again
 * needs a new one; the earlier sign-off stays on record.
 * The lines are worked out from the records each time, so nothing can go out of step: a balance settled since drops off the list by itself.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

export const CHECKS = ['REVERSALS', 'ADJUSTMENTS', 'DISCOUNTS', 'FREE_NIGHTS', 'NO_ROOM_CHARGE', 'PAID_OUTS', 'PENDING_PAYMENTS', 'CASHIER_VARIANCE', 'OPEN_BALANCES'] as const;
export type Check = (typeof CHECKS)[number];
/** Transfers between bills move money that is already counted; they are not adjustments to look at. */
const TRANSFERS = ['AR_TRANSFER', 'OTA_TRANSFER', 'GROUP_TRANSFER', 'GROUP_TRANSFER_IN', 'GROUP_TRANSFER_OUT', 'GROUP_TRANSFER_BACK', 'BRANCH_TRANSFER_IN', 'BRANCH_TRANSFER_OUT'];

/** One line to look at. `code` is what kind of line it is, for the screen to name (a charge code, a payment method, DAY_USE); `detail` is free text written by staff. */
export interface Line { ref: string; title: string; code: string | null; amount: { amount: string; currency: string } | null; detail: string | null; by: string | null; reservationId: string | null; confirmationNo: string | null; guest: string | null; room: string | null }

export const Mark = z.object({
  kind: z.enum(CHECKS), ref: z.string().trim().min(1).max(120), outcome: z.enum(['CHECKED', 'CORRECTED']), note: z.string().trim().min(3).max(500).optional(),
}).strict().refine((m) => m.outcome === 'CHECKED' || !!m.note, { message: 'Say what was corrected', path: ['note'] });
export const SignOff = z.object({ note: z.string().trim().min(3).max(500).optional() }).strict();

@Injectable()
export class IncomeAuditService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(NightAuditService) private readonly na: NightAuditService) {}

  /** The closed day: its close (run), or 404 while the day is still open. */
  private async day(trx: Trx, propertyId: string, date: string) {
    const s = await trx.selectFrom('daily_property_stats as s').innerJoin('night_audit_run as n', (j) => j.onRef('n.id', '=', 's.run_id').onRef('n.tenant_id', '=', 's.tenant_id'))
      .leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'n.started_by').onRef('u.tenant_id', '=', 'n.tenant_id'))
      .select(['s.run_id', 's.currency', 'n.completed_at', 'n.mode', 'u.full_name as closed_by']).where('s.property_id', '=', propertyId).where('s.business_date', '=', date).executeTakeFirst();
    if (!s) throw new NotFoundException({ code: 'DAY_NOT_CLOSED', message: 'That day has not been closed yet. The income audit looks at a day once the night audit has closed it.' });
    return s;
  }

  /** The lines of each check for a closed day. */
  async lines(trx: Trx, propertyId: string, date: string, cur: string): Promise<Record<Check, Line[]>> {
    const t = currentTenant().tenantId;
    type P = { id: string; amount: string; title: string | null; code: string; reason: string | null; note: string | null; by: string | null; reservation_id: string | null; confirmation_no: string | null; guest: string | null; folio_no: string };
    const postings = async (where: ReturnType<typeof sql>) => (await sql<P>`
        SELECT p.id, p.amount_minor::text AS amount, coalesce(o.description, p.description, p.txn_code) AS title, coalesce(o.txn_code, p.txn_code) AS code, p.reason_code AS reason, p.note, u.full_name AS by,
               f.reservation_id, r.confirmation_no, coalesce(g.full_name, f.payer_name) AS guest, f.folio_no
        FROM folio_posting p
        JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
        LEFT JOIN folio_posting o ON o.tenant_id = p.tenant_id AND o.id = p.reverses_posting_id
        LEFT JOIN staff_user u ON u.tenant_id = p.tenant_id AND u.id = p.created_by
        LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE p.tenant_id = ${t} AND p.property_id = ${propertyId} AND p.business_date = ${date}::date AND ${where}
        ORDER BY p.seq LIMIT 200`.execute(trx)).rows.map((x): Line => ({
      ref: x.id, title: x.title ?? '', code: x.code, amount: fmt(x.amount, cur), detail: x.note ?? (x.reason && x.reason !== 'REVERSAL' ? x.reason : null), by: x.by,
      reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, room: null,
    }));

    const nights = (await sql<{ line_id: string; reservation_id: string; confirmation_no: string; guest: string; total: string; room: string | null; charged: boolean; day_use: boolean }>`
        SELECT l.id AS line_id, l.reservation_id, r.confirmation_no, g.full_name AS guest, n.total_minor::text AS total, l.day_use_from IS NOT NULL AS day_use,
          (SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id WHERE a.tenant_id = l.tenant_id AND a.assignment_ref = l.id ORDER BY (a.status = 'IN_HOUSE') DESC LIMIT 1) AS room,
          EXISTS (SELECT 1 FROM folio_posting fp WHERE fp.tenant_id = l.tenant_id AND fp.source_type IN ('ROOM_NIGHT','ROOM_SHARE') AND fp.source_ref = l.id::text || ':' || ${date}) AS charged
        FROM stay_night n
        JOIN reservation_room l ON l.tenant_id = n.tenant_id AND l.id = n.reservation_room_id
        JOIN reservation r ON r.tenant_id = l.tenant_id AND r.id = l.reservation_id
        JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE n.tenant_id = ${t} AND n.property_id = ${propertyId} AND n.business_date = ${date}::date AND l.status IN ('CHECKED_IN','CHECKED_OUT')
          AND l.checked_in_business_date <= ${date}::date AND (l.checked_out_business_date IS NULL OR l.checked_out_business_date > ${date}::date OR l.day_use_from IS NOT NULL)
        ORDER BY r.confirmation_no LIMIT 500`.execute(trx)).rows;
    const night = (x: (typeof nights)[number]): Line => ({ ref: `${x.line_id}:${date}`, title: x.guest, code: x.day_use ? 'DAY_USE' : null, amount: fmt(x.total, cur), detail: null, by: null,
      reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, room: x.room });

    const pending = (await sql<{ id: string; amount: string; method: string; reference: string | null; status: string; reservation_id: string | null; confirmation_no: string | null; guest: string | null; by: string | null }>`
        SELECT pm.id, pm.amount_minor::text AS amount, pm.method, pm.reference, pm.status, f.reservation_id, r.confirmation_no, coalesce(g.full_name, f.payer_name) AS guest, u.full_name AS by
        FROM payment pm JOIN folio f ON f.tenant_id = pm.tenant_id AND f.id = pm.folio_id
        LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        LEFT JOIN staff_user u ON u.tenant_id = pm.tenant_id AND u.id = pm.created_by
        WHERE pm.tenant_id = ${t} AND pm.property_id = ${propertyId} AND pm.business_date = ${date}::date
          AND (pm.status = 'PENDING_VERIFICATION' OR (pm.status = 'REJECTED' AND pm.reject_cleared_at IS NULL))
        ORDER BY pm.created_at LIMIT 200`.execute(trx)).rows;

    const sessions = await trx.selectFrom('cashier_session as s').innerJoin('staff_user as u', (j) => j.onRef('u.id', '=', 's.user_id').onRef('u.tenant_id', '=', 's.tenant_id'))
      .select(['s.id', 's.register_name', 's.variance_minor', 's.close_note', 's.review_note', 's.status', 'u.full_name'])
      .where('s.property_id', '=', propertyId).where('s.opened_business_date', '=', date).where('s.status', '<>', 'OPEN').where('s.variance_minor', '<>', '0').orderBy('s.opened_at').execute();

    const owing = (await sql<{ id: string; folio_no: string; balance: string; reservation_id: string; confirmation_no: string; guest: string | null }>`
        SELECT f.id, f.folio_no, f.balance_minor::text AS balance, f.reservation_id, r.confirmation_no, coalesce(f.payer_name, g.full_name) AS guest
        FROM folio f JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id
        LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE f.tenant_id = ${t} AND f.property_id = ${propertyId} AND f.folio_type IN ('GUEST','WINDOW') AND f.balance_minor <> 0
          AND EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = f.tenant_id AND l.reservation_id = f.reservation_id AND l.checked_out_business_date = ${date}::date)
          AND NOT EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = f.tenant_id AND l.reservation_id = f.reservation_id AND l.status = 'CHECKED_IN')
        ORDER BY r.confirmation_no LIMIT 200`.execute(trx)).rows;

    return {
      REVERSALS: await postings(sql`p.posting_type = 'REVERSAL'`),
      ADJUSTMENTS: await postings(sql`p.posting_type = 'ADJUSTMENT' AND NOT (p.txn_code = ANY(${TRANSFERS}::text[]))`),
      DISCOUNTS: await postings(sql`p.posting_type = 'DISCOUNT'`),
      FREE_NIGHTS: nights.filter((x) => BigInt(x.total) <= 0n).map(night),
      NO_ROOM_CHARGE: nights.filter((x) => BigInt(x.total) > 0n && !x.charged).map(night),
      PAID_OUTS: await postings(sql`p.posting_type = 'CHARGE' AND p.source_type = 'PAID_OUT'`),
      PENDING_PAYMENTS: pending.map((x) => ({ ref: x.id, title: x.reference ?? '', code: x.status === 'REJECTED' ? `${x.method}:REJECTED` : x.method, amount: fmt(x.amount, cur), detail: null, by: x.by,
        reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, room: null })),
      CASHIER_VARIANCE: sessions.map((x) => ({ ref: x.id, title: `${x.register_name} · ${x.full_name}`, code: x.status === 'REVIEWED' ? 'REVIEWED' : null, amount: fmt(x.variance_minor ?? 0, cur), detail: [x.close_note, x.review_note].filter(Boolean).join(' · ') || null,
        by: x.full_name, reservationId: null, confirmationNo: null, guest: null, room: null })),
      OPEN_BALANCES: owing.map((x) => ({ ref: x.id, title: `${x.guest ?? ''} · ${x.folio_no}`, code: null, amount: fmt(x.balance, cur), detail: null, by: null, reservationId: x.reservation_id, confirmationNo: x.confirmation_no, guest: x.guest, room: null })),
    };
  }

  private async state(trx: Trx, propertyId: string, date: string) {
    const d = await this.day(trx, propertyId, date);
    const lines = await this.lines(trx, propertyId, date, d.currency);
    const marks = await trx.selectFrom('income_audit_mark as m').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'm.marked_by').onRef('u.tenant_id', '=', 'm.tenant_id'))
      .select(['m.check_kind', 'm.ref', 'm.outcome', 'm.note', 'm.marked_at', 'u.full_name as by']).where('m.property_id', '=', propertyId).where('m.business_date', '=', date).execute();
    const mark = new Map(marks.map((m) => [`${m.check_kind}|${m.ref}`, { outcome: m.outcome, note: m.note, by: m.by, at: m.marked_at }]));
    const signoffs = await trx.selectFrom('income_audit_signoff as s').leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 's.signed_by').onRef('u.tenant_id', '=', 's.tenant_id'))
      .select(['s.run_id', 's.flagged', 's.corrected', 's.note', 's.signed_at', 'u.full_name as by']).where('s.property_id', '=', propertyId).where('s.business_date', '=', date).orderBy('s.signed_at', 'desc').execute();
    const checks = CHECKS.map((kind) => {
      const whole = mark.get(`${kind}|*`) ?? null;
      const items = lines[kind].map((l) => ({ ...l, mark: mark.get(`${kind}|${l.ref}`) ?? null }));
      return { kind, whole, items, open: items.filter((i) => !i.mark && !whole).length };
    });
    const current = signoffs.find((s) => s.run_id === d.run_id) ?? null;
    const view = (s: (typeof signoffs)[number]) => ({ by: s.by, at: s.signed_at, note: s.note, flagged: s.flagged, corrected: s.corrected });
    return { d, checks, current, earlier: signoffs.filter((s) => s.run_id !== d.run_id).map(view), view };
  }

  async view(propertyId: string, date: string) {
    const report = await this.na.report(propertyId, date).catch((e: unknown) => { if (e instanceof NotFoundException) throw new NotFoundException({ code: 'DAY_NOT_CLOSED', message: 'That day has not been closed yet. The income audit looks at a day once the night audit has closed it.' }); throw e; });
    return this.tdb.tx(async (trx) => {
      const s = await this.state(trx, propertyId, date);
      const flagged = s.checks.reduce((a, c) => a + c.items.length, 0), open = s.checks.reduce((a, c) => a + c.open, 0);
      return {
        businessDate: date, runId: s.d.run_id, closedAt: s.d.completed_at, closedBy: s.d.closed_by, closedAutomatically: s.d.mode === 'AUTO',
        figures: { occupancy: report.occupancy, revenue: report.revenue, tax: report.tax.total, movement: report.movement, ledger: report.ledger, paymentsByTender: report.paymentsByTender, cashierVariance: report.cashierVariance },
        checks: s.checks, flagged, open, signedOff: s.current ? s.view(s.current) : null, earlierSignOffs: s.earlier, canSignOff: !s.current && open === 0,
      };
    });
  }

  /** The closed days, most recent first, and whether each is signed off for its latest close. */
  async days(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('daily_property_stats as s')
        .leftJoin('income_audit_signoff as o', (j) => j.onRef('o.tenant_id', '=', 's.tenant_id').onRef('o.property_id', '=', 's.property_id').onRef('o.business_date', '=', 's.business_date').onRef('o.run_id', '=', 's.run_id'))
        .leftJoin('staff_user as u', (j) => j.onRef('u.id', '=', 'o.signed_by').onRef('u.tenant_id', '=', 'o.tenant_id'))
        .select(['s.business_date', 'o.signed_at', 'u.full_name as signed_by', 'o.flagged', 'o.corrected']).where('s.property_id', '=', propertyId).orderBy('s.business_date', 'desc').limit(14).execute();
      return { items: rows.map((r) => ({ businessDate: String(r.business_date), signedOff: r.signed_at ? { at: r.signed_at, by: r.signed_by, flagged: r.flagged, corrected: r.corrected } : null })) };
    });
  }

  async mark(propertyId: string, date: string, userId: string, i: z.infer<typeof Mark>) {
    await this.tdb.tx(async (trx) => {
      await trx.selectFrom('property').select('id').where('id', '=', propertyId).forUpdate().executeTakeFirst();   // one change at a time per branch, against a sign-off
      const s = await this.state(trx, propertyId, date);
      if (s.current) throw fail(409, 'ALREADY_SIGNED_OFF', 'This day is signed off. A day reopened and closed again can be gone through again.');
      const check = s.checks.find((c) => c.kind === i.kind)!;
      if (i.ref !== '*' && !check.items.some((x) => x.ref === i.ref)) throw fail(404, 'LINE_NOT_FOUND', 'That line is not on this check (any more). Look again.');
      if (i.ref === '*' && !check.items.length) throw fail(422, 'NOTHING_TO_CHECK', 'There is nothing on this check.');
      const now = new Date();
      await trx.insertInto('income_audit_mark').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, business_date: date, check_kind: i.kind, ref: i.ref, outcome: i.outcome, note: i.note ?? null, marked_by: userId, marked_at: now })
        .onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'business_date', 'check_kind', 'ref']).doUpdateSet({ outcome: i.outcome, note: i.note ?? null, marked_by: userId, marked_at: now })).execute();
      await this.audit.record(trx, { action: 'income_audit.mark', resourceType: 'property', resourceId: propertyId, propertyId, after: { businessDate: date, kind: i.kind, ref: i.ref, outcome: i.outcome }, note: i.note });
    });
    return this.view(propertyId, date);
  }

  async signOff(propertyId: string, date: string, userId: string, i: z.infer<typeof SignOff>) {
    await this.tdb.tx(async (trx) => {
      await trx.selectFrom('property').select('id').where('id', '=', propertyId).forUpdate().executeTakeFirst();
      const s = await this.state(trx, propertyId, date);
      if (s.current) throw fail(409, 'ALREADY_SIGNED_OFF', 'This day is already signed off.');
      const open = s.checks.flatMap((c) => c.whole ? [] : c.items.filter((x) => !x.mark).map((x) => ({ kind: c.kind, ref: x.ref, title: x.title })));
      if (open.length) throw fail(409, 'UNCHECKED_LINES', `${open.length} line(s) have not been looked at yet. Mark each as checked or corrected first.`, { lines: open.slice(0, 50) });
      const flagged = s.checks.reduce((a, c) => a + c.items.length, 0);
      const corrected = s.checks.reduce((a, c) => a + c.items.filter((x) => (x.mark ?? c.whole)?.outcome === 'CORRECTED').length, 0);
      await trx.insertInto('income_audit_signoff').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, business_date: date, run_id: s.d.run_id, flagged, corrected, note: i.note ?? null, signed_by: userId }).execute();
      await this.audit.record(trx, { action: 'income_audit.sign_off', resourceType: 'night_audit_run', resourceId: s.d.run_id, propertyId, after: { businessDate: date, flagged, corrected }, note: i.note });
    });
    return this.view(propertyId, date);
  }

}

/** For the inbox: the most recent closed day, if it was closed in the last three days and is not signed off for that close. */
export async function incomeAuditWaiting(trx: Trx, propertyId: string, now: number): Promise<string | null> {
  const last = await trx.selectFrom('daily_property_stats as s').innerJoin('night_audit_run as n', (j) => j.onRef('n.id', '=', 's.run_id').onRef('n.tenant_id', '=', 's.tenant_id'))
    .select(['s.business_date', 's.run_id', 'n.completed_at']).where('s.property_id', '=', propertyId).orderBy('s.business_date', 'desc').limit(1).executeTakeFirst();
  if (!last || !last.completed_at || now - new Date(last.completed_at).getTime() > 3 * 86_400_000) return null;
  const done = await trx.selectFrom('income_audit_signoff').select('id').where('property_id', '=', propertyId).where('business_date', '=', last.business_date).where('run_id', '=', last.run_id).executeTakeFirst();
  return done ? null : String(last.business_date);
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

@Controller('v1/properties/:propertyId/income-audit')
export class IncomeAuditController {
  constructor(@Inject(IncomeAuditService) private readonly svc: IncomeAuditService) {}
  @Get() @RequirePermission('income_audit.review', P)
  days(@Param('propertyId', uuid()) pid: string) { return this.svc.days(pid); }
  @Get(':date') @RequirePermission('income_audit.review', P)
  view(@Param('propertyId', uuid()) pid: string, @Param('date') date: string) { return this.svc.view(pid, parse(businessDate, date)); }
  @Post(':date/marks') @RequirePermission('income_audit.review', P) @HttpCode(200)
  mark(@Param('propertyId', uuid()) pid: string, @Param('date') date: string, @Body() body: unknown) { return this.svc.mark(pid, parse(businessDate, date), currentTenant().actorId!, parse(Mark, body ?? {})); }
  @Post(':date/sign-off') @RequirePermission('income_audit.review', P) @HttpCode(200)
  signOff(@Param('propertyId', uuid()) pid: string, @Param('date') date: string, @Body() body: unknown) { return this.svc.signOff(pid, parse(businessDate, date), currentTenant().actorId!, parse(SignOff, body ?? {})); }
}
