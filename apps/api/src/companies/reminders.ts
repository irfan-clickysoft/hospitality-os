import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { CompaniesService, fail, fmt, type Trx } from './companies.service.js';
import { billsContact } from './contacts.js';

/**
 * Phase 2, work package D2, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): payment reminders (16.11). Once switched on, each morning the
 * system emails a company's bills contact a few days before a billing falls due and on set days after it, while anything is still open: one email per
 * company naming what is due. Each billing is reminded once per stage. Every reminder, sent or not, is on the company's account history.
 */
const ANY = { anyScope: true } as const;
const uuid = () => new ParseUUIDPipe();
const Settings = z.object({
  remindersOn: z.boolean().optional(),
  remindBeforeDays: z.number().int().min(0).max(30).optional(),
  remindAfterDays: z.array(z.number().int().min(1).max(180)).max(5).optional(),
}).strict();
/** Morning hours, the branch's own time, in which automatic reminders go out. */
const FROM_HOUR = 9, TO_HOUR = 18;

interface Open { id: string; company_id: string; property_id: string; confirmation_no: string | null; guest_name: string | null; due: string; currency: string; open: string; late: number }
interface Line { itemId: string; conf: string | null; guest: string | null; due: string; open: string; late: number; stage: number | null }

@Injectable()
export class ArRemindersService {
  private readonly log = new Logger('ArReminders');
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async policy(trx: Trx) {
    const p = await trx.selectFrom('ar_policy').select(['reminders_on', 'remind_before_days', 'remind_after_days']).executeTakeFirst();
    return { on: p?.reminders_on ?? false, before: p?.remind_before_days ?? 3, after: [...(p?.remind_after_days ?? [1, 15, 30])].map(Number).sort((a, b) => a - b) };
  }
  async settings() {
    return this.tdb.tx(async (trx) => {
      const p = await this.policy(trx);
      return { remindersOn: p.on, remindBeforeDays: p.before, remindAfterDays: p.after, emailOn: this.mail.status().configured };
    });
  }
  async setSettings(body: unknown) {
    const i = parse(Settings, body);
    const after = i.remindAfterDays ? [...new Set(i.remindAfterDays)].sort((a, b) => a - b) : undefined;
    return this.tdb.tx(async (trx) => {
      const before = await this.policy(trx);
      const next = { on: i.remindersOn ?? before.on, before: i.remindBeforeDays ?? before.before, after: after ?? before.after };
      await sql`INSERT INTO ar_policy (tenant_id, reminders_on, remind_before_days, remind_after_days, updated_by, updated_at)
        VALUES (${currentTenant().tenantId}, ${next.on}, ${next.before}, ${next.after}::smallint[], ${currentTenant().actorId ?? null}, now())
        ON CONFLICT (tenant_id) DO UPDATE SET reminders_on = EXCLUDED.reminders_on, remind_before_days = EXCLUDED.remind_before_days, remind_after_days = EXCLUDED.remind_after_days, updated_by = EXCLUDED.updated_by, updated_at = now()`.execute(trx);
      await this.audit.record(trx, { action: 'ar.reminder_settings', resourceType: 'ar_policy', resourceId: currentTenant().tenantId, before, after: next });
      return { remindersOn: next.on, remindBeforeDays: next.before, remindAfterDays: next.after, emailOn: this.mail.status().configured };
    });
  }

  /** What each company still has open, with how late it is by its branch's business date (negative: not yet due). */
  private async openItems(trx: Trx, companyId?: string): Promise<Open[]> {
    const r = await sql<Open>`
      SELECT * FROM (
        SELECT i.id, i.company_id, i.property_id, i.confirmation_no, i.guest_name, i.due_date::text AS due, i.currency,
          (i.amount_minor - coalesce((SELECT sum(j.amount_minor) FROM ar_item_adjust j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id), 0) - coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a WHERE a.tenant_id = i.tenant_id AND a.item_id = i.id), 0))::text AS open,
          (p.business_date - i.due_date)::int AS late
        FROM ar_item i JOIN property p ON p.tenant_id = i.tenant_id AND p.id = i.property_id JOIN company c ON c.tenant_id = i.tenant_id AND c.id = i.company_id
        WHERE i.tenant_id = ${currentTenant().tenantId} AND c.status <> 'ARCHIVED' ${companyId ? sql`AND c.id = ${companyId}` : sql`AND NOT c.no_reminders`}
          AND NOT EXISTS (SELECT 1 FROM ar_item_void v WHERE v.tenant_id = i.tenant_id AND v.item_id = i.id)) x
      WHERE x.open::bigint > 0 ORDER BY x.company_id, x.due, x.confirmation_no`.execute(trx);
    return r.rows;
  }
  /** The stage a billing is at today: 0 within the days before it falls due, n on or after n days past it (the latest such day); null if none. */
  private stage(late: number, p: { before: number; after: number[] }): number | null {
    if (late <= 0) return p.before > 0 && -late <= p.before ? 0 : null;
    const s = p.after.filter((d) => d <= late);
    return s.length ? s[s.length - 1]! : null;
  }

