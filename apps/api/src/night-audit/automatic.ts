import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays, civilDateIn, diffDays } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { autoState, KEEP_TRYING_HOURS, loadAttempt, loadSchedule, MOST_FAILURES, onTheHour, trying, type AutoReason, type AutoSchedule } from './automatic-window.js';
import { NightAuditService, STALE_RUN_MS, type AuditException } from './night-audit.service.js';
import type * as S from './schemas.js';

/** A branch further behind than this is not worked day by day (a training copy, a hotel not yet in daily use): nobody is written to about it every night. */
const MOST_DAYS_BEHIND = 7;

interface Branch { id: string; name: string; business_date: string; timezone: string }
type Outcome = 'closed' | 'waiting' | 'failed' | null;

/**
 * The night audit that runs by itself, at the branches that switched it on (Reports → Night audit). From its hour in the morning (05:00 unless changed) it closes
 * yesterday if nothing is in the way, exactly as if someone had pressed "Close the day", and never past anything that needs a manager's decision. If something is
 * in the way, whoever may run the night audit at the branch is told by email, once a night, and it tries again at every round for three hours: a cashier who closes
 * their drawer at 05:20 is all it takes. After that, on a branch more than a day behind, and for a day a manager reopened, a person closes the day.
 */
@Injectable()
export class AutomaticNightRun {
  private readonly log = new Logger('AutomaticNightRun');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(NightAuditService) private readonly nights: NightAuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(MailService) private readonly mail: MailService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  // ───────────── the setting ─────────────
  async view(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['business_date', 'timezone']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      const s = await loadSchedule(trx, propertyId);
      const by = s ? await trx.selectFrom('staff_user').select('full_name').where('id', '=', s.set_by).executeTakeFirst() : undefined;
      const st = await autoState(trx, propertyId, p.business_date, p.timezone, this.clock.now());
      const hour = s?.run_hour ?? 5;
      return { active: s?.active ?? false, hour, time: onTheHour(hour), until: onTheHour(hour + KEEP_TRYING_HOURS), missingGuests: s?.missing_guests ?? 'NO_SHOW', setBy: by?.full_name ?? null, setAt: s?.set_at ?? null,
        phase: st?.phase ?? null, attempt: st?.attempt ?? null, emailOn: this.mail.status().configured };
    });
  }

  async set(propertyId: string, userId: string, i: z.infer<typeof S.Automatic>) {
    await this.tdb.tx(async (trx) => {
      const old = await loadSchedule(trx, propertyId);
      const row = { active: i.active, run_hour: i.hour, missing_guests: i.missingGuests, set_by: userId, set_at: new Date(this.clock.now()) };
      await trx.insertInto('night_run_schedule').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...row }).onConflict((c) => c.columns(['tenant_id', 'property_id']).doUpdateSet(row)).execute();
      await this.audit.record(trx, { action: 'night_audit.automatic', resourceType: 'property', resourceId: propertyId, propertyId,
        before: old ? { active: old.active, hour: old.run_hour, missingGuests: old.missing_guests } : null, after: { active: i.active, hour: i.hour, missingGuests: i.missingGuests } });
    });
    return this.view(propertyId);
  }

  // ───────────── the round ─────────────
  /** Every branch of this business whose hour has come. One branch in trouble does not stop the others. */
  async round() {
    const done = { closed: 0, waiting: 0, failed: 0, emailed: 0 };
    const list = await this.tdb.tx((trx) => trx.selectFrom('night_run_schedule as s').innerJoin('property as p', (j) => j.onRef('p.tenant_id', '=', 's.tenant_id').onRef('p.id', '=', 's.property_id'))
      .select(['p.id', 'p.name', 'p.business_date', 'p.timezone', 's.active', 's.run_hour', 's.missing_guests', 's.set_by', 's.set_at']).where('s.active', '=', true).where('p.status', '=', 'LIVE').orderBy('p.name').execute());
    let first: unknown = null;
    for (const b of list) {
      try { const r = await this.branch(b, b); if (r.outcome) done[r.outcome] += 1; done.emailed += r.emailed; }
      catch (e) { first ??= e; this.log.warn(`branch ${b.id}: ${(e as Error).message}`); }
    }
    if (first) throw first;
    return done;
  }

  private async branch(p: Branch, s: AutoSchedule): Promise<{ outcome: Outcome; emailed: number }> {
    const none = { outcome: null, emailed: 0 };
    const now = this.clock.now(), today = civilDateIn(p.timezone, now), bd = p.business_date;
    const behind = diffDays(today, bd);
    if (behind <= 0 || behind > MOST_DAYS_BEHIND || !trying(s, today, p.timezone, now).now) return none;       // closed already, or not the hour
    const { last, reopened, before } = await this.tdb.tx(async (trx) => {
      const runs = await trx.selectFrom('night_audit_run').select(['status', 'updated_at', 'overrides']).where('property_id', '=', p.id).where('business_date', '=', bd).orderBy('started_at', 'desc').execute();
      return { last: runs.find((r) => r.status === 'RUNNING' || r.status === 'FAILED'), reopened: runs.some((r) => r.status === 'REOPENED'), before: await loadAttempt(trx, p.id, bd) };
    });
    if (last?.status === 'RUNNING' && now - new Date(last.updated_at).getTime() <= STALE_RUN_MS) return none;   // someone is closing the day right now

    // the day is closed in the name of whoever switched this on: only while they still may switch it on here, not once they have left or lost the role (D-104)
    const setter = await this.setter(p.id, s.set_by);
    if (!setter.inCharge) return this.wait(p, s, [{ kind: 'SETTER_GONE', count: 1 }], [], today, setter.name);
    if (behind > 1) return this.wait(p, s, [{ kind: 'DAYS_BEHIND', count: behind }], [], today);                // yesterday cannot be closed before the days before it, and those had their night
    if (reopened) return this.wait(p, s, [{ kind: 'REOPENED', count: 1 }], [], today);                           // a manager is putting something right on that day
    if ((before?.failures ?? 0) >= MOST_FAILURES) return none;
    const passed = new Set(((last?.overrides ?? []) as Array<{ kind: string }>).map((o) => o.kind));            // a run a manager started with a reason, and that stopped, goes on under that reason
    const seen = (await this.nights.precheck(p.id)).exceptions;
    const inTheWay = seen.filter((e) => (e.severity === 'BLOCKING' && !passed.has(e.kind)) || (e.kind === 'ARRIVAL_PENDING' && s.missing_guests === 'WAIT'));
    if (inTheWay.length) return this.wait(p, s, inTheWay.map((e) => ({ kind: e.kind, count: e.count })), inTheWay, today);

    try {
      const run = await this.nights.start(p.id, s.set_by, { overrides: [] }, 'AUTO');
      const a = await this.note(p, { status: 'DONE', reasons: [], runId: run.id });
      this.log.log(`branch ${p.id}: ${bd} closed`);
      return { outcome: 'closed', emailed: await this.tellAfter(p, a, seen.find((e) => e.kind === 'VOID_WAITING')?.count ?? 0) };
    } catch (e) {
      const r = e instanceof HttpException ? (e.getResponse() as { code?: string; step?: string; reason?: string }) : null;
      if (r?.code !== 'AUDIT_STEP_FAILED') {
        if (r) return none;                                                                                      // someone was quicker, or opened a drawer meanwhile: the next round looks afresh
        throw e;
      }
      const a = await this.note(p, { status: 'FAILED', reasons: [], error: `${r.step}: ${r.reason}` });
      return { outcome: 'failed', emailed: await this.tell(p, a, today, `the night audit for ${dayName(bd)} stopped before it finished`,
        [`Stay360 started to close ${dayName(bd)} at ${p.name} by itself, but it stopped at a step: ${r.reason}`, '', `It is tried again a few times. If ${p.name} is still on ${dayName(bd)} when you read this, open Reports → Night audit, fix what it says, and press the button: it carries on from where it stopped.`]) };
    }
  }

  /** Whoever switched it on: an account not switched off, that may still switch it on at this branch? */
  private async setter(propertyId: string, userId: string): Promise<{ inCharge: boolean; name: string }> {
    const u = await this.tdb.tx((trx) => trx.selectFrom('staff_user').select(['full_name', 'status']).where('id', '=', userId).executeTakeFirst());
    const inCharge = !!u && u.status !== 'DISABLED' && (await this.authz.check(userId, { permission: 'nightaudit.override', scope: { propertyId } })).effect === 'ALLOW';
    return { inCharge, name: u?.full_name ?? '' };
  }

  private async wait(p: Branch, s: AutoSchedule, reasons: AutoReason[], details: AuditException[], today: string, setterName = ''): Promise<{ outcome: Outcome; emailed: number }> {
    const a = await this.note(p, { status: 'WAITING', reasons });
    const day = dayName(p.business_date), until = said(s.run_hour + KEEP_TRYING_HOURS), kinds = new Set(reasons.map((r) => r.kind));
    const lines = kinds.has('DAYS_BEHIND') ? [`${p.name} is ${reasons[0]!.count} days behind: ${day} was never closed. Stay360 closes only the day that has just ended by itself, so someone needs to close the days that were missed. After that it runs by itself again.`]
      : kinds.has('REOPENED') ? [`${day} at ${p.name} was closed and then reopened, so Stay360 leaves it to a person. When everything is put right, close it again.`]
      : kinds.has('SETTER_GONE') ? [`Stay360 closes the day at ${p.name} by itself in the name of the manager who switched it on${setterName ? `, ${setterName}` : ''}. That account can no longer manage the night audit here (it was switched off, or its role changed), so ${day} was not closed.`, '',
        'Close the day yourself. If it should go on closing by itself, a manager switches it on again on the same screen: from then on it runs in their name.']
      : [`Stay360 tried to close ${day} at ${p.name} by itself at ${said(s.run_hour)}, but something is in the way:`, '', ...details.flatMap((e) => inWords(e, p.timezone)), '',
        kinds.has('ARRIVAL_PENDING') ? 'Check in whoever is here, then close the day yourself: guests who have not come are marked as no-shows.'
          : `Put this right before ${until} and Stay360 closes the day by itself a few minutes later. After ${until}, close it yourself.`];
    return { outcome: 'waiting', emailed: await this.tell(p, a, today, kinds.has('DAYS_BEHIND') ? `${day} is still not closed` : `${day} could not close by itself`, [...lines, '', 'Where: Reports → Night audit → "Close the day".']) };
  }

  /** How this day's run went, on the one row kept for it. */
  private async note(p: Branch, x: { status: 'WAITING' | 'FAILED' | 'DONE'; reasons: AutoReason[]; error?: string; runId?: string }) {
    const at = new Date(this.clock.now());
    return this.tdb.tx(async (trx) => (await trx.insertInto('night_run_attempt').values({ tenant_id: currentTenant().tenantId, property_id: p.id, business_date: p.business_date, status: x.status, reasons: JSON.stringify(x.reasons), error: x.error?.slice(0, 500) ?? null,
      failures: x.status === 'FAILED' ? 1 : 0, run_id: x.runId ?? null, first_at: at, last_at: at })
      .onConflict((c) => c.columns(['tenant_id', 'property_id', 'business_date']).doUpdateSet({ status: x.status, reasons: JSON.stringify(x.reasons), error: x.error?.slice(0, 500) ?? null, run_id: x.runId ?? null, last_at: at,
        ...(x.status === 'FAILED' ? { failures: sql<number>`night_run_attempt.failures + 1` } : {}) })).returning('id').executeTakeFirstOrThrow()).id);
  }

  // ───────────── telling people ─────────────
  /** Active staff with an email who may run the night audit at this branch. */
  private async people(propertyId: string) {
    const all = await this.tdb.tx((trx) => trx.selectFrom('staff_user').select(['id', 'full_name', 'email']).where('status', '=', 'ACTIVE').where('email', 'is not', null).orderBy('full_name').execute());
    const out: typeof all = [];
    for (const u of all) if ((await this.authz.check(u.id, { permission: 'nightaudit.run', scope: { propertyId } })).effect === 'ALLOW') out.push(u);
    return out;
  }

  /** At most one email a night about a day that is not closed. Noted before it is sent, so that a server that stops in between never sends it twice. */
  private async tell(p: Branch, attemptId: string, today: string, subject: string, lines: string[]): Promise<number> {
    if (!this.mail.status().configured) return 0;
    const mine = await this.tdb.tx((trx) => trx.updateTable('night_run_attempt').set({ told_on: today }).where('id', '=', attemptId).where((eb) => eb.or([eb('told_on', 'is', null), eb('told_on', '<', today)])).returning('id').executeTakeFirst());
    if (!mine) return 0;
    const told = await this.send(p, attemptId, subject, lines);
    await this.tdb.tx((trx) => trx.updateTable('night_run_attempt').set({ told }).where('id', '=', attemptId).execute());
    return told;
  }

  /** Nobody looked before the day was closed, so the managers hear what a person would have seen: guests marked as no-shows (one who did come must be put back), and payments that can now only be refunded. */
  private async tellAfter(p: Branch, attemptId: string, voids: number): Promise<number> {
    if (!this.mail.status().configured) return 0;
    try {
      const { noShows } = await this.nights.reopenCheck(p.id);
      if (!noShows.length && !voids) return 0;
      const day = dayName(p.business_date), one = noShows.length === 1;
      return await this.send(p, attemptId, `${day} is closed${noShows.length ? `, ${one ? '1 guest' : `${noShows.length} guests`} did not arrive` : ''}`, [
        `Stay360 closed ${day} at ${p.name} by itself.`,
        ...(noShows.length ? ['', `${one ? 'This guest was' : 'These guests were'} due and not checked in, so ${one ? 'the booking was' : 'their bookings were'} marked as a no-show:`, '',
          ...noShows.map((n) => `- ${n.guest}, ${n.confirmationNo}, ${n.roomType}${Number(n.fee.amount) > 0 ? `: no-show fee ${n.fee.currency} ${n.fee.amount}` : ''}`), '',
          `If ${one ? 'the guest' : 'one of them'} is in the hotel after all, open the booking and press "The guest came after all": the booking comes back, the fee is taken off, and they can be checked in. Every booked night stays on the bill, last night too.`,
          ...(noShows.some((n) => n.departure <= addDays(p.business_date, 1)) ? ['', `A booking for that one night only cannot be checked in any more. For that, the General Manager reopens ${day} under Reports → Night audit, before anything is recorded on the new day.`] : [])] : []),
        ...(voids ? ['', `${voids === 1 ? '1 request' : `${voids} requests`} to cancel a payment had no answer from finance before the day closed. Cash can now only be refunded: Finance → Refunds.`] : [])]);
    } catch (e) { this.log.warn(`email after the run not sent: ${(e as Error).message}`); return 0; }
  }

  private async send(p: Branch, attemptId: string, subject: string, lines: string[]): Promise<number> {
    const base = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, ''); let n = 0;
    for (const u of await this.people(p.id)) {
      const text = [`Hello ${u.full_name},`, '', ...lines, ...(base ? ['', `Open Stay360: ${base}/#/reports?tab=nightaudit`] : []), '', `You get this because you may run the night audit at ${p.name}. A manager can change the hour or switch the automatic run off on the same screen.`].join('\n');
      try { await this.mail.send(p.id, null, { purpose: 'NIGHT_RUN', refId: attemptId, to: u.email!.toLowerCase(), subject: `${p.name}: ${subject}`.slice(0, 200), text: text.slice(0, 8000) }); n++; }
      catch (e) { this.log.warn(`a night audit email could not be sent: ${(e as Error).message}`); }
    }
    return n;
  }
}

