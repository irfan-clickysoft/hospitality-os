import { Body, Controller, ForbiddenException, Get, HttpException, Inject, Injectable, Logger, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { NightAuditService } from './night-audit.service.js';

/**
 * Phase 2, work package D4, slice 5 (docs/opera-gap-analysis/03-phase-2-plan.md): the night audit on a schedule (18.17).
 * A branch sets a time, in the evening of the day (from 20:00, when a day may be closed) or the morning after (before 12:00). From that time, for twelve
 * hours, each round looks at the day still open: if its pre-checks pass, the audit runs, in the name of the manager who turned it on, who must not
 * have been disabled and must still hold the right to run it. Anything that would stop a person makes it wait (and, if the branch asked, the warnings too); it never overrides
 * anything, and it tries again at the next round, so the day closes once the desk has sorted things out. A day that already has a run (going, stopped or
 * done) is left to the people; a step that fails stops the run as it would for a person, and the desk resumes it. Each day's attempt is kept.
 */
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
/** How long after the set time the automatic run still starts. After that the day is late, and a person closes it. */
export const AUTO_WINDOW_MINUTES = 12 * 60;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM')
  .refine((t) => t >= '20:00' || t < '12:00', 'Choose a time from 20:00 on the day, or before 12:00 the morning after');
export const AutoSettings = z.object({ at: time.nullable(), waitOnWarnings: z.boolean().default(false) }).strict();

type Trx = Transaction<DB>;
type Prop = { id: string; timezone: string; business_date: string; status: string; na_auto_at: string | null; na_auto_by: string | null; na_auto_wait_warnings: boolean };

@Injectable()
export class NightAuditAutoService {
  private readonly log = new Logger('NightAuditAuto');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(NightAuditService) private readonly na: NightAuditService, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The date and the time of day at the branch, as YYYY-MM-DD and HH:MM. */
  private local(tz: string) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date(this.clock.now())).map((x) => [x.type, x.value]));
    return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${String(Number(parts.hour) % 24).padStart(2, '0')}:${parts.minute}` };
  }
  /** When the automatic run is due for the day still open: its date and time at the branch. */
  static dueFor(bd: string, at: string) { return { date: at < '12:00' ? addDays(bd, 1) : bd, time: at }; }
  private minutes(d: string, t: string) { return Date.parse(`${d}T00:00:00Z`) / 60_000 + Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); }

  private async prop(trx: Trx, propertyId: string): Promise<Prop> {
    const p = await trx.selectFrom('property').select(['id', 'timezone', 'business_date', 'status', 'na_auto_at', 'na_auto_by', 'na_auto_wait_warnings']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return { ...p, business_date: String(p.business_date), na_auto_at: p.na_auto_at ? String(p.na_auto_at).slice(0, 5) : null };
  }

  /** The setting, who it runs as, when it is due tonight, and the latest attempts. */
  async view(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const by = p.na_auto_by ? await trx.selectFrom('staff_user').select(['id', 'full_name', 'status']).where('id', '=', p.na_auto_by).executeTakeFirst() : undefined;
      const tries = await trx.selectFrom('night_audit_auto_try').selectAll().where('property_id', '=', propertyId).orderBy('business_date', 'desc').limit(7).execute();
      return {
        at: p.na_auto_at, waitOnWarnings: p.na_auto_wait_warnings, by: by ? { id: by.id, name: by.full_name, active: by.status !== 'DISABLED' } : null,
        due: p.na_auto_at ? { businessDate: p.business_date, ...NightAuditAutoService.dueFor(p.business_date, p.na_auto_at) } : null,
        tries: tries.map((t) => ({ businessDate: String(t.business_date), outcome: t.outcome, reasons: t.reasons, tries: t.tries, firstAt: t.first_at, lastAt: t.last_at, runId: t.run_id })),
      };
    });
  }

  /** Turn it on (in the caller's name: they must be able to run the audit themselves), change the time, or turn it off. */
  async set(propertyId: string, userId: string, i: z.infer<typeof AutoSettings>) {
    if (i.at) await this.res.requirePermission(userId, 'nightaudit.run', propertyId);
    await this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      if (i.at && p.status !== 'LIVE') throw fail(422, 'PROPERTY_NOT_LIVE', 'This property is not live yet.');
      await trx.updateTable('property').set({ na_auto_at: i.at, na_auto_by: i.at ? userId : null, na_auto_wait_warnings: i.waitOnWarnings }).where('id', '=', propertyId).execute();
      await this.audit.record(trx, { action: 'night_audit.schedule', resourceType: 'property', resourceId: propertyId, propertyId,
        before: { at: p.na_auto_at, by: p.na_auto_by, waitOnWarnings: p.na_auto_wait_warnings }, after: { at: i.at, by: i.at ? userId : null, waitOnWarnings: i.waitOnWarnings },
        note: i.at ? `the night audit runs by itself at ${i.at}` : 'the automatic night audit is off' });
    });
    return this.view(propertyId);
  }

  /** One branch: if the automatic run is due and the day has no run yet, try it; keep what happened. Returns the outcome, or null when nothing was due. */
  async tryProperty(propertyId: string): Promise<string | null> {
    const p = await this.tdb.tx((trx) => this.prop(trx, propertyId));
    if (p.status !== 'LIVE' || !p.na_auto_at || !p.na_auto_by) return null;
    const now = this.local(p.timezone), due = NightAuditAutoService.dueFor(p.business_date, p.na_auto_at);
    const m = this.minutes(now.date, now.time), d = this.minutes(due.date, due.time);
    if (m < d || m >= d + AUTO_WINDOW_MINUTES) return null;
    const bd = p.business_date;
    const taken = await this.tdb.tx(async (trx) => !!(await trx.selectFrom('night_audit_run').select('id').where('property_id', '=', propertyId).where('business_date', '=', bd).where('status', 'in', ['RUNNING', 'FAILED', 'COMPLETED']).executeTakeFirst())
      || !!(await trx.selectFrom('night_audit_auto_try').select('outcome').where('property_id', '=', propertyId).where('business_date', '=', bd).where('outcome', '=', 'STARTED').executeTakeFirst()));
    if (taken) return null;
    const userId = p.na_auto_by;
    return runWithTenant({ ...currentTenant(), actorId: userId, requestId: 'night-audit-auto' }, async () => {
      const user = await this.tdb.tx((trx) => trx.selectFrom('staff_user').select(['full_name', 'status']).where('id', '=', userId).executeTakeFirst());
      let may = !!user && user.status !== 'DISABLED';
      if (may) await this.res.requirePermission(userId, 'nightaudit.run', propertyId).catch((e: unknown) => { if (e instanceof ForbiddenException) may = false; else throw e; });
      if (!may) {
        await this.keep(propertyId, bd, 'NO_RIGHT', [{ kind: 'NO_RIGHT', severity: 'BLOCKING', count: 1, message: `${user?.full_name ?? 'The person who turned it on'} can no longer run the night audit here. Turn the automatic audit on again in your own name.` }], null);
        return 'NO_RIGHT';
      }
      const r = await this.na.startAutomatic(propertyId, userId, p.na_auto_wait_warnings);
      if (r.businessDate !== bd) return null;                                                     // the day moved on meanwhile (closed by hand)
      await this.keep(propertyId, bd, r.outcome, r.outcome === 'WAITING' ? r.reasons : [], r.outcome === 'STARTED' ? r.runId : null);
      return r.outcome;
    });
  }

  /** The day's attempt: the first one is written to the audit log, later ones (each round while it waits) only update the row, unless the outcome changes. */
  private async keep(propertyId: string, bd: string, outcome: 'WAITING' | 'STARTED' | 'NO_RIGHT', reasons: unknown[], runId: string | null) {
    await this.tdb.tx(async (trx) => {
      const was = await trx.selectFrom('night_audit_auto_try').select(['outcome', 'tries']).where('property_id', '=', propertyId).where('business_date', '=', bd).forUpdate().executeTakeFirst();
      const at = new Date(this.clock.now());
      if (was) await trx.updateTable('night_audit_auto_try').set({ outcome, reasons: JSON.stringify(reasons), tries: was.tries + 1, last_at: at, run_id: runId }).where('property_id', '=', propertyId).where('business_date', '=', bd).execute();
      else await trx.insertInto('night_audit_auto_try').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, business_date: bd, outcome, reasons: JSON.stringify(reasons), first_at: at, last_at: at, run_id: runId }).execute();
      if (!was || was.outcome !== outcome) await this.audit.record(trx, { action: `night_audit.auto_${outcome.toLowerCase()}`, resourceType: 'property', resourceId: propertyId, propertyId,
        after: { businessDate: bd, outcome, runId, reasons: (reasons as Array<{ kind: string }>).map((x) => x.kind) },
        note: outcome === 'STARTED' ? `the night audit for ${bd} started by itself` : `the automatic night audit for ${bd} is waiting: ${(reasons as Array<{ kind: string }>).map((x) => x.kind).join(', ')}` });
    });
  }

  /** One round for this business's live branches that have the automatic audit on. */
  async roundForTenant() {
    const props = await this.tdb.tx((trx) => trx.selectFrom('property').select('id').where('status', '=', 'LIVE').where('na_auto_at', 'is not', null).execute());
    const out = { started: 0, waiting: 0 };
    for (const p of props) {
      try { const r = await this.tryProperty(p.id); if (r === 'STARTED') out.started++; else if (r) out.waiting++; }
      catch (e) { this.log.warn(`automatic night audit at ${p.id}: ${(e as Error).message}`); }
    }
    return out;
  }

  async round() {
    const tenants = await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute();
    const total = { businesses: 0, started: 0, waiting: 0 };
    for (const t of tenants) {
      try { const r = await runWithTenant({ tenantId: t.id, requestId: 'night-audit-auto' }, () => this.roundForTenant()); total.started += r.started; total.waiting += r.waiting; total.businesses++; }
      catch (e) { this.log.warn(`business ${t.id}: ${(e as Error).message}`); }
    }
    return total;
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };

@Controller('v1/properties/:propertyId/night-audit/auto')
export class NightAuditAutoController {
  constructor(@Inject(NightAuditAutoService) private readonly svc: NightAuditAutoService) {}
  @Get() @RequirePermission('nightaudit.run', P)
  view(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.view(pid); }
  @Put() @RequirePermission('nightaudit.schedule', P)
  set(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() body: unknown) { return this.svc.set(pid, currentTenant().actorId!, parse(AutoSettings, body ?? {})); }
}