  /** One business's round: every company with a billing at a stage it was not yet reminded for gets one email. `force` skips the morning-hours check. */
  async round(force = false) {
    const out = { companies: 0, sent: 0, failed: 0, noAddress: 0 };
    const plan = await this.tdb.tx(async (trx) => {
      const p = await this.policy(trx);
      if (!p.on || !this.mail.status().configured) return null;
      if (!force) {
        const tz = (await trx.selectFrom('property').select('timezone').where('status', '=', 'LIVE').orderBy('name').executeTakeFirst())?.timezone;
        if (!tz) return null;
        const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date(this.clock.now()))) % 24;
        if (h < FROM_HOUR || h >= TO_HOUR) return null;
      }
      const items = await this.openItems(trx);
      const done = new Set((await trx.selectFrom('ar_reminder_line').select(['item_id', 'stage']).where('item_id', 'in', items.length ? items.map((x) => x.id) : ['00000000-0000-0000-0000-000000000000']).execute()).map((x) => `${x.item_id}:${x.stage}`));
      return [...new Set(items.filter((x) => { const s = this.stage(x.late, p); return s !== null && !done.has(`${x.id}:${s}`); }).map((x) => x.company_id))];
    });
    if (!plan) return out;
    for (const companyId of plan) {
      try {
        const r = await this.sendFor(companyId, true, null);
        if (!r) continue;
        out.companies++;
        if (r.status === 'SENT') out.sent++; else if (r.status === 'NO_ADDRESS') out.noAddress++; else out.failed++;
      } catch (e) { out.failed++; this.log.warn(`reminder for company ${companyId}: ${(e as Error).message}`); }
    }
    return out;
  }

  /** Writes the reminder (and, when automatic, which billings at which stage it names) and sends it. Null when nothing is due for an automatic one. */
  private async sendFor(companyId: string, automatic: boolean, userId: string | null) {
    const made = await this.tdb.tx(async (trx) => {
      const c = await this.companies.row(trx, companyId, true);                              // one reminder at a time per company
      const p = await this.policy(trx);
      const items = await this.openItems(trx, companyId);
      let lines: Line[];
      if (automatic) {
        if (!p.on || c.no_reminders) return null;
        const done = new Set((await trx.selectFrom('ar_reminder_line').select(['item_id', 'stage']).where('item_id', 'in', items.length ? items.map((x) => x.id) : ['00000000-0000-0000-0000-000000000000']).execute()).map((x) => `${x.item_id}:${x.stage}`));
        lines = items.map((x) => ({ itemId: x.id, conf: x.confirmation_no, guest: x.guest_name, due: x.due, open: x.open, late: x.late, stage: this.stage(x.late, p) })).filter((x) => x.stage !== null && !done.has(`${x.itemId}:${x.stage}`));
        if (!lines.length) return null;
      } else {
        lines = items.map((x) => ({ itemId: x.id, conf: x.confirmation_no, guest: x.guest_name, due: x.due, open: x.open, late: x.late, stage: null }));
        if (!lines.length) throw fail(409, 'NOTHING_OPEN', 'This company has nothing open to remind it about');
      }
      const currency = items[0]!.currency;
      const total = lines.reduce((s, x) => s + BigInt(x.open), 0n);
      const kind = lines.some((x) => x.late > 0) ? 'OVERDUE' as const : 'BEFORE_DUE' as const;
      const propertyId = items.find((x) => x.id === lines[0]!.itemId)!.property_id;
      const to = await billsContact(trx, companyId);
      const cheques = await trx.selectFrom('ar_receipt').select(['method', 'reference', 'amount_minor', 'received_on']).where('company_id', '=', companyId).where('status', '=', 'PENDING_VERIFICATION').where('method', 'in', ['CHEQUE', 'PAY_ORDER']).orderBy('received_on').limit(20).execute();
      const hotel = (await trx.selectFrom('property').select('name').where('id', '=', propertyId).executeTakeFirstOrThrow()).name;
      const r = await trx.insertInto('ar_reminder').values({ tenant_id: currentTenant().tenantId, company_id: companyId, property_id: propertyId, kind, automatic, sent_to: to?.email ?? null, status: to ? 'SENDING' : 'NO_ADDRESS',
        amount_minor: total.toString(), currency, items: JSON.stringify(lines.map(({ itemId, conf, guest, due, open, late }) => ({ itemId, conf, guest, due, open, late }))), created_by: userId }).returning('id').executeTakeFirstOrThrow();
      if (automatic) await trx.insertInto('ar_reminder_line').values(lines.map((x) => ({ tenant_id: currentTenant().tenantId, reminder_id: r.id, item_id: x.itemId, stage: x.stage! }))).execute();
      await this.audit.record(trx, { action: 'company.reminder', resourceType: 'company', resourceId: companyId, after: { reminderId: r.id, kind, automatic, to: to?.email ?? null, amount: total.toString(), items: lines.length } });
      return { id: r.id, to, kind, total, currency, lines, hotel, company: c.name, propertyId, cheques };
    });
    if (!made) return null;
    if (!made.to) return { id: made.id, status: 'NO_ADDRESS' as const };
    const m = message(made);
    let status: 'SENT' | 'FAILED' = 'SENT', error: string | null = null, emailId: string | null = null;
    try { emailId = (await this.mail.send(made.propertyId, userId, { purpose: 'COMPANY', refId: companyId, to: made.to.email, subject: m.subject, text: m.text })).id; }
    catch (e) { status = 'FAILED'; error = (e instanceof HttpException ? String((e.getResponse() as { message?: string }).message ?? e.message) : (e as Error).message).slice(0, 300); }
    await this.tdb.tx((trx) => trx.updateTable('ar_reminder').set({ status, error, email_id: emailId }).where('id', '=', made.id).execute());
    return { id: made.id, status, error };
  }

  /** Someone sends a reminder now, naming everything the company has open. It does not use up the automatic stages. */
  async sendNow(companyId: string) {
    if (!this.mail.status().configured) throw fail(503, 'EMAIL_NOT_CONFIGURED', 'Email is not switched on for this system. Copy the message and send it from your own mail instead.');
    const r = await this.sendFor(companyId, false, currentTenant().actorId ?? null);
    return (await this.history(companyId)).items.find((x) => x.id === r!.id)!;
  }

  async history(companyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.companies.row(trx, companyId);
      const rows = await trx.selectFrom('ar_reminder as r').leftJoin('staff_user as u', 'u.id', 'r.created_by').select(['r.id', 'r.kind', 'r.automatic', 'r.sent_to', 'r.status', 'r.error', 'r.amount_minor', 'r.currency', 'r.items', 'r.created_at', 'u.full_name as by'])
        .where('r.company_id', '=', companyId).orderBy('r.created_at', 'desc').limit(100).execute();
      return { items: rows.map((r) => ({ id: r.id, kind: r.kind, automatic: r.automatic, sentTo: r.sent_to, status: r.status, error: r.error, amount: fmt(r.amount_minor, r.currency), at: r.created_at, by: r.by,
        items: (r.items as Array<{ conf: string | null; guest: string | null; due: string; open: string; late: number }>).map((x) => ({ conf: x.conf, guest: x.guest, due: x.due, open: fmt(x.open, r.currency), late: x.late })) })) };
    });
  }
}