const dayName = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' });
/** An hour of the morning as people say it. */
const said = (h: number) => (h === 0 ? 'midnight' : `${h} AM`);
const MOST_LISTED = 15;

/** What is in the way and what to do about it, for the email. */
function inWords(e: AuditException, timezone: string): string[] {
  const list = (f: (it: Record<string, unknown>) => string) => [...e.items.slice(0, MOST_LISTED).map((it) => `    ${f(it)}`), ...(e.count > MOST_LISTED ? [`    and ${e.count - MOST_LISTED} more`] : [])];
  const at = (iso: unknown) => new Date(iso as string).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: timezone });
  switch (e.kind) {
    case 'OPEN_CASHIER_SESSION': return [`- ${e.count === 1 ? 'A cashier drawer is' : `${e.count} cashier drawers are`} still open. The cashier counts and closes it, or you do it for them on the Night audit screen:`, ...list((i) => `${String(i.cashier)}, ${String(i.register)}, open since ${at(i.openedAt)}`)];
    case 'DEPARTURE_OVERDUE': return [`- ${e.count === 1 ? '1 guest was' : `${e.count} guests were`} due to leave and ${e.count === 1 ? 'is' : 'are'} still checked in. Check them out, or extend the stay:`, ...list((i) => `${i.room ? `Room ${String(i.room)}, ` : ''}${String(i.confirmationNo)}, due to leave ${dayName(String(i.departure))}`)];
    case 'ARRIVAL_PENDING': return [`- ${e.count === 1 ? '1 guest who was due has' : `${e.count} guests who were due have`} not been checked in:`, ...list((i) => `${String(i.guest)}, ${String(i.confirmationNo)}, arrival ${dayName(String(i.arrival))}`)];
    case 'INVENTORY_INVARIANT': return ['- The room counts do not agree with the bookings. A manager needs to look at this before the day is closed.'];
    case 'LEDGER_INVARIANT': return ['- The bills do not add up. A manager needs to look at this before the day is closed.'];
    default: return [`- ${e.message}`];
  }
}

/** For every business with a branch that switched it on: its round. A background job runs it every five minutes (jobs/platform-jobs.ts); off with NIGHT_RUN_SCHEDULER=0. */
@Injectable()
export class AutomaticNightRunScheduler {
  private readonly log = new Logger('AutomaticNightRun');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(AutomaticNightRun) private readonly svc: AutomaticNightRun) {}
  async round() {
    const total = { closed: 0, waiting: 0, failed: 0, emailed: 0 }; let first: unknown = null;
    const tenants = (await sql<{ id: string }>`SELECT t.id FROM tenant t WHERE t.status IN ('ACTIVE','TRIALING') AND EXISTS (SELECT 1 FROM night_run_schedule s WHERE s.tenant_id = t.id AND s.active) ORDER BY t.id`.execute(this.admin!)).rows;
    for (const t of tenants) {
      // no actor: what the run does is recorded as the system's, not as something a person did at five in the morning
      try { const r = await runWithTenant({ tenantId: t.id, requestId: 'job:night-run' }, () => this.svc.round()); for (const k of Object.keys(total) as Array<keyof typeof total>) total[k] += r[k]; }
      catch (e) { first ??= e; this.log.warn(`business ${t.id}: ${(e as Error).message}`); }
    }
    if (first) throw first;
    return total;
  }
}