const amt = (m: bigint | string, cur: string) => { const [w = '0', f = '00'] = Money.ofMinor(BigInt(m), cur).toDecimalString().split('.'); return `${cur} ${w.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f.padEnd(2, '0')}`; };
function message(r: { to: { name: string | null; email: string } | null; kind: 'BEFORE_DUE' | 'OVERDUE'; total: bigint; currency: string; lines: Line[]; hotel: string; company: string; cheques: Array<{ method: string; reference: string; amount_minor: string; received_on: string }> }) {
  const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();
  const hotel = clean(r.hotel), company = clean(r.company);
  const subject = (r.kind === 'OVERDUE' ? `Overdue payment to ${hotel}: ${amt(r.total, r.currency)}` : `Payment reminder from ${hotel}: ${amt(r.total, r.currency)} due by ${r.lines.map((x) => x.due).sort()[0]}`).slice(0, 200);
  const shown = r.lines.slice(0, 40);
  const rows = shown.map((x) => `  - Booking ${x.conf ?? ''}${x.guest ? `, ${clean(x.guest)}` : ''}: ${amt(x.open, r.currency)}, due ${x.due}${x.late > 0 ? ` (${x.late} day${x.late === 1 ? '' : 's'} overdue)` : x.late === 0 ? ' (due today)' : ''}`);
  if (r.lines.length > shown.length) rows.push(`  - and ${r.lines.length - shown.length} more`);
  const text = [`Dear ${r.to?.name ? clean(r.to.name) : 'Accounts team'},`, '',
    r.kind === 'OVERDUE' ? `Our records show these bills for ${company} are open, and at least one is past its due date:` : `This is a friendly reminder about these bills for ${company}, with the date each falls due:`, '',
    ...rows, '', `Total open: ${amt(r.total, r.currency)}`, '',
    // what they have already given us is said, so nobody is asked for the same money twice
    ...(r.cheques.length ? ['We have received the following from you. The bank has not cleared it yet, so it is still included in the total above:', ...r.cheques.map((x) => `  - ${x.method === 'PAY_ORDER' ? 'Pay order' : 'Cheque'} ${clean(x.reference)}, received ${x.received_on}: ${amt(x.amount_minor, r.currency)}`), ''] : []),
    'If you have paid already, thank you, and please ignore this email. If anything on it looks wrong, reply to this email and we will look into it.', '', hotel].join('\n');
  return { subject, text: text.slice(0, 8000) };
}

/** For every business: the morning round. A background job runs it every 30 minutes (jobs/platform-jobs.ts); off with AR_REMINDER_SCHEDULER=0. */
@Injectable()
export class ArReminderScheduler {
  private readonly log = new Logger('ArReminderScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(ArRemindersService) private readonly svc: ArRemindersService) {}
  async round() {
    const tenants = await this.admin!.selectFrom('ar_policy as p').innerJoin('tenant as t', 't.id', 'p.tenant_id').select('t.id').where('p.reminders_on', '=', true).where('t.status', 'in', ['ACTIVE', 'TRIALING']).execute();
    const total = { businesses: 0, companies: 0, sent: 0, failed: 0, noAddress: 0 };
    for (const t of tenants) {
      try {
        const r = await runWithTenant({ tenantId: t.id, requestId: 'ar-reminders' }, () => this.svc.round());
        total.businesses++; total.companies += r.companies; total.sent += r.sent; total.failed += r.failed; total.noAddress += r.noAddress;
      } catch (e) { this.log.warn(`business ${t.id}: ${(e as Error).message}`); }
    }
    return total;
  }
}

@Controller('v1')
export class ArRemindersController {
  constructor(@Inject(ArRemindersService) private readonly svc: ArRemindersService) {}
  @Get('ar/reminders/settings') @RequirePermission('company.view', ANY) settings() { return this.svc.settings(); }
  @Put('ar/reminders/settings') @RequirePermission('finance.setup', ANY) setSettings(@Body() b: unknown) { return this.svc.setSettings(b); }
  /** Runs this business's round now, whatever the hour (the automatic round runs each morning). */
  @Post('ar/reminders/run') @HttpCode(200) @RequirePermission('company.manage', ANY) run() { return this.svc.round(true); }
  @Get('companies/:id/reminders') @RequirePermission('company.view', ANY) history(@Param('id', uuid()) id: string) { return this.svc.history(id); }
  @Post('companies/:id/reminders') @HttpCode(200) @RequirePermission('company.manage', ANY) send(@Param('id', uuid()) id: string) { return this.svc.sendNow(id); }
}
